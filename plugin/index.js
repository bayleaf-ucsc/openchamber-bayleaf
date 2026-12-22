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
//   - Sealed: GET /sealed/catalog (public), and, signed in, register its
//     models as a second provider, "bayleaf-sealed-remote", only when the user's own
//     OpenCode config pins opencode-tinfoil (see SEALED_UNPINNED). Optional: if it fails,
//     Standard still works.
//   - Skills: fetch the hosted skills the config names and embed them.
//   - Hide OpenCode Zen (provider "opencode"), whose free models keep prompts.
//   - The bayleaf_doctor agent tool: a read-only diagnosis of all of the above, plus
//     the key's identity (/whoami), allowances (/usage), Campus Pass on this network
//     (/campus-pass), and whether a newer version of this extension is on GitHub (the
//     one request that leaves api.bayleaf.dev, made only when the doctor runs).
//
// Inference boundary: the "bayleaf-remote" provider points at api.bayleaf.dev/v1, BayLeaf's
// plaintext lane, which forwards only to OpenRouter zero-data-retention endpoints and
// stores no prompt or completion content. The "bayleaf-sealed-remote" provider points at
// api.bayleaf.dev/sealed/v1, a relay that carries request bodies encrypted on this machine
// to an attested Tinfoil enclave, so BayLeaf cannot read them. This file never logs the key, the device code or the
// text of a response.
//
// OpenCode runs one plugin instance per location (project directory), so every piece of
// state lives inside setup(); nothing is shared at module level.
//
// Known limit (OpenCode 2.4.3): the promise adapter gives authorize() and its callback
// no AbortSignal and no attempt ID, so a plugin cannot tell that the user cancelled a
// sign-in. See "Known limits" in README.md.

const VERSION = '0.4.8'; // package.json's version; a test keeps them equal
// Which build this is. scripts/build-release.mjs stamps 'release' into the ZIP it
// publishes (installed from RELEASE_ZIP_URL); a Git install, a branch archive or a local
// folder keeps 'source'. OpenChamber offers updates only for Git installs, so the doctor
// tells a release build to reinstall from the link.
const CHANNEL = 'source';
const API = 'https://api.bayleaf.dev';
// The doctor's update check, one request per run. A source build compares with the root
// package.json on main, as OpenChamber does for Git installs; a release build with the
// latest published release, which is what RELEASE_ZIP_URL serves.
const MAIN_PACKAGE_URL = 'https://raw.githubusercontent.com/bayleaf-ucsc/openchamber-bayleaf/main/package.json';
const LATEST_RELEASE_URL = 'https://api.github.com/repos/bayleaf-ucsc/openchamber-bayleaf/releases/latest';
const ZIP_NAME = 'openchamber-bayleaf.zip';
// Always the newest release's ZIP; installs with no Git.
const RELEASES_PAGE = 'https://github.com/bayleaf-ucsc/openchamber-bayleaf/releases/latest';
const RELEASE_ZIP_URL = `https://github.com/bayleaf-ucsc/openchamber-bayleaf/releases/latest/download/${ZIP_NAME}`;
const SKILLS_PATH = '/docs/opencode/skills/';
const TERMINAL_LOGIN_ID = API; // the integration `opencode auth login https://api.bayleaf.dev` creates
const INTEGRATION_ID = 'bayleaf-remote';
const PROVIDER_ID = 'bayleaf-remote';
const METHOD_ID = 'browser';
const ZEN_PROVIDER_ID = 'opencode';
const SEALED_PROVIDER_ID = 'bayleaf-sealed-remote';
// BayLeaf's curated Sealed models and prices: public, content-free, and not an OpenCode
// provider definition (the remote-config Sealed login is retired).
const SEALED_CATALOG_PATH = '/sealed/catalog';
// Sealed's encryption is never chosen or shipped by this extension. The user pins
// opencode-tinfoil in their own OpenCode config (`opencode plugin add
// opencode-tinfoil@x.y.z`); its model transform finds providers marked with
// `settings.tinfoil` whose package is TINFOIL_PROVIDER, and points their models at that
// pinned install's own provider.js. Each model starts on SEALED_UNPINNED, a file URL
// that does not exist: if the pinned plugin's transform did not run, OpenCode cannot load
// the model and refuses the request (provider.no-route), so nothing is sent, and never
// through npm's unpinned `latest`. This keeps BayLeaf to naming a relay and settings,
// whoever owns opencode-tinfoil.
const TINFOIL_PROVIDER = 'opencode-tinfoil/provider';
const SEALED_UNPINNED = 'file:///bayleaf-sealed-needs-pinned-opencode-tinfoil/provider.js';
// Fixed here, never taken from the response: where the relay and its attestation live.
const SEALED_SETTINGS = {
  baseURL: `${API}/sealed/v1/`,
  tinfoil: { attestationBundleURL: `${API}/sealed`, transport: 'ehbp' },
};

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

// Model IDs as BayLeaf serves them (openrouter:vendor/model, glm-5-3); anything else,
// such as "__proto__", is skipped.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;

