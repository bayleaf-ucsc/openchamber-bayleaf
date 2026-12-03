// BayLeaf for OpenChamber (bayleaf-ucsc/bayleaf#192).
//
// An OpenCode 2.4 promise-API plugin, carried by an OpenChamber extension through
// contributes.opencodePlugin. OpenCode loads it with a bare import() from this folder,
// so it imports nothing and uses only Web APIs (fetch, URL, AbortSignal, timers).
//
// What it does, all against https://api.bayleaf.dev:
//   - Sign in: an integration "oauth" method over BayLeaf's JSON device flow.
//       authorize() -> POST /auth/claim/initiate, shows claim_url and user_code
//       callback    -> GET /auth/claim/poll?d=... until { status: "approved", key }
//     OpenCode stores the key as Credential.OAuth.access (expires 0 = never).
//   - Config: with that key, GET /.well-known/opencode/config, then apply its provider
//     models and default model. Refreshed every 10 minutes; the last good copy is kept
//     when a refresh fails.
//   - Skills: fetch the hosted skills the config names and embed them.
//   - Hide OpenCode Zen (provider "opencode"), whose free models keep prompts.
//
// Inference boundary: the provider points at api.bayleaf.dev/v1, BayLeaf's plaintext
// lane, which forwards only to OpenRouter zero-data-retention endpoints and stores no
// prompt or completion content. This file never logs the key, the device code or the
// text of a response.
//
// OpenCode runs one plugin instance per location (project directory), so every piece of
// state lives inside setup(); nothing is shared at module level.
//
// Known limit (OpenCode 2.4.3): the promise adapter gives authorize() and its callback
// no AbortSignal and no attempt ID, so a plugin cannot tell that the user cancelled a
// sign-in. See "Known limits" in README.md.

const API = 'https://api.bayleaf.dev';
const SKILLS_PATH = '/docs/opencode/skills/';
const TERMINAL_LOGIN_ID = API; // the integration `opencode auth login https://api.bayleaf.dev` creates
const INTEGRATION_ID = 'bayleaf-remote';
const PROVIDER_ID = 'bayleaf-remote';
const METHOD_ID = 'browser';
const ZEN_PROVIDER_ID = 'opencode';

const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_INTERVAL_MS = 10 * 60_000;
const MIN_POLL_INTERVAL_MS = 1_500;
const MAX_POLL_INTERVAL_MS = 10_000;
const DEFAULT_CLAIM_SECONDS = 600;

// Logs a fixed category for an error, never its message: a parse error can quote the
// response it failed on.
const describe = (error) => {
  if (typeof error?.status === 'number') return `HTTP ${error.status}`;
  if (error?.name === 'TimeoutError') return 'timed out';
  if (error?.name === 'AbortError') return 'aborted';
  if (error?.name === 'SyntaxError') return 'malformed response';
  if (error?.name === 'TypeError') return 'network error';
  return 'unexpected error';
};
const warn = (what, error) => console.warn(`[bayleaf] ${what}: ${describe(error)}`);

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

// The URL, if it is https on BayLeaf's own origin. Parsed once; callers fetch the result.
const apiURL = (input) => {
  try {
    const url = new URL(input, API);
    return url.protocol === 'https:' && url.origin === API ? url : undefined;
  } catch {
    return undefined;
  }
};

