// BayLeaf for OpenChamber (bayleaf-ucsc/bayleaf#192).
//
// An OpenCode 2.4 promise-API plugin, carried by an OpenChamber extension through
// contributes.opencodePlugin. OpenCode loads it with a bare import() from this folder,
// so it imports nothing and uses only Web APIs (fetch, AbortSignal, timers).
//
// What it does, all against https://api.bayleaf.dev:
//   - Sign in: an integration "oauth" method over BayLeaf's JSON device flow.
//       authorize() -> POST /auth/claim/initiate, shows claim_url and user_code
//       callback    -> GET /auth/claim/poll?d=... until { status: "approved", key }
//     The key is stored by OpenCode as Credential.OAuth.access (expires 0 = never).
//   - Config: with that key, GET /.well-known/opencode/config, then apply its provider
//     models and default model. Refreshed every 10 minutes; the last good copy is kept
//     when a refresh fails.
//   - Skills: fetch the hosted skills the config names and embed them.
//   - Hide OpenCode Zen (provider "opencode"), whose free models keep prompts.
//
// Inference boundary: the provider points at api.bayleaf.dev/v1, BayLeaf's plaintext
// lane, which forwards only to OpenRouter zero-data-retention endpoints and stores no
// prompt or completion content. This file never logs the key or the device code.
//
// OpenCode runs one plugin instance per location (project directory), so every piece of
// state lives inside setup(); nothing is shared at module level.

const API = 'https://api.bayleaf.dev';
const INTEGRATION_ID = 'bayleaf-remote';
const PROVIDER_ID = 'bayleaf-remote';
const METHOD_ID = 'browser';
const ZEN_PROVIDER_ID = 'opencode';

const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_INTERVAL_MS = 10 * 60_000;
const MIN_POLL_INTERVAL_MS = 1_500;
const MAX_POLL_INTERVAL_MS = 10_000;

const warn = (...args) => console.warn('[bayleaf]', ...args);

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

// Every request gets a deadline and also ends when its caller gives up.
const request = (path, signal, init = {}) =>
  fetch(path.startsWith('https://') ? path : `${API}${path}`, {
    ...init,
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });

// Only follow skill links that stay on BayLeaf's own origin.
const onApiOrigin = (url) => {
  try {
    return new URL(url).origin === API;
  } catch {
    return false;
  }
};