// Reduce the remote config to what this plugin applies, so changes can be compared.
// `providerID` picks the lane: PROVIDER_ID (Standard) or SEALED_PROVIDER_ID.
function readRemoteConfig(body, providerID = PROVIDER_ID) {
  const config = body && typeof body === 'object' ? body.config : undefined;
  if (!config || typeof config !== 'object') throw new SyntaxError('no config object');
  const entries = config.provider?.[providerID]?.models;
  const models = Object.create(null);
  for (const [id, entry] of Object.entries(entries && typeof entries === 'object' ? entries : {})) {
    if (!MODEL_ID.test(id) || !entry || typeof entry !== 'object') continue;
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

// Sealed's models only: its relay, attestation and transport are fixed (SEALED_SETTINGS).
// Keyless: the catalog is public. Reuses readRemoteConfig's checks on each entry.
async function fetchSealedModels(signal) {
  const response = await request(SEALED_CATALOG_PATH, signal, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw httpError(response.status);
  const body = await response.json();
  const models = body && typeof body === 'object' ? body.models : undefined;
  return readRemoteConfig({ config: { provider: { [SEALED_PROVIDER_ID]: { models } } } }, SEALED_PROVIDER_ID).models;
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

// ---- The doctor ------------------------------------------------------------------------
//
// One finding per check: { check, state, finding, next? }. state is ok, note, warning or
// problem; next is the one step that fixes a warning or problem. Findings carry no key, no
// device code and no response text; only the account email /whoami reflects.

const RANK = { ok: 0, note: 0, warning: 1, problem: 2 };
const EMAIL = /^[^\s@"<>]{1,64}@[A-Za-z0-9.-]{1,190}$/;

// Last line of defence: no key-shaped text or known secret leaves the doctor, whatever a
// response or a local label contained.
const redact = (text, secrets) => {
  let out = text.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  return out;
};
const SIGN_IN = 'In OpenChamber: Settings > Providers > Connect provider > BayLeaf > Sign in with UCSC.';

// The domain read APIs answer { location, data }; older shapes answer the data itself.
const unwrap = (result) => (result && typeof result === 'object' && 'location' in result ? result.data : result);
const rows = (result) => {
  const data = unwrap(result);
  return Array.isArray(data) ? data : [];
};

const ago = (ms) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 90) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
};

// -1, 0 or 1 for plain x.y.z versions.
const compareVersions = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
};

async function apiJSON(path, key, signal) {
  const headers = { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  const response = await request(path, signal, { headers });
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError(response.status);
  }
  return response.json();
}

const SEMVER = /^\d+\.\d+\.\d+$/;

// The version in the package.json installed next to this file. OpenCode keeps running
// the plugin it loaded at startup, so after OpenChamber installs an update this can be
// newer than VERSION until OpenCode restarts. A local file read (Bun's fetch reads
// file: URLs), not a network request; undefined when it cannot be read.
async function installedVersion() {
  try {
    const response = await fetch(new URL('../package.json', import.meta.url));
    const body = await response.json();
    return typeof body?.version === 'string' && SEMVER.test(body.version) ? body.version : undefined;
  } catch {
    return undefined;
  }
}

const restartFinding = (installed) =>
  installed && installed !== VERSION
    ? {
        state: 'warning',
        finding: `The extension's files are version ${installed}, but OpenCode is still running ${VERSION}, the code it loaded at startup.`,
        next: 'Restart OpenChamber (or the OpenCode server it uses) so OpenCode loads the new version.',
      }
    : undefined;

// opencode-tinfoil, the package that encrypts BayLeaf Sealed requests. From this version it
// runs its own pinned provider.js; earlier ones let OpenCode load npm's `latest` instead,
// or (below 0.4.0) cannot build models on OpenCode 2.4 at all.
const TINFOIL_PACKAGE = 'opencode-tinfoil';
const TINFOIL_MIN = '0.4.1';
// Keep existing, exactly pinned installs registered during the transition. A
// candidate version is not evidence that npm and both relays are ready.
const TINFOIL_V3 = '0.5.0';
const usesV3 = (version) => Boolean(version) && compareVersions(version, TINFOIL_V3) >= 0;
const TINFOIL_SETUP = `Check BayLeaf Sealed in OpenCode at ${API}/llms.txt. Wait until it confirms V3 support and the exact release (${TINFOIL_V3} or later) is published on npm. Verify provenance with npm audit signatures before replacing any pin. Keep exactly one ${TINFOIL_PACKAGE} entry, then restart OpenChamber.`;
// The oldest OpenCode the pinned opencode-tinfoil builds models for (its model API moved
// from `route` to `api` in 2.4.5). OpenChamber bundles its own OpenCode, which can lag.
const OPENCODE_MIN_FOR_SEALED = '2.4.5';
const CLI_INSTALL = 'curl -fsSL https://opencode.ai/v2/install | bash';
// x.y.z of the running OpenCode, or undefined when it reports none we can read.
const openCodeVersion = (ctx) => /^(\d+\.\d+\.\d+)/.exec(String(ctx?.app?.version ?? ''))?.[1];
const openCodeTooOld = (version) => Boolean(version) && compareVersions(version, OPENCODE_MIN_FOR_SEALED) < 0;
// Which OpenCode runs this plugin. The opencode program (curl script, Homebrew, npm) is
// Bun-compiled; OpenChamber's built-in OpenCode server runs on Electron's Node. Both read
// the same opencode.json and sign-ins, but the built-in one is a separate program with
// its own version, and it shares no modules with plugins: a plugin's own `effect` is a
// second copy, which breaks opencode-tinfoil's provider (bayleaf#193).
const onBuiltInOpenCode = () => !globalThis.process?.versions?.bun;
// The first opencode-tinfoil that works on the built-in OpenCode (it encrypts from a session
// hook instead of building its own model). Sealed models stay registered on older pins, so
// pinning this one starts working at once.
const TINFOIL_BUILTIN_FIXED = '0.4.2';
const tinfoilBrokenHere = (version) =>
  Boolean(version) && onBuiltInOpenCode() && (!TINFOIL_BUILTIN_FIXED || compareVersions(version, TINFOIL_BUILTIN_FIXED) < 0);
const SHARED_SERVICE = `Use the opencode program instead: in a terminal run opencode update (it needs ${OPENCODE_MIN_FOR_SEALED} or later; no opencode command? install it with ${CLI_INSTALL}), then in OpenChamber turn on Settings > General > OpenCode Server > Use shared OpenCode service, and run the doctor again.`;
const builtInSealedFinding = (version) => ({
  state: 'warning',
  finding: `BayLeaf Sealed cannot answer here: ${TINFOIL_PACKAGE}@${version} does not yet work on OpenChamber's built-in OpenCode (known issue, https://github.com/bayleaf-ucsc/bayleaf/issues/193). Sealed models may still be listed, but requests fail with "Invalid bayleaf-sealed-remote/chat-completions stream event"; nothing is sent unencrypted. Standard BayLeaf works as usual.`,
  next: `${TINFOIL_SETUP} For temporary access before January 16, 2027: ${SHARED_SERVICE}`,
});
const openCodeFinding = (version) => {
  const v = version ? ` ${version}` : '';
  return onBuiltInOpenCode()
    ? { state: 'ok', finding: `OpenChamber's built-in OpenCode${v}. It reads the same settings and sign-ins as the opencode command in a terminal, but is a separate program: opencode --version describes the terminal one, not this.` }
    : { state: 'ok', finding: `The opencode program${v} (OpenChamber's shared OpenCode service, or a terminal).` };
};
const LIVE_PROMPT = 'Reply with exactly: SEALED-OK';
const LIVE_TIMEOUT_MS = 60_000;

const pluginLabel = (plugin) =>
  plugin?.source?.type === 'local' ? plugin.source.path : plugin?.source?.type === 'package' ? plugin.source.target : plugin?.id;

// Plugin entries that concern BayLeaf: its own (by path or name) and opencode-tinfoil.
const relevantPlugin = (plugin) => /bayleaf|opencode-tinfoil/i.test(String(pluginLabel(plugin) ?? ''));

// The exact version an opencode-tinfoil entry pins in the config, such as "0.4.1" for
// "opencode-tinfoil@0.4.1"; 'unpinned' for a bare name, a tag or a range, or for a local
// checkout. Read from `target` only: OpenCode's `source.version` is the version that
// happened to install, which a floating entry also has.
const tinfoilVersion = (plugin) => {
  if (plugin?.source?.type === 'local') {
    return /opencode-tinfoil/i.test(String(plugin.source.path ?? '')) ? 'unpinned' : undefined;
  }
  if (plugin?.source?.type !== 'package') return undefined;
  const target = String(plugin.source.target ?? '');
  if (!target.startsWith(`${TINFOIL_PACKAGE}@`) && target !== TINFOIL_PACKAGE) return undefined;
  const pinned = /^opencode-tinfoil@(\d+\.\d+\.\d+)$/.exec(target)?.[1];
  if (!pinned) return 'unpinned';
  // An installed version that differs from the pin is not the pinned code.
  if (plugin.source.version !== undefined && plugin.source.version !== pinned) return 'unpinned';
  return pinned;
};

const pluginFindings = (list, hostVersion) => {
  const found = [];
  const failed = list.filter((plugin) => relevantPlugin(plugin) && plugin?.state?.status === 'failed');
  if (failed.length) {
    found.push(['Plugins', {
      state: 'warning',
      finding: `OpenCode could not load ${failed.map((plugin) => `${pluginLabel(plugin)} (${String(plugin.state.error ?? 'no reason given').slice(0, 160)})`).join('; ')}.`,
      next: 'Remove that entry from "plugin" in your OpenCode config (~/.config/opencode/opencode.json), or point it at the folder the extension is installed in now, then restart OpenChamber.',
    }]);
  }
  const transport = pinnedTransport(list);
  if (openCodeTooOld(hostVersion)) {
    found.push(['Sealed transport', {
      state: transport.version ? 'warning' : 'note',
      finding: `BayLeaf Sealed is off: it needs OpenCode ${OPENCODE_MIN_FOR_SEALED} or later, and this OpenChamber runs OpenCode ${hostVersion}. Nothing is sent unencrypted. Standard BayLeaf works as usual.`,
      next: 'Update OpenChamber when a version with a newer OpenCode is out (Settings > About, or openchamber.dev), then run the doctor again.',
    }]);
  } else if (tinfoilBrokenHere(transport.version)) {
    found.push(['Sealed transport', builtInSealedFinding(transport.version)]);
  } else {
    found.push(['Sealed transport', transportFinding(transport)]);
  }
  return found;
};

// The opencode-tinfoil entry that can carry Sealed: loaded, pinned exactly, new enough.
// Returns { version, outdated } or { missing: reason }.
const pinnedTransport = (list) => {
  const entries = list.filter((plugin) => tinfoilVersion(plugin));
  // Every loaded opencode-tinfoil rewrites the same models, and before 0.4.1 to npm's
  // unpinned `latest`; whichever runs last wins. So exactly one entry, or Sealed stays off.
  if (entries.length > 1) return { missing: 'several', label: entries.map(pluginLabel).join(', ') };
  const usable = entries.find((plugin) => {
    const version = tinfoilVersion(plugin);
    return plugin?.state?.status === 'active' && version !== 'unpinned' && compareVersions(version, TINFOIL_MIN) >= 0;
  });
  if (usable) return { version: tinfoilVersion(usable), outdated: Boolean(usable.source.outdated) };
  if (!entries.length) return { missing: 'none' };
  const entry = entries[0];
  if (entry?.state?.status === 'failed') return { missing: 'failed', label: pluginLabel(entry) };
  return { missing: tinfoilVersion(entry) === 'unpinned' ? 'unpinned' : 'old', label: pluginLabel(entry) };
};

const transportFinding = (transport) => {
  if (transport.version) {
    if (!usesV3(transport.version)) {
      return {
        state: 'warning',
        finding: `Sealed encryption: ${TINFOIL_PACKAGE}@${transport.version} uses legacy attestation. Upgrade before January 16, 2027 to keep using Sealed.`,
        next: TINFOIL_SETUP,
      };
    }
    return transport.outdated
      ? { state: 'note', finding: `Sealed V3 encryption: ${TINFOIL_PACKAGE}@${transport.version}, pinned in your OpenCode config. A newer release is on npm.`, next: TINFOIL_SETUP }
      : { state: 'ok', finding: `Sealed V3 encryption: ${TINFOIL_PACKAGE}@${transport.version}, pinned in your OpenCode config.` };
  }
  if (transport.missing === 'none') {
    // Sealed is opt-in: not having it is not a problem to fix.
    return {
      state: 'note',
      finding: 'BayLeaf Sealed is off: it needs its encryption plugin pinned in your own OpenCode config, and there is none. Standard BayLeaf works as usual.',
      next: `Only if you want Sealed: ${TINFOIL_SETUP}`,
    };
  }
  const why = {
    failed: `BayLeaf Sealed is off: OpenCode could not load ${transport.label}.`,
    unpinned: `BayLeaf Sealed is off: your config loads ${transport.label} without an exact version, so the version could change without you.`,
    old: `BayLeaf Sealed is off: your config pins ${transport.label}, older than ${TINFOIL_MIN}, which does not pin its own encryption code.`,
    several: `BayLeaf Sealed is off: your OpenCode config loads more than one encryption plugin (${transport.label}), and an older one could undo the pin.`,
  }[transport.missing];
  return {
    state: 'warning',
    finding: `${why} Standard BayLeaf works as usual.`,
    next: TINFOIL_SETUP,
  };
};

// Providers other than the extension's that also point at BayLeaf Sealed's relay.
const otherSealed = (providers) =>
  providers.filter((provider) => {
    const url = provider?.settings?.baseURL ?? provider?.options?.baseURL;
    return provider?.id !== SEALED_PROVIDER_ID && typeof url === 'string' && url.startsWith(`${API}/sealed`);
  });

// The doctor's only request off api.bayleaf.dev: the newest version on GitHub, for this
// build's channel. A release counts only once its ZIP is uploaded, so the doctor never
// suggests a reinstall the link cannot deliver yet.
async function latestRelease(signal) {
  const release = CHANNEL === 'release';
  const response = await fetch(release ? LATEST_RELEASE_URL : MAIN_PACKAGE_URL, {
    headers: { Accept: release ? 'application/vnd.github+json' : 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError(response.status);
  }
  const body = await response.json();
  if (!release) {
    if (typeof body?.version !== 'string' || !SEMVER.test(body.version)) throw new SyntaxError('no version');
    return body.version;
  }
  const version = typeof body?.tag_name === 'string' ? body.tag_name.replace(/^v/, '') : '';
  const zip = Array.isArray(body?.assets) && body.assets.some((asset) => asset?.name === ZIP_NAME && asset?.state === 'uploaded');
  if (body?.draft !== false || !SEMVER.test(version) || !zip) throw new SyntaxError('no release');
  return version;
}

// The clicks OpenChamber 2.8.2 asks for to replace an installed copy with the latest release.
const REINSTALL = `In Settings > Extensions, click Add extension, paste ${RELEASE_ZIP_URL} and click Add, then Reinstall and Allow and enable.`;

const versionFinding = (latest) => {
  if (latest.status === 'rejected') {
    return { state: 'note', finding: `Version ${VERSION}. Could not check GitHub for a newer one (${describe(latest.reason)}).` };
  }
  const order = compareVersions(VERSION, latest.value);
  if (order < 0 && CHANNEL === 'release') {
    return {
      state: 'warning',
      finding: `Version ${VERSION}; ${latest.value} is out. OpenChamber does not update an extension installed from a ZIP, so reinstall it.`,
      next: `${REINSTALL} Your sign-in is kept.`,
    };
  }
  if (order < 0) {
    // A source build compares with main, which can be ahead of the published ZIP for a
    // few minutes while CI publishes it.
    return {
      state: 'warning',
      finding: `Version ${VERSION}; ${latest.value} is on GitHub's main branch.`,
      next: `Look at BayLeaf in Settings > Extensions. Installed from Git: click Update when it says "Update available" (click Check for updates first if needed). Shown as "ZIP": the release link serves the newest published release, which ${RELEASES_PAGE} names; if that is newer than ${VERSION}, ${REINSTALL.replace(/^In/, 'in')} Your sign-in is kept either way.`,
    };
  }
  return { state: 'ok', finding: order > 0 ? `Version ${VERSION}, a build newer than the published ${latest.value}. Fine.` : `Version ${VERSION}, the latest.` };
};

const BUDGET_NAMES = { openrouter: 'Standard', sealed: 'Sealed', vertex: 'Vertex', bedrock: 'Bedrock' };

const usageMoney = (n) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const usageShare = (used, limit) => {
  const share = used / limit;
  return share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`;
};
const utc = (text) => {
  const at = typeof text === 'string' ? Date.parse(text) : NaN;
  return Number.isFinite(at) ? `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined;
};
const DASHBOARD = 'https://api.bayleaf.dev/';

// Operator-granted resets the user can redeem on the dashboard (counts only).
const resetsNote = (resets) => {
  const n = resets?.available;
  if (!Number.isInteger(n) || n <= 0) return '';
  const expiry = utc(resets.next_expiry);
  return ` You have ${n === 1 ? '1 reset' : `${n} resets`} available on your dashboard (${DASHBOARD}); using one clears what you have used this session and this week${expiry ? `, and the next expires ${expiry}` : ''}.`;
};

// BayLeaf's dollar allowance (bayleaf#194): a 5-hour session from the first request and a
// week ending Monday 00:00 Pacific, one pool for Standard and Sealed.
const metersFinding = (value) => {
  const { meters } = value;
  const resets = resetsNote(value.resets);
  if (!meters || typeof meters !== 'object' || Array.isArray(meters)) {
    return { state: 'note', finding: `BayLeaf could not read your allowance right now. Unknown does not mean used up.${resets}` };
  }
  const valid = (m) => m?.unit === 'usd' && Number.isFinite(m.used) && Number.isFinite(m.limit) && m.used >= 0 && m.limit > 0;
  const parts = [];
  let state = 'ok';
  let exhausted;
  let unknown = false;
  for (const [field, name] of [['session', 'This session'], ['weekly', 'This week']]) {
    const meter = meters[field];
    if (!valid(meter)) {
      parts.push(`${name}: unknown`);
      unknown = true;
      if (state === 'ok') state = 'note';
      continue;
    }
    const amount = `${usageMoney(meter.used)} of ${usageMoney(meter.limit)}`;
    if (field === 'session' && meter.started_at === null) {
      parts.push(`${name}: not started; the next request starts a 5-hour session with ${usageMoney(meter.limit)}`);
      continue;
    }
    const reset = utc(meter.resets_at);
    parts.push(`${name}: ${amount} (${usageShare(meter.used, meter.limit)} used${reset ? `, resets ${reset}` : ''})`);
    if (meter.status === 'exhausted' || meter.used >= meter.limit) {
      state = 'problem';
      // The week outlasts the session, so name it when both are used up.
      if (!exhausted || field === 'weekly') exhausted = `${field === 'weekly' ? "This week's" : "This session's"} allowance is used up until ${reset ?? 'it resets'}.`;
    } else if ((meter.limit - meter.used) / meter.limit < 0.1 && RANK[state] < RANK.warning) state = 'warning';
  }
  const units = 'Amounts are units of your BayLeaf allowance, shared by Standard and Sealed, not charges to you.';
  const finding = `${parts.join('; ')}. ${units}${unknown ? ' Unknown means BayLeaf could not read it right now, not that it is used up.' : ''}`;
  if (state === 'note') return { state, finding: `${finding}${resets}` };
  if (state === 'problem') return { state, finding, next: `${exhausted}${resets} Your dashboard has the details: ${DASHBOARD}` };
  if (state === 'warning') return { state, finding, next: `Nearly used up.${resets} See ${DASHBOARD} for details.` };
  return { state, finding: `${finding}${resets}` };
};

const usageFinding = (usage) => {
  if (usage.status === 'rejected') {
    return { state: 'note', finding: `Could not read your allowances (${describe(usage.reason)}).` };
  }
  // Prefer the dollar allowance when BayLeaf reports it; its budgets are then provider
  // circuit breakers, not the user's limit.
  if (usage.value && typeof usage.value === 'object' && Object.hasOwn(usage.value, 'meters') && usage.value.meters !== undefined) {
    return metersFinding(usage.value);
  }
  const money = usageMoney;
  const period = { daily: ' today', weekly: ' this week', monthly: ' this month' };
  const parts = [];
  let state = 'ok';
  let exhausted;
  for (const budget of Array.isArray(usage.value?.budgets) ? usage.value.budgets : []) {
    // A budget BayLeaf marks unenforced limits nothing: never show it as a limit.
    if (budget?.enforced === false) continue;
    // Only names this file knows: a label from the response never reaches the report.
    const name = BUDGET_NAMES[budget?.provider] ?? 'Another allowance';
    const { used, limit } = budget ?? {};
    if (budget?.status !== 'available' || !Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit <= 0) {
      parts.push(`${name}: unknown`);
      if (state === 'ok') state = 'note';
      continue;
    }
    const share = used / limit;
    const percent = share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`;
    const amount = budget.unit === 'usd' ? `${money(used)} of ${money(limit)}` : `${used} of ${limit} requests`;
    parts.push(`${name}: ${amount}${period[budget.period] ?? ''} (${percent} used)`);
    if (used >= limit) {
      state = 'problem';
      const reset = Date.parse(budget.resets_at);
      exhausted ??= `${name} is used up until ${Number.isFinite(reset) ? `${new Date(reset).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'it resets'}.`;
    } else if ((limit - used) / limit < 0.1 && RANK[state] < RANK.warning) state = 'warning';
  }
  if (parts.length === 0) return { state: 'note', finding: 'BayLeaf reported no allowances.' };
  if (state === 'note') return { state, finding: `${parts.join('; ')}. Unknown means BayLeaf could not read it right now, not that it is used up.` };
  const finding = `${parts.join('; ')}.`;
  if (state === 'problem') {
    return { state, finding, next: `${exhausted} Your dashboard has the details: https://api.bayleaf.dev/` };
  }
  if (state === 'warning') return { state, finding, next: 'Nearly used up. See https://api.bayleaf.dev/ for details.' };
  return { state, finding };
};

const campusFinding = (campus, signedIn) => {
  if (campus.status === 'rejected') return { state: 'note', finding: `Could not check Campus Pass (${describe(campus.reason)}).` };
  const { campus_network: onCampus, inference } = campus.value ?? {};
  if (onCampus === true && inference?.status === 'available') {
    return { state: 'ok', finding: signedIn ? 'On the campus network. Your key is used; Campus Pass (no key) would also work here.' : 'On the campus network: Campus Pass (no key) works here, but OpenChamber still needs a sign-in.' };
  }
  if (onCampus === true) {
    return { state: 'note', finding: `On the campus network, but Campus Pass is ${inference?.status === 'unavailable' ? 'unavailable' : 'of unknown availability'} right now. OpenChamber uses your sign-in either way.` };
  }
  if (onCampus === false) return { state: 'ok', finding: signedIn ? 'Off campus: BayLeaf uses your key, as it should.' : 'Off campus: BayLeaf needs your sign-in here.' };
  return { state: 'note', finding: 'Could not tell whether this network is on campus.' };
};

export default {
  id: 'bayleaf',
  setup: async (ctx) => {
    const lifetime = new AbortController();
    const dir = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

    // Per-location state. The transforms below read `applied`, which a refresh replaces
    // whole, only after checking that the credential it fetched with is still current.
    // configAt: when `config` was fetched. attempt: the latest fetch, { at, ok, reason? },
    // for the doctor.
    // sealed: Sealed's models, or undefined; sealedAttempt as attempt, for Sealed.
    // transport: the pinned opencode-tinfoil that can carry Sealed (pinnedTransport()).
    let applied = { key: undefined, config: undefined, skills: [], configAt: undefined, attempt: undefined, sealed: undefined, sealedAttempt: undefined, transport: { missing: 'none' } };
    let reloaded = JSON.stringify([null, [], null, false]); // what OpenCode last reloaded with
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
      const next = {
        key: before.key,
        config: sameKey ? applied.config : undefined,
        skills: sameKey ? applied.skills : [],
        configAt: sameKey ? applied.configAt : undefined,
        attempt: undefined,
        sealed: sameKey ? applied.sealed : undefined,
        sealedAttempt: undefined,
        transport: applied.transport,
      };
      // Read on every pass: a plugin added later shows up after the next restart or refresh.
      // An empty list means OpenCode is still loading plugins: keep what plugin.updated said
      // (read again at commit time below, since that listener may run meanwhile).
      const plugins = await ctx.plugin?.list?.().catch(() => undefined);
      const ownTransport = plugins !== undefined && rows(plugins).length ? pinnedTransport(rows(plugins)) : undefined;
      let status; // undefined clears a "needs sign-in" mark
      if (before.key) {
        try {
          next.config = await fetchRemoteConfig(before.key, lifetime.signal);
          next.configAt = Date.now();
          next.attempt = { at: next.configAt, ok: true };
        } catch (error) {
          if (lifetime.signal.aborted) return true;
          warn('config refresh failed; keeping the last good config', error);
          next.attempt = { at: Date.now(), ok: false, reason: describe(error) };
          if (error.status === 401) status = { status: 'needs_auth' };
        }
        // Sealed is optional: a failure keeps the last good models for this key, and
        // never touches Standard. 503 means BayLeaf turned Sealed off: drop its models.
        try {
          next.sealed = await fetchSealedModels(lifetime.signal);
          next.sealedAttempt = { at: Date.now(), ok: true };
        } catch (error) {
          if (lifetime.signal.aborted) return true;
          warn('Sealed config refresh failed', error);
          next.sealedAttempt = { at: Date.now(), ok: false, reason: describe(error) };
          if (error.status === 503 || error.status === 404 || error.status === 410) next.sealed = undefined;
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
      next.transport = ownTransport ?? applied.transport;
      applied = next;
      if (before.key) await setStatus(before.connection, status);
      const state = JSON.stringify([next.config ?? null, next.skills, next.sealed ?? null, next.transport.version]);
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

    // OpenCode lists no plugins while they are still setting up (this one included), and
    // announces the full list with plugin.updated moments later. Recheck the pinned
    // transport then, with no network request. A pin change also changes the
    // provider code and can switch from legacy settings to an explicit V3 proxy.
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({ types: ['plugin.updated'], signal: lifetime.signal })) {
          const plugins = await ctx.plugin?.list?.().catch(() => undefined);
          if (plugins === undefined || lifetime.signal.aborted) continue;
          const transport = pinnedTransport(rows(plugins));
          if (JSON.stringify(transport) === JSON.stringify(applied.transport)) continue;
          applied = { ...applied, transport };
          const state = JSON.stringify([applied.config ?? null, applied.skills, applied.sealed ?? null, transport.version]);
          if (state !== reloaded) {
            reloaded = state;
            await reloadAll();
          }
        }
      } catch (error) {
        if (!lifetime.signal.aborted) warn('plugin events ended', error);
      }
    })();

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
      // Sealed shares the sign-in (the same BayLeaf key) but is its own provider, so its
      // models are never confused with plaintext ones. Registered only while the user's
      // own config pins opencode-tinfoil; each model starts on SEALED_UNPINNED, which only
      // that plugin's transform replaces (see TINFOIL_PROVIDER). Left alone otherwise, so
      // a terminal Sealed login's provider keeps working.
      if (!applied.sealed || !applied.transport.version || openCodeTooOld(openCodeVersion(ctx))) return;
      providers.update(SEALED_PROVIDER_ID, (provider) => {
        provider.name = 'BayLeaf Sealed';
        provider.integrationID = INTEGRATION_ID;
        provider.activation = 'auto';
        provider.package = TINFOIL_PROVIDER;
        provider.settings = { ...provider.settings, ...structuredClone(SEALED_SETTINGS) };
        // In V3 the pinned plugin uses attestationBundleURL for both relays.
        if (usesV3(applied.transport.version)) provider.settings.tinfoil.proxyURL = `${API}/sealed`;
      });
      for (const [id, entry] of Object.entries(applied.sealed)) {
        providers.models.update(SEALED_PROVIDER_ID, id, (model) => {
          model.name = entry.name;
          model.package = SEALED_UNPINNED;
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

    // ---- bayleaf_doctor: read-only; it changes no setting and applies nothing ----

    // `opencode auth login https://api.bayleaf.dev` registers a wellknown source (listed as
    // an integration) and stores a key under it; `opencode auth logout` removes only the key.
    const terminalLogin = async () => {
      const result = await ctx.integration.list().catch(() => undefined);
      if (!Array.isArray(unwrap(result))) return { unknown: true };
      const list = rows(result);
      if (!list.some((integration) => integration?.id === TERMINAL_LOGIN_ID)) return { registered: false };
      const connection = await ctx.integration.connection.active(TERMINAL_LOGIN_ID).catch(() => undefined);
      const credential = connection ? await ctx.integration.connection.resolve(connection).catch(() => undefined) : undefined;
      const key = credential?.type === 'key' ? credential.key : credential?.type === 'oauth' ? credential.access : undefined;
      return { registered: true, key: key || undefined };
    };

    // The keys the doctor may hold, for redact().
    const secrets = async () => {
      const [extension, terminal] = await Promise.all([active().catch(() => ({})), terminalLogin().catch(() => ({}))]);
      return [extension.key, terminal.key, applied.key];
    };

    const diagnose = async (signal) => {
      const findings = [];
      const add = (check, { state, finding, next }) => findings.push(next ? { check, state, finding, next } : { check, state, finding });
      // A read that failed is reported as unread, never as a fact about the setup.
      let unread = false;
      const [extension, terminal] = await Promise.all([
        active().catch(() => ({ unknown: true })),
        terminalLogin().catch(() => ({ unknown: true })),
      ]);
      const key = extension.key ?? terminal.key;
      const withKey = (read) => (key ? read() : Promise.resolve(undefined));
      const [latest, whoami, usage, campus, fresh] = await Promise.allSettled([
        latestRelease(signal),
        withKey(() => apiJSON('/whoami', key, signal)),
        withKey(() => apiJSON('/usage', key, signal)),
        apiJSON('/campus-pass', undefined, signal),
        withKey(() => fetchRemoteConfig(key, signal)),
      ]);
      const FAILED = Symbol('unread');
      const [modelList, defaultModel, providerList, skillList] = await Promise.all(
        [ctx.model.list(), ctx.model.default(), ctx.provider.list(), ctx.skill.list()].map((read) => read.catch(() => FAILED)),
      );
      const cannotRead = (what) => {
        unread = true;
        return { state: 'note', finding: `Could not read ${what} from OpenCode.` };
      };

      add('Extension', versionFinding(latest));
      add('OpenCode', openCodeFinding(openCodeVersion(ctx)));
      const restart = restartFinding(await installedVersion());
      if (restart) add('Restart needed', restart);

      if (extension.key && terminal.key) {
        add('Sign-in', {
          state: 'note',
          finding: 'Signed in twice, with the extension and a terminal login (opencode auth login). Harmless: the extension\'s key is used; Connect provider just lists BayLeaf twice.',
          next: 'Optional tidy-up in Settings > Providers: if you also run opencode in a terminal, keep api.bayleaf.dev (the terminal needs it) and remove the extension\'s BayLeaf connection; otherwise remove api.bayleaf.dev.',
        });
      } else if (extension.key) {
        add('Sign-in', { state: 'ok', finding: 'Signed in with the extension.' });
        if (terminal.registered) add('Terminal login', { state: 'note', finding: 'An old terminal login (api.bayleaf.dev) is registered without a key. Harmless: the extension\'s sign-in is used.' });
      } else if (terminal.key) {
        add('Sign-in', { state: 'ok', finding: 'Signed in through a terminal login (opencode auth login), not the extension.' });
      } else if (extension.unknown || terminal.unknown) {
        add('Sign-in', { state: 'warning', finding: 'Could not read your sign-in state from OpenCode.', next: 'Run the doctor again; if this repeats, restart OpenChamber.' });
        unread = true;
      } else if (terminal.registered) {
        add('Sign-in', {
          state: 'problem',
          finding: 'Not signed in. A terminal login (api.bayleaf.dev) is registered but its key is gone, as after opencode auth logout.',
          next: `${SIGN_IN} (Terminal alternative: opencode auth login https://api.bayleaf.dev)`,
        });
      } else {
        add('Sign-in', { state: 'problem', finding: 'Not signed in to BayLeaf.', next: SIGN_IN });
      }

      const refused = whoami.status === 'rejected' && (whoami.reason?.status === 401 || whoami.reason?.status === 403);
      if (key) {
        if (whoami.status === 'fulfilled') {
          const email = typeof whoami.value?.email === 'string' && EMAIL.test(whoami.value.email) ? whoami.value.email : 'your account';
          add('Account', { state: 'ok', finding: `The key works, for ${email}.` });
        } else if (refused) {
          add('Account', {
            state: 'problem',
            finding: 'BayLeaf refused the saved key: it was revoked or replaced.',
            next: extension.key
              ? 'Remove the BayLeaf connection in Settings > Providers, then sign in again (Connect provider > BayLeaf > Sign in with UCSC).'
              : 'In a terminal: opencode auth login https://api.bayleaf.dev',
          });
        } else {
          add('Account', { state: 'warning', finding: `Could not reach BayLeaf (${describe(whoami.reason)}).`, next: 'Check your connection, and https://status.bayleaf.dev.' });
        }
      }

      // Models: what OpenCode offers now, against what BayLeaf curates now, for either login.
      const available = modelList === FAILED ? [] : rows(modelList).filter((model) => model?.providerID === PROVIDER_ID);
      const curated = fresh.status === 'fulfilled' ? fresh.value : undefined;
      if (key) {
        const count = `${available.length} BayLeaf model${available.length === 1 ? '' : 's'} available`;
        const fetched = extension.key && applied.configAt ? `, list fetched ${ago(Date.now() - applied.configAt)}` : '';
        const lastFailed = extension.key && applied.attempt && !applied.attempt.ok ? ` The last refresh failed (${applied.attempt.reason}).` : '';
        const offered = new Set(available.map((model) => model?.id));
        const wanted = curated ? Object.keys(curated.models) : [];
        const drift = curated && (wanted.some((id) => !offered.has(id)) || [...offered].some((id) => !curated.models[id]));
        if (modelList === FAILED) {
          add('Models', cannotRead('the model list'));
        } else if (refused) {
          add('Models', { state: 'problem', finding: `${count}; the list cannot be refreshed with the saved key.`, next: 'Fix the sign-in first (see Account).' });
        } else if (fresh.status === 'rejected') {
          add('Models', { state: 'warning', finding: `${count}${fetched}. BayLeaf's model list cannot be fetched right now (${describe(fresh.reason)}).`, next: 'Check https://status.bayleaf.dev; the list refreshes every 10 minutes.' });
        } else if (available.length === 0) {
          add('Models', { state: 'problem', finding: 'No BayLeaf models are available.', next: 'Restart OpenChamber. If they still do not show, see https://github.com/bayleaf-ucsc/bayleaf/blob/main/SUPPORT.md' });
        } else if (drift) {
          add('Models', { state: 'warning', finding: `${count}${fetched}, but out of date: BayLeaf now curates ${wanted.length}, not the same set.${lastFailed}`, next: 'It updates within 10 minutes; to update now, restart OpenChamber.' });
        } else {
          add('Models', { state: 'ok', finding: `${count}${fetched}, matching BayLeaf's list.${lastFailed}` });
        }

        // Sealed: what this extension registered, from its own last fetch (no new request).
        if (extension.key && modelList !== FAILED) {
          const sealed = rows(modelList).filter((model) => model?.providerID === SEALED_PROVIDER_ID);
          const sealedFailed = applied.sealedAttempt && !applied.sealedAttempt.ok ? ` The last refresh failed (${applied.sealedAttempt.reason}).` : '';
          if (sealed.length > 0 && tinfoilBrokenHere(applied.transport.version)) {
            add('Sealed', { state: 'note', finding: `${sealed.length} BayLeaf Sealed model${sealed.length === 1 ? '' : 's'} listed, but they cannot answer on this OpenCode (see Sealed transport).` });
          } else if (sealed.length > 0) {
            add('Sealed', { state: 'ok', finding: `${sealed.length} BayLeaf Sealed model${sealed.length === 1 ? '' : 's'} available, encrypted on this computer by ${TINFOIL_PACKAGE}@${applied.transport.version} to an attested enclave.${sealedFailed}` });
          } else if (openCodeTooOld(openCodeVersion(ctx))) {
            add('Sealed', { state: 'note', finding: 'No BayLeaf Sealed models: this OpenCode is too old for Sealed (see Sealed transport).' });
          } else if (!applied.transport.version) {
            add('Sealed', { state: 'note', finding: 'No BayLeaf Sealed models: Sealed needs its encryption plugin (see Sealed transport).' });
          } else {
            add('Sealed', { state: 'note', finding: `No BayLeaf Sealed models right now.${sealedFailed || ' BayLeaf may have Sealed turned off.'}`, next: 'Standard models still work. Sealed returns on its own within 10 minutes of BayLeaf offering it.' });
          }
        }

        const current = defaultModel === FAILED ? undefined : unwrap(defaultModel);
        const recommended = (curated ?? applied.config)?.defaultModel;
        const name = (id) => available.find((model) => model?.id === id)?.name ?? id;
        const currentID = current?.modelID ?? current?.id;
        if (defaultModel === FAILED) {
          add('Default model', cannotRead('the default model'));
        } else if (!current) {
          add('Default model', { state: 'warning', finding: 'No default model is set.', next: 'Pick a BayLeaf model in the composer.' });
        } else if (current.providerID !== PROVIDER_ID) {
          add('Default model', {
            state: 'warning',
            finding: `New sessions start on ${current.providerID}/${currentID}, not BayLeaf.`,
            next: 'Pick a BayLeaf model in the composer, or remove "model" from your OpenCode config (opencode.json) so BayLeaf\'s recommendation applies.',
          });
        } else if (recommended && currentID !== recommended) {
          add('Default model', { state: 'note', finding: `New sessions start on ${name(currentID)}; BayLeaf recommends ${name(recommended)}. Fine if you chose it.` });
        } else {
          add('Default model', { state: 'ok', finding: `New sessions start on ${name(currentID)}${recommended ? ', BayLeaf\'s recommendation' : ''}.` });
        }
      }

      if (providerList === FAILED) {
        add('OpenCode Zen', cannotRead('the provider list'));
      } else if (rows(providerList).some((provider) => provider?.id === ZEN_PROVIDER_ID)) {
        add('OpenCode Zen', { state: 'warning', finding: 'Visible: its free models keep your prompts to train or improve models.', next: 'Avoid Zen models, or remove an "opencode" provider from your OpenCode config.' });
      } else {
        add('OpenCode Zen', { state: 'ok', finding: 'Hidden on purpose: its free models keep prompts. Leave it hidden.' });
      }

      const hosted = new Set(applied.skills.map((skill) => skill.name));
      const names = rows(skillList)
        .map((skill) => skill?.name)
        .filter((skillName) => typeof skillName === 'string' && (skillName.startsWith('bayleaf') || hosted.has(skillName)));
      const twice = [...new Set(names.filter((skillName, i) => names.indexOf(skillName) !== i))];
      if (skillList === FAILED) {
        add('Skills', cannotRead('the skill list'));
      } else if (twice.length) {
        add('Skills', { state: 'warning', finding: `Listed more than once: ${twice.join(', ')}.`, next: 'Keep one sign-in (the extension or the terminal login), then restart OpenChamber.' });
      } else if (names.length) {
        add('Skills', { state: 'ok', finding: `${names.length} BayLeaf skill${names.length === 1 ? '' : 's'}, each listed once.` });
      } else if (key) {
        add('Skills', { state: 'note', finding: 'No BayLeaf skills loaded.' });
      }

      // The retired Sealed login (opencode auth login https://api.bayleaf.dev/sealed): BayLeaf
      // answers 410 now, so it only clutters the integration list.
      const integrations = await ctx.integration.list().catch(() => undefined);
      if (Array.isArray(unwrap(integrations)) && rows(integrations).some((integration) => integration?.id === `${API}/sealed`)) {
        add('Retired Sealed login', {
          state: 'warning',
          finding: 'A terminal Sealed login (api.bayleaf.dev/sealed) is still registered. BayLeaf retired it because BayLeaf could change its encryption setup at every start; BayLeaf now serves it an empty configuration, but remove it.',
          next: 'Remove it in a terminal: opencode auth logout https://api.bayleaf.dev/sealed. Sealed comes from the extension with your pinned opencode-tinfoil (see Sealed transport).',
        });
      }

      // Plugins OpenCode tried to load: a stale BayLeaf path, an old opencode-tinfoil.
      const plugins = await ctx.plugin?.list?.().catch(() => FAILED);
      if (plugins === FAILED) add('Plugins', cannotRead('the plugin list'));
      else if (plugins !== undefined) {
        const found = pluginFindings(rows(plugins), openCodeVersion(ctx));
        for (const [check, item] of found) add(check, item);
        if (!found.some(([check]) => check === 'Plugins')) add('Plugins', { state: 'ok', finding: 'Every BayLeaf-related plugin loaded.' });
      }
      if (providerList !== FAILED) {
        const others = otherSealed(rows(providerList));
        if (others.length) {
          add('Duplicate Sealed', {
            state: 'note',
            finding: `Besides the extension's BayLeaf Sealed, ${others.map((provider) => provider.id).join(', ')} also point${others.length === 1 ? 's' : ''} at BayLeaf Sealed (a hand-written provider or a terminal login), so Sealed models are listed twice, perhaps with an older setup.`,
            next: 'Remove it from "provider" in your OpenCode config (~/.config/opencode/opencode.json) unless you rely on it, then restart OpenChamber.',
          });
        }
      }

      add('Network', campusFinding(campus, Boolean(key)));
      if (key) add('Usage', usageFinding(usage));
      // Say what was skipped, so a missing line never reads as a pass.
      else add('Not checked', { state: 'note', finding: 'Account, models, default model, skills and usage: these need a sign-in.' });

      const flagged = findings.filter((item) => RANK[item.state] > 0);
      const status = flagged.reduce((worst, item) => (RANK[item.state] > RANK[worst] ? item.state : worst), 'ok');
      const incomplete = unread ? ' Some checks could not run.' : '';
      const summary = flagged.length
        ? `${flagged.length} to fix: ${flagged.map((item) => item.check).join(', ')}. Then run the doctor again.${incomplete}`
        : unread
          ? 'Nothing to fix found, but some checks could not run.'
          : 'All good';
      return { status, summary, items: findings };
    };

    // The opt-in live check: one fixed request to a Sealed model, through the same path a
    // chat takes: a throwaway session, removed afterwards. (ctx.generate.text runs no session
    // hooks, and opencode-tinfoil 0.4.2 encrypts from one, so it would fail closed there.) It
    // spends a little of the user's BayLeaf allowance; no conversation content.
    const liveSealed = async () => {
      const models = rows(await ctx.model.list().catch(() => [])).filter((model) => model?.providerID === SEALED_PROVIDER_ID);
      const model = models[0];
      if (!model) return { state: 'note', finding: 'Not run: no BayLeaf Sealed model is available (see Sealed above).' };
      const timeout = new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), LIVE_TIMEOUT_MS));
      try {
        const ask = async () => {
          // Not unwrap(): a session's own fields include `location`, which unwrap reads as a
          // wrapped result. Take the session itself, or its `data` if a host wraps it.
          const raw = await ctx.session.create({ title: 'BayLeaf doctor: Sealed test', model: { id: model.id, providerID: SEALED_PROVIDER_ID } });
          const created = typeof raw?.id === 'string' ? raw : raw?.data;
          if (typeof created?.id !== 'string') throw new Error('could not start a test session');
          try {
            return unwrap(await ctx.session.generate({ sessionID: created.id, prompt: LIVE_PROMPT }));
          } finally {
            await ctx.session.remove({ sessionID: created.id }).catch(() => {});
          }
        };
        const answer = await Promise.race([ask(), timeout]);
        const text = typeof answer?.text === 'string' ? answer.text : '';
        return /SEALED-?\s*OK/i.test(text)
          ? { state: 'ok', finding: `A test request to ${model.name ?? model.id} went through, encrypted to the enclave. It used a little of your BayLeaf allowance.` }
          : { state: 'warning', finding: `${model.name ?? model.id} answered, but not as expected.`, next: 'Try a Sealed model in a chat; if it fails, see https://github.com/bayleaf-ucsc/bayleaf/blob/main/SUPPORT.md' };
      } catch (error) {
        if (error?.name === 'TimeoutError') return { state: 'warning', finding: 'The test request did not finish within a minute.', next: 'Check https://status.bayleaf.dev, then try again.' };
        const message = String(error?.message ?? error).slice(0, 200);
        // A model that cannot be built never sends anything: this is the cached encryption
        // package, not BayLeaf.
        if (/bayleaf-sealed-needs-pinned/.test(message)) {
          return {
            state: 'problem',
            finding: 'The pinned encryption plugin did not take over the BayLeaf Sealed models, so OpenCode refused the request and nothing was sent.',
            next: `Check the Plugins and Sealed transport lines above. ${TINFOIL_SETUP}`,
          };
        }
        // The stream arrived and decrypted, but this OpenCode could not decode it (#193).
        if (/stream event|valid JSON string/i.test(message) && tinfoilBrokenHere(applied.transport.version)) {
          return { ...builtInSealedFinding(applied.transport.version), state: 'problem' };
        }
        const local = /baseURL|endpoint|route|no-route|not an object|undefined|construct|LoadError|does not export|opencode-tinfoil/i.test(message);
        return local
          ? {
              state: 'problem',
              finding: `OpenCode could not set up the encryption for Sealed with ${TINFOIL_PACKAGE}@${applied.transport.version ?? '?'}, so nothing was sent (${message}).`,
              next: `This is a version mismatch on this computer, not a BayLeaf outage (OpenCode ${openCodeVersion(ctx) ?? 'unknown'}, ${TINFOIL_PACKAGE}@${applied.transport.version ?? '?'}). Report it to the person and stop; there is nothing to fix by investigating. A newer OpenChamber or ${TINFOIL_PACKAGE} release will resolve it; see https://github.com/bayleaf-ucsc/bayleaf/blob/main/SUPPORT.md`,
            }
          : { state: 'warning', finding: `The test request failed (${message}).`, next: 'Check https://status.bayleaf.dev, then try again.' };
      }
    };

    await ctx.tool.transform((tools) => {
      tools.add({
        name: 'bayleaf_doctor',
        description:
          'Check the BayLeaf setup in OpenChamber and say what to fix: sign-in, key, models, default model, skills, ' +
          'campus network, usage allowances, extension version, plugins. Changes no settings. Use it when BayLeaf ' +
          'models are missing or failing, sign-in seems broken, or the user asks about their BayLeaf setup or usage. ' +
          'Pass {"sealed": true} only when BayLeaf Sealed models fail or the user asks to test Sealed: it also sends one ' +
          'short test request to a Sealed model.',
        // Direct, not inside Code Mode: a small model calls it by name without searching first.
        options: { codemode: false },
        // Any other input is accepted and ignored, so a stray argument never turns into an error.
        input: {
          type: 'object',
          properties: { sealed: { type: 'boolean', description: 'Also send one short test request to a BayLeaf Sealed model (it uses a little of your BayLeaf allowance).' } },
          additionalProperties: true,
        },
        execute: async (input, context) => {
          const signal = context?.signal ? AbortSignal.any([context.signal, lifetime.signal]) : lifetime.signal;
          try {
            const report = await diagnose(signal);
            if (input?.sealed === true) {
              const item = { check: 'Sealed test', ...(await liveSealed()) };
              report.items.push(item);
              if (RANK[item.state] > RANK[report.status]) report.status = item.state;
              if (RANK[item.state] > 0) {
                const flagged = report.items.filter((entry) => RANK[entry.state] > 0);
                report.summary = `${flagged.length} to fix: ${flagged.map((entry) => entry.check).join(', ')}. Then run the doctor again.`;
              }
            }
            return { content: redact(JSON.stringify(report), await secrets()) };
          } catch (error) {
            warn('doctor failed', error);
            const item = { check: 'Doctor', state: 'problem', finding: `The doctor could not finish (${describe(error)}).`, next: 'Run it again.' };
            return { content: JSON.stringify({ status: 'problem', summary: 'The doctor could not finish', items: [item] }) };
          }
        },
      });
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