// Every request goes to a validated BayLeaf URL, refuses redirects, and has a deadline
// besides its caller's signal.
const request = (url, signal, init = {}) => {
  const target = apiURL(url);
  if (!target) return Promise.reject(new TypeError('refused a URL off api.bayleaf.dev'));
  return fetch(target.href, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
};

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

// Reduce the remote config to what this plugin applies, so changes can be compared.
function readRemoteConfig(body) {
  const config = body && typeof body === 'object' ? body.config : undefined;
  if (!config || typeof config !== 'object') throw new SyntaxError('no config object');
  const entries = config.provider?.[PROVIDER_ID]?.models;
  const models = {};
  for (const [id, entry] of Object.entries(entries && typeof entries === 'object' ? entries : {})) {
    if (!entry || typeof entry !== 'object') continue;
    const cost = entry.cost;
    const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
    models[id] = {
      name: typeof entry.name === 'string' ? entry.name : id,
      cost:
        cost && number(cost.input) !== undefined && number(cost.output) !== undefined
          ? {
              input: cost.input,
              output: cost.output,
              read: number(cost.cacheRead) ?? cost.input,
              write: number(cost.cacheWrite) ?? cost.input,
            }
          : undefined,
    };
  }
  if (Object.keys(models).length === 0) throw new SyntaxError('no BayLeaf models');
  const model = typeof config.model === 'string' && config.model.startsWith(`${PROVIDER_ID}/`) ? config.model : undefined;
  // Only BayLeaf's own hosted skills folder, exactly, with no query or fragment.
  const skillSources = (Array.isArray(config.skills) ? config.skills : [])
    .map((source) => (typeof source === 'string' ? apiURL(source) : undefined))
    .filter((url) => url && url.pathname === SKILLS_PATH && !url.search && !url.hash)
    .map((url) => url.href);
  return { models, defaultModel: model?.slice(PROVIDER_ID.length + 1), skillSources };
}

async function fetchRemoteConfig(key, signal) {
  const response = await request('/.well-known/opencode/config', signal, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!response.ok) throw httpError(response.status);
  return readRemoteConfig(await response.json());
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;

// The plugin API has no URL skill source, so fetch each hosted skill and embed it.
// Only files directly under <source>/<name>/ are read.
async function fetchHostedSkills(sources, dir, signal) {
  const skills = [];
  for (const base of sources) {
    const index = await request(new URL('index.json', base), signal);
    if (!index.ok) throw httpError(index.status);
    const listed = (await index.json())?.skills;
    for (const skill of Array.isArray(listed) ? listed : []) {
      const file = skill?.files?.[0];
      if (typeof skill?.name !== 'string' || !SKILL_NAME.test(skill.name)) continue;
      if (typeof file !== 'string' || !SKILL_FILE.test(file) || file.includes('..')) continue;
      const url = apiURL(new URL(`${skill.name}/${file}`, base));
      if (url?.pathname !== `${SKILLS_PATH}${skill.name}/${file}` || url.search || url.hash) continue;
      const response = await request(url, signal);
      if (!response.ok) throw httpError(response.status);
      const text = await response.text();
      const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim();
      skills.push({
        id: `bayleaf-hosted:${skill.name}`,
        name: skill.name,
        ...(description ? { description } : {}),
        path: `${dir}/hosted/${skill.name}/SKILL.md`,
        content: text.replace(/^---[\s\S]*?---\s*/, ''),
      });
    }
  }
  return skills;
}

// A real Promise that runs its work on the first then(), not when it is made. OpenCode
// calls then() as soon as it registers the sign-in, so this only keeps polling from
// starting for an authorization OpenCode never used.
class LazyPromise extends Promise {
  static get [Symbol.species]() {
    return Promise;
  }
  constructor(executor, start) {
    super(executor);
    this.start = start;
  }
  then(onFulfilled, onRejected) {
    this.start?.();
    return super.then(onFulfilled, onRejected);
  }
}

// One sign-in's poll. `signal` ends it: the request in flight is aborted and no further
// request is made, so a superseded sign-in does not collect a key it would throw away.
function signInPoll(claim, signal) {
  const interval = Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, claim.pollSeconds * 1000));
  const run = async () => {
    while (Date.now() < claim.expiresAt) {
      if (signal.aborted) throw new Error('This BayLeaf sign-in was replaced. Use the newer one.');
      let response;
      try {
        response = await request(`/auth/claim/poll?d=${encodeURIComponent(claim.deviceCode)}`, signal);
      } catch {
        // A dropped connection or a slow answer: keep trying until the claim expires.
        await sleep(interval, signal);
        continue;
      }
      // An approval that already arrived is returned even if this sign-in was replaced
      // meanwhile: BayLeaf has deleted it, so dropping it here would only lose it.
      if (response.status === 200) {
        const body = await response.json().catch(() => undefined);
        if (body?.status === 'approved' && typeof body.key === 'string' && body.key.startsWith('sk-bayleaf-')) {
          return { type: 'oauth', methodID: METHOD_ID, access: body.key, refresh: '', expires: 0 };
        }
        throw new Error('BayLeaf approved the sign-in but sent no usable key. Try again.');
      }
      if (response.status === 410) throw new Error('The sign-in was denied in the browser.');
      if (response.status === 404) throw new Error('The sign-in request expired. Start again.');
      // 202 pending, 429 slow down, 5xx try again.
      await sleep(response.status === 429 ? interval * 2 : interval, signal);
    }
    throw new Error('The sign-in request expired. Start again.');
  };
  let settle;
  let started;
  return new LazyPromise((resolve, reject) => (settle = { resolve, reject }), () => {
    started ??= run().then(settle.resolve, settle.reject);
  });
}