// Reduce the remote config to what this plugin applies, so changes can be compared.
function readRemoteConfig(body) {
  const config = body && typeof body === 'object' ? body.config : undefined;
  if (!config || typeof config !== 'object') throw new Error('remote config has no "config" object');
  const provider = config.provider?.[PROVIDER_ID];
  const models = {};
  for (const [id, entry] of Object.entries(provider?.models ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    models[id] = {
      name: typeof entry.name === 'string' ? entry.name : id,
      cost: entry.cost && typeof entry.cost === 'object' ? entry.cost : undefined,
    };
  }
  if (Object.keys(models).length === 0) throw new Error('remote config lists no BayLeaf models');
  const model = typeof config.model === 'string' && config.model.startsWith(`${PROVIDER_ID}/`) ? config.model : undefined;
  const skillSources = (Array.isArray(config.skills) ? config.skills : []).filter(
    (url) => typeof url === 'string' && onApiOrigin(url),
  );
  return { models, defaultModel: model?.slice(PROVIDER_ID.length + 1), skillSources };
}

async function fetchRemoteConfig(key, signal) {
  const response = await request('/.well-known/opencode/config', signal, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!response.ok) {
    const error = new Error(`remote config HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return readRemoteConfig(await response.json());
}

// The plugin API has no URL skill source, so fetch each hosted skill and embed it.
async function fetchHostedSkills(sources, dir, signal) {
  const skills = [];
  for (const source of sources) {
    const base = source.endsWith('/') ? source : `${source}/`;
    const index = await request(`${base}index.json`, signal);
    if (!index.ok) throw new Error(`skills index HTTP ${index.status}`);
    for (const skill of (await index.json()).skills ?? []) {
      const file = skill?.files?.[0];
      if (typeof skill?.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(skill.name) || typeof file !== 'string') continue;
      const url = new URL(`${skill.name}/${file}`, base).href;
      if (!onApiOrigin(url)) continue;
      const response = await request(url, signal);
      if (!response.ok) throw new Error(`skill ${skill.name} HTTP ${response.status}`);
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

// One sign-in's poll. It is lazy: OpenCode calls then() when it starts waiting for the
// credential, and only then does polling begin. stop() ends it before the next request,
// so a superseded sign-in never collects a key it would throw away.
function signInPoll(claim, expiresAt, lifetime) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, lifetime]);
  const interval = Math.min(
    MAX_POLL_INTERVAL_MS,
    Math.max(MIN_POLL_INTERVAL_MS, Number(claim.poll_interval) * 1000 || 0),
  );
  let started;
  const run = async () => {
    while (Date.now() < expiresAt) {
      if (signal.aborted) throw new Error('This BayLeaf sign-in was replaced or cancelled. Start again.');
      let response;
      try {
        response = await request(`/auth/claim/poll?d=${encodeURIComponent(claim.device_code)}`, signal);
      } catch (error) {
        if (signal.aborted) continue;
        // A dropped connection or a slow answer: keep trying until the claim expires.
        await sleep(interval, signal).catch(() => {});
        continue;
      }
      if (response.status === 200) {
        const body = await response.json().catch(() => ({}));
        if (body.status === 'approved' && typeof body.key === 'string' && body.key) {
          return { type: 'oauth', methodID: METHOD_ID, access: body.key, refresh: '', expires: 0 };
        }
        throw new Error('BayLeaf approved the sign-in but sent no key. Try again.');
      }
      if (response.status === 410) throw new Error('The sign-in was denied in the browser.');
      if (response.status === 404) throw new Error('The sign-in request expired. Start again.');
      // 202 pending, 429 slow down, 5xx try again.
      await sleep(response.status === 429 ? interval * 2 : interval, signal).catch(() => {});
    }
    throw new Error('The sign-in request expired. Start again.');
  };
  let settle;
  const callback = new LazyPromise((resolve, reject) => (settle = { resolve, reject }), () => {
    started ??= run().then(settle.resolve, settle.reject);
  });
  return { callback, stop: () => controller.abort() };
}

// A real Promise that runs its work on the first then(), not when it is made.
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

// A sign-in that could not start still returns an authorization, whose callback fails
// with the reason. OpenChamber then shows that reason on the provider page. Throwing
// from authorize() instead would surface as an internal server error.
const failedAuthorization = (message) => {
  const callback = Promise.reject(new Error(message));
  callback.catch(() => {});
  return { url: '', instructions: message, mode: 'auto', callback };
};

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
  const claim = await response.json().catch(() => undefined);
  if (
    typeof claim?.device_code !== 'string' ||
    typeof claim?.user_code !== 'string' ||
    typeof claim?.claim_url !== 'string' ||
    !onApiOrigin(claim.claim_url)
  ) {
    return { error: 'BayLeaf sent an unexpected sign-in response. Try again shortly.' };
  }
  return { claim };
}

export default {
  id: 'bayleaf',
  setup: async (ctx) => {
    const lifetime = new AbortController();
    const dir = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

    // Per-location state. `applied` is what the transforms below read.
    const applied = { key: undefined, config: undefined, skills: [] };
    let fingerprint = JSON.stringify([undefined, []]);
    let signIn; // the poll of the sign-in in progress, if any
    let refreshing; // the refresh in progress, so overlapping triggers share it

    const activeKey = async () => {
      const connection = await ctx.integration.connection.active(INTEGRATION_ID);
      if (!connection) return undefined;
      const credential = await ctx.integration.connection.resolve(connection);
      if (credential?.type === 'oauth') return { connection, key: credential.access || undefined };
      if (credential?.type === 'key') return { connection, key: credential.key || undefined };
      return undefined;
    };

    const reloadAll = async () => {
      await ctx.provider.reload();
      await ctx.model.reload();
      await ctx.skill.reload();
    };

    // Fetch config and skills for the current credential. A failed fetch keeps the last
    // good copy; signing out clears it. Reloads OpenCode only when something changed.
    const refresh = async (reason, { reload = true } = {}) => {
      const active = await activeKey();
      if (!active?.key) {
        applied.key = undefined;
        applied.config = undefined;
        applied.skills = [];
      } else {
        if (active.key !== applied.key) {
          // A different account: drop what the old key fetched.
          applied.config = undefined;
          applied.skills = [];
        }
        applied.key = active.key;
        try {
          applied.config = await fetchRemoteConfig(active.key, lifetime.signal);
          await ctx.integration.connection.status({ integrationID: INTEGRATION_ID, connection: active.connection, status: undefined });
        } catch (error) {
          if (lifetime.signal.aborted) return;
          warn(`config refresh failed after ${reason}; keeping the last good config:`, String(error.message ?? error));
          if (error.status === 401) {
            await ctx.integration.connection
              .status({ integrationID: INTEGRATION_ID, connection: active.connection, status: { status: 'needs_auth' } })
              .catch(() => {});
          }
        }
        if (applied.config) {
          try {
            applied.skills = await fetchHostedSkills(applied.config.skillSources, dir, lifetime.signal);
          } catch (error) {
            if (lifetime.signal.aborted) return;
            warn(`skills refresh failed after ${reason}; keeping the last good skills:`, String(error.message ?? error));
          }
        }
      }
      const next = JSON.stringify([applied.config ?? null, applied.skills]);
      if (next === fingerprint) return;
      fingerprint = next;
      if (reload) await reloadAll();
    };

    // Runs one refresh at a time. A trigger that arrives meanwhile (say, a sign-in during
    // the periodic check) runs another pass afterwards, so it is never lost.
    let again = false;
    const refreshSoon = (reason) => {
      if (refreshing) {
        again = true;
        return refreshing;
      }
      refreshing = (async () => {
        do {
          again = false;
          await refresh(reason).catch((error) => warn(`refresh failed after ${reason}:`, String(error?.message ?? error)));
        } while (again && !lifetime.signal.aborted);
      })().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    };

    // Awaited before the transforms register: a session in a new directory starts a fresh
    // plugin instance and asks for its model at once, so a background load loses that race.
    // Every request here has a deadline, so a slow BayLeaf delays startup by at most that.
    await refresh('startup', { reload: false }).catch((error) => warn('startup failed:', String(error?.message ?? error)));

    await ctx.integration.transform((integrations) => {
      integrations.method.update({
        integrationID: INTEGRATION_ID,
        method: { id: METHOD_ID, type: 'oauth', label: 'Sign in with UCSC' },
        authorize: async () => {
          // One sign-in at a time per location: a new one ends the old poll.
          signIn?.stop();
          signIn = undefined;
          const { claim, error } = await startClaim(lifetime.signal);
          if (error) return failedAuthorization(error);
          const expiresAt = Date.now() + Math.max(60, Number(claim.expires_in) || 600) * 1000;
          const poll = signInPoll(claim, expiresAt, lifetime.signal);
          signIn = poll;
          return {
            url: claim.claim_url,
            instructions: `Approve request code ${claim.user_code} in your browser, signed in with your UCSC account.`,
            expiresAt,
            mode: 'auto',
            callback: poll.callback,
          };
        },
        label: () => 'BayLeaf',
      });
      integrations.update(INTEGRATION_ID, (integration) => {
        integration.name = 'BayLeaf';
      });
    });

    await ctx.provider.transform((providers) => {
      // Always hide OpenCode Zen while this extension is on.
      providers.remove(ZEN_PROVIDER_ID);
      const config = applied.config;
      if (!config) {
        // Signed out. Leave a provider someone else defined (such as a CLI login's remote
        // config) untouched, so installing the extension never breaks it.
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
          const cost = entry.cost;
          if (cost && typeof cost.input === 'number' && typeof cost.output === 'number') {
            model.cost = [
              {
                input: cost.input,
                output: cost.output,
                cache: { read: cost.cacheRead ?? cost.input, write: cost.cacheWrite ?? cost.input },
              },
            ];
          }
        });
      }
    });

    await ctx.model.transform((models) => {
      const id = applied.config?.defaultModel;
      if (id && models.get(PROVIDER_ID, id)) models.default.set(PROVIDER_ID, id);
    });

    await ctx.skill.transform((skills) => {
      // Skip a skill another source already provides under the same name (a CLI login's
      // remote config loads the same hosted skills).
      const names = new Set(skills.list().map((skill) => skill.name));
      for (const skill of applied.skills) {
        if (names.has(skill.name) || skills.get(skill.id)) continue;
        skills.add(structuredClone(skill));
      }
    });

    // Pick up sign-in, sign-out and account switches in every location's instance.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ['credential.updated', 'credential.switched'],
          signal: lifetime.signal,
        })) {
          if (event.data?.integrationID !== INTEGRATION_ID) continue;
          // A credential arrived some other way (another location's sign-in): stop polling.
          if (signIn && (await activeKey().catch(() => undefined))?.key) {
            signIn.stop();
            signIn = undefined;
          }
          await refreshSoon(event.type);
        }
      } catch (error) {
        if (!lifetime.signal.aborted) warn('credential events ended:', String(error?.message ?? error));
      }
    })();

    // Curated models and skills change on the server; check again every 10 minutes, as
    // OpenCode does for a CLI login's remote config.
    const timer = setInterval(() => {
      if (applied.key) void refreshSoon('interval');
    }, REFRESH_INTERVAL_MS);
    timer.unref?.();

    return () => {
      clearInterval(timer);
      signIn?.stop();
      lifetime.abort();
    };
  },
};