// A sign-in that could not start still returns an authorization, whose callback fails
// with the reason; OpenChamber shows it as a failed sign-in. Throwing from authorize()
// would surface as an internal server error instead. (The promise adapter turns any
// rejection into an Effect defect, so a typed failure is not available to this plugin.)
const failedAuthorization = (message) => {
  const callback = Promise.reject(new Error(message));
  callback.catch(() => {});
  return { url: '', instructions: message, mode: 'auto', callback };
};

// Validates the initiate response without coercing anything it did not expect.
function readClaim(body) {
  const ok = (value, pattern) => typeof value === 'string' && pattern.test(value);
  if (!ok(body?.device_code, /^[A-Za-z0-9_-]{16,256}$/) || !ok(body?.user_code, /^[A-Za-z0-9-]{4,32}$/)) return undefined;
  const url = typeof body.claim_url === 'string' ? apiURL(body.claim_url) : undefined;
  if (!url || url.pathname !== '/auth/claim' || url.hash || url.searchParams.get('c') !== body.user_code) return undefined;
  const seconds = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback);
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    url: url.href,
    expiresAt: Date.now() + Math.min(3600, Math.max(60, seconds(body.expires_in, DEFAULT_CLAIM_SECONDS))) * 1000,
    pollSeconds: seconds(body.poll_interval, 1),
  };
}

async function startClaim(signal) {
  let response;
  try {
    response = await request('/auth/claim/initiate', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client: 'OpenChamber' }),
    });
  } catch {
    return { error: 'Could not reach BayLeaf. Check your connection and try again.' };
  }
  if (response.status === 429) return { error: 'Too many sign-in requests from this network. Wait a minute and try again.' };
  if (!response.ok) return { error: `BayLeaf could not start sign-in (HTTP ${response.status}). Try again shortly.` };
  const claim = readClaim(await response.json().catch(() => undefined));
  if (!claim) return { error: 'BayLeaf sent an unexpected sign-in response. Try again shortly.' };
  return { claim };
}

export default {
  id: 'bayleaf',
  setup: async (ctx) => {
    const lifetime = new AbortController();
    const dir = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

    // Per-location state. The transforms below read `applied`, which a refresh replaces
    // whole, only after checking that the credential it fetched with is still current.
    let applied = { key: undefined, config: undefined, skills: [] };
    let reloaded = JSON.stringify([null, []]); // what OpenCode last reloaded with
    let signIn; // { controller, credentialID } of the sign-in in progress

    const active = async () => {
      const connection = await ctx.integration.connection.active(INTEGRATION_ID);
      if (!connection) return {};
      const credential = await ctx.integration.connection.resolve(connection);
      const key = credential?.type === 'oauth' ? credential.access : credential?.type === 'key' ? credential.key : undefined;
      return { connection, id: connection.id ?? connection.name, key: key || undefined };
    };

    // A terminal login (`opencode auth login https://api.bayleaf.dev`) already loads the
    // hosted skills; embedding them too would list each skill twice.
    const hasTerminalLogin = async () => {
      try {
        const result = await ctx.integration.list();
        const list = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : [];
        return list.some((integration) => integration?.id === TERMINAL_LOGIN_ID && integration.connections?.length > 0);
      } catch {
        return false;
      }
    };

    const reloadAll = async () => {
      await ctx.provider.reload();
      await ctx.model.reload();
      await ctx.skill.reload();
    };

    const setStatus = (connection, status) =>
      ctx.integration.connection.status({ integrationID: INTEGRATION_ID, connection, status }).catch(() => {});

    // Fetch config and skills for the current credential. A failed fetch keeps the last
    // good copy for the same key; signing out clears it. Returns false when the
    // credential changed meanwhile, so the caller runs another pass.
    const refresh = async (reload) => {
      const before = await active();
      const sameKey = before.key && before.key === applied.key;
      const next = { key: before.key, config: sameKey ? applied.config : undefined, skills: sameKey ? applied.skills : [] };
      let status; // undefined clears a "needs sign-in" mark
      if (before.key) {
        try {
          next.config = await fetchRemoteConfig(before.key, lifetime.signal);
        } catch (error) {
          if (lifetime.signal.aborted) return true;
          warn('config refresh failed; keeping the last good config', error);
          if (error.status === 401) status = { status: 'needs_auth' };
        }
        if (await hasTerminalLogin()) next.skills = [];
        else if (next.config) {
          try {
            next.skills = await fetchHostedSkills(next.config.skillSources, dir, lifetime.signal);
          } catch (error) {
            if (lifetime.signal.aborted) return true;
            warn('skills refresh failed; keeping the last good skills', error);
          }
        }
      }
      const after = await active();
      if (lifetime.signal.aborted) return true;
      if (after.key !== before.key || after.id !== before.id) return false;
      applied = next;
      if (before.key) await setStatus(before.connection, status);
      const state = JSON.stringify([next.config ?? null, next.skills]);
      if (!reload) reloaded = state;
      else if (state !== reloaded) {
        await reloadAll();
        reloaded = state;
      }
      return true;
    };

    // One refresh at a time. A trigger that arrives meanwhile runs another pass
    // afterwards, so a sign-in during the periodic check is never lost.
    let refreshing;
    let again = false;
    const worker = async (reload) => {
      try {
        let first = true;
        while (again && !lifetime.signal.aborted) {
          again = false;
          try {
            if (!(await refresh(reload || !first))) again = true;
          } catch (error) {
            warn('refresh failed', error);
          }
          first = false;
        }
      } finally {
        // Cleared in the same step that saw `again` false, so no trigger is stranded.
        refreshing = undefined;
      }
    };
    const refreshSoon = (reload = true) => {
      again = true;
      refreshing ??= worker(reload);
      return refreshing;
    };

    // Listen before the first refresh, so a sign-in during startup is not missed.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ['credential.updated', 'credential.switched'],
          signal: lifetime.signal,
        })) {
          const integrationID = event.data?.integrationID;
          if (integrationID !== INTEGRATION_ID && integrationID !== TERMINAL_LOGIN_ID) continue;
          // A new BayLeaf credential arrived some other way (say, a sign-in in another
          // project): this location's sign-in is no longer needed. Only an attempt whose
          // starting credential is known is compared, and only if it still owns the slot.
          const attempt = signIn;
          if (integrationID === INTEGRATION_ID && attempt?.ready) {
            const current = await active().catch(() => ({}));
            if (signIn === attempt && current.key && current.id !== attempt.credentialID) {
              attempt.controller.abort();
              signIn = undefined;
            }
          }
          void refreshSoon();
        }
      } catch (error) {
        if (!lifetime.signal.aborted) warn('credential events ended', error);
      }
    })();

    // Awaited before the transforms register: a session in a new directory starts a fresh
    // plugin instance and asks for its model at once, so a background load loses that race.
    // Each request has its own 10-second deadline, so a slow BayLeaf delays startup by a
    // bounded amount (a few requests' worth), never indefinitely.
    await refreshSoon(false);

    await ctx.integration.transform((integrations) => {
      integrations.method.update({
        integrationID: INTEGRATION_ID,
        method: { id: METHOD_ID, type: 'oauth', label: 'Sign in with UCSC' },
        authorize: async () => {
          // One sign-in at a time per location. Claim this slot before any await, so an
          // overlapping second click ends this one rather than racing it.
          signIn?.controller.abort();
          const attempt = { controller: new AbortController(), credentialID: undefined, ready: false };
          signIn = attempt;
          const signal = AbortSignal.any([attempt.controller.signal, lifetime.signal]);
          try {
            attempt.credentialID = (await active()).id;
            attempt.ready = true;
            const { claim, error } = await startClaim(signal);
            if (signIn !== attempt || signal.aborted) return failedAuthorization('This BayLeaf sign-in was replaced. Use the newer one.');
            if (error) return failedAuthorization(error);
            return {
              url: claim.url,
              instructions: `Approve request code ${claim.userCode} in your browser, signed in with your UCSC account.`,
              expiresAt: claim.expiresAt,
              mode: 'auto',
              callback: signInPoll(claim, signal),
            };
          } catch (error) {
            warn('sign-in could not start', error);
            return failedAuthorization('BayLeaf sign-in could not start. Try again.');
          }
        },
        label: () => 'BayLeaf',
      });
      integrations.update(INTEGRATION_ID, (integration) => {
        integration.name = 'BayLeaf';
      });
    });

    await ctx.provider.transform((providers) => {
      // Hide OpenCode Zen while this extension is on.
      providers.remove(ZEN_PROVIDER_ID);
      const config = applied.config;
      if (!config) {
        // Signed out. Leave a provider someone else defined (such as a terminal login's
        // remote config) untouched, so installing the extension never breaks it.
        if (!providers.get(PROVIDER_ID)) {
          providers.update(PROVIDER_ID, (provider) => {
            provider.name = 'BayLeaf';
            provider.integrationID = INTEGRATION_ID;
          });
        }
        return;
      }
      providers.update(PROVIDER_ID, (provider) => {
        provider.name = 'BayLeaf';
        provider.integrationID = INTEGRATION_ID;
        provider.activation = 'auto';
        provider.package = '@opencode/ai/providers/openai-compatible';
        provider.settings = { ...provider.settings, baseURL: `${API}/v1` };
      });
      for (const [id, entry] of Object.entries(config.models)) {
        providers.models.update(PROVIDER_ID, id, (model) => {
          model.name = entry.name;
          model.capabilities = { ...model.capabilities, tools: true, input: ['text'], output: ['text'] };
          if (entry.cost) {
            const { input, output, read, write } = entry.cost;
            model.cost = [{ input, output, cache: { read, write } }];
          }
        });
      }
    });

    await ctx.model.transform((models) => {
      const id = applied.config?.defaultModel;
      if (id && models.get(PROVIDER_ID, id)) models.default.set(PROVIDER_ID, id);
    });

    await ctx.skill.transform((skills) => {
      const names = new Set(skills.list().map((skill) => skill.name));
      for (const skill of applied.skills) {
        if (names.has(skill.name) || skills.get(skill.id)) continue;
        skills.add(structuredClone(skill));
      }
    });

    // Curated models and skills change on the server; check again every 10 minutes, as
    // OpenCode does for a terminal login's remote config.
    const timer = setInterval(() => void refreshSoon(), REFRESH_INTERVAL_MS);
    timer.unref?.();

    return () => {
      clearInterval(timer);
      signIn?.controller.abort();
      lifetime.abort();
    };
  },
};
