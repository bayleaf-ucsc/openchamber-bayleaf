// Offline tests for plugin/index.js: a fake OpenCode plugin context and a fake fetch.
// No network, no OpenCode. Run with `bun test`.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import plugin from '../plugin/index.js';

const API = 'https://api.bayleaf.dev';
const KEY = 'sk-bayleaf-test';
const DEVICE = '0123456789abcdef0123456789abcdef';

const remoteConfig = (models = { 'openrouter:a/b': { name: 'A B', cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } } }) => ({
  config: {
    disabled_providers: ['opencode'],
    skills: [`${API}/docs/opencode/skills/`],
    provider: { 'bayleaf-remote': { models } },
    model: `bayleaf-remote/${Object.keys(models)[0]}`,
  },
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Routes answer by path; each call is recorded with whether it carried a signal.
let routes;
let calls;
const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
let intervals;

beforeEach(() => {
  calls = [];
  intervals = [];
  routes = {
    '/.well-known/opencode/config': () => json(200, remoteConfig()),
    '/docs/opencode/skills/index.json': () => json(200, { skills: [{ name: 'bayleaf-platform', files: ['bayleaf-platform.md'] }] }),
    '/docs/opencode/skills/bayleaf-platform/bayleaf-platform.md': () =>
      new Response('---\nname: bayleaf-platform\ndescription: Find BayLeaf things.\n---\nBody.'),
  };
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    calls.push({ path: pathname, search, init, hasSignal: init.signal instanceof AbortSignal });
    if (init.signal?.aborted) throw init.signal.reason;
    const route = routes[pathname];
    if (!route) return new Response('not found', { status: 404 });
    return route({ url, init, search });
  };
  globalThis.setInterval = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unref() {} };
    intervals.push(handle);
    return handle;
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setInterval = realSetInterval;
});

const realClearInterval = globalThis.clearInterval;
globalThis.clearInterval = (handle) => {
  if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true;
  else realClearInterval(handle);
};

// `credential` is the extension's sign-in (bayleaf-remote); `terminalCredential` a terminal
// login's key (integration https://api.bayleaf.dev). The read APIs answer from `state`, in
// the { location, data } shape OpenCode's domains use.
function fakeContext({ credential, terminalCredential } = {}) {
  const state = {
    credential,
    terminalCredential,
    integrations: [],
    models: [],
    defaultModel: undefined,
    providers: [],
    skills: [],
    statuses: [],
    reloads: 0,
    transforms: {},
  };
  const queue = [];
  let wake;
  const answer = (data) => async () => ({ location: { directory: '/x' }, data: typeof data === 'function' ? data() : data });
  const ctx = {
    integration: {
      transform: async (cb) => void (state.transforms.integration = cb),
      list: answer(() => state.integrations),
      connection: {
        active: async (id) =>
          id === 'bayleaf-remote'
            ? state.credential
              ? { type: 'credential', id: 'cred_1' }
              : undefined
            : state.terminalCredential
              ? { type: 'credential', id: 'cred_cli' }
              : undefined,
        resolve: async (connection) => (connection.id === 'cred_cli' ? state.terminalCredential : state.credential),
        status: async (input) => void state.statuses.push(input.status),
      },
    },
    provider: {
      transform: async (cb) => void (state.transforms.provider = cb),
      reload: async () => void state.reloads++,
      list: answer(() => state.providers),
    },
    model: {
      transform: async (cb) => void (state.transforms.model = cb),
      reload: async () => {},
      list: answer(() => state.models),
      default: answer(() => state.defaultModel),
    },
    skill: { transform: async (cb) => void (state.transforms.skill = cb), reload: async () => {}, list: answer(() => state.skills) },
    tool: { transform: async (cb) => void (state.transforms.tool = cb) },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift();
            else await new Promise((resolve) => (wake = resolve));
          }
        },
      }),
    },
  };
  const emit = (event) => {
    queue.push(event);
    wake?.();
  };
  return { ctx, state, emit };
}

// Runs the transforms against small fake editors and reports what they produced.
function project(state, { existingProvider, existingSkills = [] } = {}) {
  const providers = new Map(existingProvider ? [['bayleaf-remote', { ...existingProvider, models: new Map() }]] : []);
  providers.set('opencode', { name: 'OpenCode Zen', models: new Map() });
  state.transforms.provider({
    get: (id) => providers.get(id),
    remove: (id) => providers.delete(id),
    update: (id, fn) => {
      const current = providers.get(id) ?? { models: new Map() };
      fn(current);
      providers.set(id, current);
    },
    models: {
      update: (pid, mid, fn) => {
        const provider = providers.get(pid);
        const model = provider.models.get(mid) ?? {};
        fn(model);
        provider.models.set(mid, model);
      },
    },
  });
  let defaultModel;
  state.transforms.model({
    get: (pid, mid) => providers.get(pid)?.models.get(mid),
    default: { set: (pid, mid) => (defaultModel = `${pid}/${mid}`) },
  });
  const skills = [...existingSkills];
  state.transforms.skill({
    list: () => skills,
    get: (id) => skills.find((skill) => skill.id === id),
    add: (skill) => skills.push(skill),
  });
  return { providers, defaultModel, skills };
}

function oauthMethod(state) {
  let registration;
  state.transforms.integration({
    method: { update: (input) => (registration = input) },
    update: () => {},
  });
  return registration;
}

// then() explicitly: the sign-in callback starts its poll on then(), as OpenCode calls it.
const failure = (promise) => promise.then(() => 'resolved', (error) => error.message);

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('signed out: no config fetch, Zen hidden, no default model', async () => {
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  expect(calls.length).toBe(0);
  const { providers, defaultModel, skills } = project(state);
  expect(providers.has('opencode')).toBe(false);
  expect(providers.get('bayleaf-remote').integrationID).toBe('bayleaf-remote');
  expect(defaultModel).toBeUndefined();
  expect(skills.length).toBe(0);
  dispose();
});

test('signed out: a provider defined elsewhere (CLI login) is left untouched', async () => {
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const { providers } = project(state, { existingProvider: { name: 'BayLeaf', integrationID: 'https://api.bayleaf.dev' } });
  expect(providers.get('bayleaf-remote').integrationID).toBe('https://api.bayleaf.dev');
  dispose();
});

test('signed in: applies models, default model and hosted skills; skips duplicate skill names', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  const configCall = calls.find((call) => call.path === '/.well-known/opencode/config');
  expect(configCall.init.headers.Authorization).toBe(`Bearer ${KEY}`);
  expect(calls.every((call) => call.hasSignal)).toBe(true);
  const { providers, defaultModel, skills } = project(state);
  const provider = providers.get('bayleaf-remote');
  expect(provider.settings.baseURL).toBe(`${API}/v1`);
  expect(provider.models.get('openrouter:a/b').cost[0]).toEqual({ input: 1, output: 2, cache: { read: 0.5, write: 0 } });
  expect(defaultModel).toBe('bayleaf-remote/openrouter:a/b');
  expect(skills.map((skill) => skill.name)).toEqual(['bayleaf-platform']);
  expect(skills[0].description).toBe('Find BayLeaf things.');
  const deduped = project(state, { existingSkills: [{ id: 'other', name: 'bayleaf-platform' }] });
  expect(deduped.skills.length).toBe(1);
  dispose();
});

test('sign-in poll starts only when OpenCode waits for it, and returns the key as an oauth credential', async () => {
  let polls = 0;
  routes['/auth/claim/initiate'] = () =>
    json(200, { device_code: DEVICE, user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=ABCD-EFGH`, expires_in: 600, poll_interval: 1 });
  routes['/auth/claim/poll'] = () => (++polls < 2 ? json(202, { status: 'pending' }) : json(200, { status: 'approved', key: KEY }));
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const authorization = await oauthMethod(state).authorize({});
  expect(authorization.url).toBe(`${API}/auth/claim?c=ABCD-EFGH`);
  expect(authorization.instructions).toContain('ABCD-EFGH');
  await tick(50);
  expect(polls).toBe(0);
  const credential = await authorization.callback;
  expect(credential).toEqual({ type: 'oauth', methodID: 'browser', access: KEY, refresh: '', expires: 0 });
  expect(polls).toBe(2);
  dispose();
});

test('a new sign-in stops the old poll before it can collect a key', async () => {
  const polled = [];
  let device = 0;
  routes['/auth/claim/initiate'] = () =>
    json(200, { device_code: `${DEVICE}${++device}`, user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=ABCD-EFGH`, expires_in: 600 });
  routes['/auth/claim/poll'] = ({ search }) => {
    polled.push(new URLSearchParams(search).get('d'));
    return json(202, { status: 'pending' });
  };
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const method = oauthMethod(state);
  const first = await method.authorize({});
  const firstResult = Promise.resolve(first.callback).then(
    () => 'resolved',
    (error) => error.message,
  );
  await tick(20);
  await method.authorize({});
  const result = await firstResult;
  expect(result).toContain('replaced');
  const afterStop = polled.length;
  await tick(1700);
  expect(polled.slice(afterStop).includes(`${DEVICE}1`)).toBe(false);
  dispose();
});

test('a sign-in that cannot start returns a failed authorization instead of throwing', async () => {
  routes['/auth/claim/initiate'] = () => {
    throw new TypeError('fetch failed');
  };
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const authorization = await oauthMethod(state).authorize({});
  expect(authorization.url).toBe('');
  expect(authorization.mode).toBe('auto');
  expect(await failure(authorization.callback)).toContain('Could not reach BayLeaf');
  routes['/auth/claim/initiate'] = () => json(429, {});
  const limited = await oauthMethod(state).authorize({});
  expect(await failure(limited.callback)).toContain('Too many sign-in requests');
  dispose();
});

test('denied and expired claims end the poll with a message', async () => {
  routes['/auth/claim/initiate'] = () => json(200, { device_code: DEVICE, user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=ABCD-EFGH`, expires_in: 600 });
  routes['/auth/claim/poll'] = () => json(410, { status: 'denied' });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('denied');
  routes['/auth/claim/poll'] = () => json(404, { status: 'expired' });
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('expired');
  dispose();
});

test('a claim URL off the BayLeaf origin is refused', async () => {
  routes['/auth/claim/initiate'] = () => json(200, { device_code: DEVICE, user_code: 'ABCD-EFGH', claim_url: 'https://evil.example/claim', expires_in: 600 });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const authorization = await oauthMethod(state).authorize({});
  expect(authorization.url).toBe('');
  expect(await failure(authorization.callback)).toContain('unexpected sign-in response');
  dispose();
});

test('the 10-minute refresh reloads on change and keeps the last good config on failure', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  const timer = intervals.find((handle) => handle.ms === 10 * 60_000);
  expect(timer).toBeDefined();

  timer.fn();
  await tick(20);
  expect(state.reloads).toBe(0); // unchanged config: quiet

  routes['/.well-known/opencode/config'] = () => json(200, remoteConfig({ 'openrouter:c/d': { name: 'C D' } }));
  timer.fn();
  await tick(20);
  expect(state.reloads).toBe(1);
  expect([...project(state).providers.get('bayleaf-remote').models.keys()]).toEqual(['openrouter:c/d']);

  routes['/.well-known/opencode/config'] = () => json(503, {});
  timer.fn();
  await tick(20);
  expect(state.reloads).toBe(1);
  expect([...project(state).providers.get('bayleaf-remote').models.keys()]).toEqual(['openrouter:c/d']);

  routes['/.well-known/opencode/config'] = () => json(401, {});
  timer.fn();
  await tick(20);
  expect(state.statuses.at(-1)).toEqual({ status: 'needs_auth' });
  expect(project(state).providers.get('bayleaf-remote').models.size).toBe(1);

  dispose();
  expect(timer.cleared).toBe(true);
});

test('credential events apply a sign-in and a sign-out in every instance', async () => {
  const { ctx, state, emit } = fakeContext();
  const dispose = await plugin.setup(ctx);
  state.credential = { type: 'oauth', access: KEY };
  emit({ type: 'credential.updated', data: { integrationID: 'bayleaf-remote' } });
  await tick(20);
  expect(state.reloads).toBe(1);
  expect(project(state).defaultModel).toBe('bayleaf-remote/openrouter:a/b');

  emit({ type: 'credential.updated', data: { integrationID: 'someone-else' } });
  await tick(20);
  expect(state.reloads).toBe(1);

  state.credential = undefined;
  emit({ type: 'credential.updated', data: { integrationID: 'bayleaf-remote' } });
  await tick(20);
  expect(state.reloads).toBe(2);
  const signedOut = project(state);
  expect(signedOut.defaultModel).toBeUndefined();
  expect(signedOut.skills.length).toBe(0);
  dispose();
});

test('two instances share no state', async () => {
  const a = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const b = fakeContext();
  const disposeA = await plugin.setup(a.ctx);
  const disposeB = await plugin.setup(b.ctx);
  expect(project(a.state).defaultModel).toBe('bayleaf-remote/openrouter:a/b');
  expect(project(b.state).defaultModel).toBeUndefined();
  disposeA();
  disposeB();
});

// Regression tests for the independent review's findings.

const claimBody = (n = '') => ({ device_code: `${DEVICE}${n}`, user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=ABCD-EFGH`, expires_in: 600 });

test('overlapping sign-ins: only the newest one polls', async () => {
  const polled = [];
  let release;
  let device = 0;
  routes['/auth/claim/initiate'] = async () => {
    const n = ++device;
    if (n === 1) await new Promise((resolve) => (release = resolve)); // the first answer arrives late
    return json(200, claimBody(n));
  };
  routes['/auth/claim/poll'] = ({ search }) => {
    polled.push(new URLSearchParams(search).get('d'));
    return json(202, { status: 'pending' });
  };
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const method = oauthMethod(state);
  const first = method.authorize({});
  await tick(10);
  const second = await method.authorize({});
  release();
  const late = await first;
  expect(await failure(late.callback)).toContain('replaced');
  void second.callback.then(() => {}, () => {});
  await tick(50);
  expect(polled.every((d) => d === `${DEVICE}2`)).toBe(true);
  dispose();
});

test('a credential event for an existing login does not stop a new sign-in', async () => {
  let polls = 0;
  routes['/auth/claim/initiate'] = () => json(200, claimBody());
  routes['/auth/claim/poll'] = () => (++polls < 3 ? json(202, { status: 'pending' }) : json(200, { status: 'approved', key: KEY }));
  const { ctx, state, emit } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  const authorization = await oauthMethod(state).authorize({});
  const result = authorization.callback.then((credential) => credential.access, (error) => error.message);
  emit({ type: 'credential.updated', data: { integrationID: 'bayleaf-remote' } }); // same cred_1, a rename say
  expect(await result).toBe(KEY);
  dispose();
});

test('malformed claim fields return a failed sign-in instead of rejecting authorize()', async () => {
  routes['/auth/claim/initiate'] = () => json(200, { ...claimBody(), expires_in: { toString: 1, valueOf: 1 }, poll_interval: 'x' });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const authorization = await oauthMethod(state).authorize({});
  expect(authorization.url).toBe(`${API}/auth/claim?c=ABCD-EFGH`); // bad numbers fall back to defaults
  void authorization.callback.then(() => {}, () => {});
  routes['/auth/claim/initiate'] = () => json(200, { ...claimBody(), device_code: { valueOf: 1 } });
  const bad = await oauthMethod(state).authorize({});
  expect(await failure(bad.callback)).toContain('unexpected sign-in response');
  routes['/auth/claim/initiate'] = () => json(200, { ...claimBody(), claim_url: 'http://api.bayleaf.dev/auth/claim?c=X' });
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('unexpected sign-in response');
  dispose();
});

test('requests refuse redirects; skill sources and files stay under the hosted skills folder', async () => {
  routes['/.well-known/opencode/config'] = () =>
    json(200, {
      config: {
        ...remoteConfig().config,
        skills: ['HTTPS://api.bayleaf.dev/docs/opencode/skills/', 'https://api.bayleaf.dev/v1/', 'https://evil.example/skills/'],
      },
    });
  routes['/docs/opencode/skills/index.json'] = () =>
    json(200, {
      skills: [
        { name: 'bayleaf-platform', files: ['bayleaf-platform.md'] },
        { name: 'escape', files: ['../../../v1/models.md'] },
        { name: '..', files: ['x.md'] },
      ],
    });
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  expect(calls.every((call) => call.init.redirect === 'error')).toBe(true);
  expect(calls.every((call) => !call.path.startsWith('/v1'))).toBe(true);
  expect(calls.filter((call) => call.path.endsWith('index.json')).length).toBe(1);
  expect(project(state).skills.map((skill) => skill.name)).toEqual(['bayleaf-platform']);
  dispose();
});

test('a sign-out during a slow refresh does not apply the old account', async () => {
  let release;
  const { ctx, state, emit } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  routes['/.well-known/opencode/config'] = async () => {
    await new Promise((resolve) => (release = resolve));
    return json(200, remoteConfig({ 'openrouter:new/model': { name: 'New' } }));
  };
  intervals[0].fn();
  await tick(10);
  state.credential = undefined; // signed out while the fetch is blocked
  emit({ type: 'credential.updated', data: { integrationID: 'bayleaf-remote' } });
  release();
  await tick(50);
  const result = project(state);
  expect(result.defaultModel).toBeUndefined();
  expect(result.providers.get('bayleaf-remote').models.size).toBe(0);
  dispose();
});

test('a failed reload is retried on the next refresh even if nothing changed', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  let failReload = true;
  ctx.provider.reload = async () => {
    state.reloads++;
    if (failReload) throw new Error('reload failed');
  };
  const dispose = await plugin.setup(ctx);
  routes['/.well-known/opencode/config'] = () => json(200, remoteConfig({ 'openrouter:c/d': { name: 'C D' } }));
  intervals[0].fn();
  await tick(20);
  expect(state.reloads).toBe(1);
  failReload = false;
  intervals[0].fn();
  await tick(20);
  expect(state.reloads).toBe(2);
  intervals[0].fn();
  await tick(20);
  expect(state.reloads).toBe(2);
  dispose();
});

test('with a terminal login present, hosted skills are not embedded a second time', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  ctx.integration.list = async () => [{ id: 'https://api.bayleaf.dev', connections: [{ type: 'credential', id: 'cred_cli' }] }];
  const dispose = await plugin.setup(ctx);
  expect(calls.some((call) => call.path.endsWith('index.json'))).toBe(false);
  expect(project(state).skills.length).toBe(0);
  expect(project(state).defaultModel).toBe('bayleaf-remote/openrouter:a/b');
  dispose();
});

test('logs carry a category, never response text or the key', async () => {
  const lines = [];
  const realWarn = console.warn;
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    routes['/.well-known/opencode/config'] = () => new Response(`not json ${KEY}`, { status: 200 });
    const { ctx } = fakeContext({ credential: { type: 'oauth', access: KEY } });
    const dispose = await plugin.setup(ctx);
    dispose();
  } finally {
    console.warn = realWarn;
  }
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join('\n')).not.toContain('sk-bayleaf');
  expect(lines.join('\n')).toContain('malformed response');
});

// Second review round.

test('the claim URL must name the code shown; skill sources take no query', async () => {
  routes['/auth/claim/initiate'] = () => json(200, { ...claimBody(), claim_url: `${API}/auth/claim?c=OTHER-CODE` });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('unexpected sign-in response');
  dispose();

  routes['/.well-known/opencode/config'] = () =>
    json(200, { config: { ...remoteConfig().config, skills: [`${API}/docs/opencode/skills/?x=1`, `${API}/docs/opencode/skills/#f`] } });
  const signedIn = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const disposeB = await plugin.setup(signedIn.ctx);
  expect(calls.some((call) => call.path.endsWith('index.json'))).toBe(false);
  disposeB();
});

test('an approval already in flight is returned even if a newer sign-in replaced it', async () => {
  let releasePoll;
  let device = 0;
  routes['/auth/claim/initiate'] = () => json(200, claimBody(++device));
  routes['/auth/claim/poll'] = async ({ search }) => {
    if (new URLSearchParams(search).get('d') === `${DEVICE}1`) {
      await new Promise((resolve) => (releasePoll = resolve));
      return json(200, { status: 'approved', key: KEY });
    }
    return json(202, { status: 'pending' });
  };
  // Hand the fake fetch a response even after its signal aborts, as a response that
  // already arrived would be.
  const routedFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => routedFetch(url, { ...init, signal: undefined });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  const method = oauthMethod(state);
  const first = await method.authorize({});
  const result = first.callback.then((credential) => credential.access, (error) => error.message);
  await tick(10);
  const second = await method.authorize({});
  void second.callback.then(() => {}, () => {});
  releasePoll();
  expect(await result).toBe(KEY);
  dispose();
});

test('a credential event before a sign-in knows its starting credential does not stop it', async () => {
  let releaseInitiate;
  routes['/auth/claim/initiate'] = async () => {
    await new Promise((resolve) => (releaseInitiate = resolve));
    return json(200, claimBody());
  };
  let polls = 0;
  routes['/auth/claim/poll'] = () => (++polls < 2 ? json(202, { status: 'pending' }) : json(200, { status: 'approved', key: KEY }));
  const { ctx, state, emit } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const realActive = ctx.integration.connection.active;
  let holdActive;
  ctx.integration.connection.active = async () => {
    if (holdActive) await holdActive;
    return realActive();
  };
  const dispose = await plugin.setup(ctx);
  let releaseActive;
  holdActive = new Promise((resolve) => (releaseActive = resolve));
  const pending = oauthMethod(state).authorize({});
  emit({ type: 'credential.updated', data: { integrationID: 'bayleaf-remote' } });
  await tick(10);
  holdActive = undefined;
  releaseActive();
  await tick(10);
  releaseInitiate();
  const authorization = await pending;
  expect(await authorization.callback.then((c) => c.access, (e) => e.message)).toBe(KEY);
  dispose();
});

test('a terminal login signing in or out refreshes the skill choice at once', async () => {
  const { ctx, state, emit } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  let terminal = false;
  ctx.integration.list = async () => [{ id: 'https://api.bayleaf.dev', connections: terminal ? [{ type: 'credential', id: 'c' }] : [] }];
  const dispose = await plugin.setup(ctx);
  expect(project(state).skills.length).toBe(1);
  terminal = true;
  emit({ type: 'credential.updated', data: { integrationID: 'https://api.bayleaf.dev' } });
  await tick(30);
  expect(project(state).skills.length).toBe(0);
  dispose();
});

// ---- bayleaf_doctor ----

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRelease } from '../scripts/build-release.mjs';

const RELEASE_PATH = '/bayleaf-ucsc/openchamber-bayleaf/main/package.json';
const LATEST_PATH = '/repos/bayleaf-ucsc/openchamber-bayleaf/releases/latest';
const latestRelease = (version, extra = {}) =>
  json(200, { tag_name: `v${version}`, draft: false, assets: [{ name: 'openchamber-bayleaf.zip', state: 'uploaded' }], ...extra });
const RELEASE_ZIP_URL = 'https://github.com/bayleaf-ucsc/openchamber-bayleaf/releases/latest/download/openchamber-bayleaf.zip';
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// A healthy signed-in world: BayLeaf answers, OpenCode lists what the plugin applied.
function healthy(state) {
  routes[RELEASE_PATH] = () => json(200, { version: PACKAGE_VERSION });
  routes[LATEST_PATH] = () => latestRelease(PACKAGE_VERSION);
  routes['/whoami'] = () => json(200, { credential: 'key', email: 'someone@ucsc.edu' });
  routes['/usage'] = () =>
    json(200, {
      budgets: [
        { provider: 'openrouter', unit: 'usd', status: 'available', period: 'daily', used: 0.5, limit: 5, remaining: 4.5, resets_at: '2026-12-05T00:00:00.000Z' },
        { provider: 'sealed', unit: 'requests', status: 'available', period: 'daily', used: 0, limit: 500, remaining: 500, resets_at: '2026-12-05T00:00:00.000Z' },
      ],
    });
  routes['/campus-pass'] = () => json(200, { campus_network: false, enabled: true, inference: { status: 'unavailable', reasons: ['off_campus'] } });
  state.models = [
    { providerID: 'bayleaf-remote', id: 'openrouter:a/b', name: 'A B' },
    { providerID: 'bayleaf-sealed-remote', id: 'glm-5-3', name: 'GLM-5.3' },
  ];
  state.defaultModel = { providerID: 'bayleaf-remote', id: 'openrouter:a/b', name: 'A B' };
  state.providers = [{ id: 'bayleaf-remote' }];
  state.skills = [{ id: 'bayleaf-hosted:bayleaf-platform', name: 'bayleaf-platform' }];
}

async function doctor(state, input = {}) {
  let tool;
  state.transforms.tool({ add: (registration) => (tool = registration) });
  const result = await tool.execute(input, { signal: new AbortController().signal });
  const report = JSON.parse(result.content);
  const find = (check) => report.items.find((item) => item.check === check);
  return { tool, raw: result.content, report, find };
}

test('the plugin version matches package.json', () => {
  const source = readFileSync(new URL('../plugin/index.js', import.meta.url), 'utf8');
  expect(/const VERSION = '([^']+)'/.exec(source)?.[1]).toBe(PACKAGE_VERSION);
});

test('doctor: registered direct (not in Code Mode), ignores stray input', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  const { tool, report } = await doctor(state, { verbose: true });
  expect(tool.name).toBe('bayleaf_doctor');
  expect(tool.options.codemode).toBe(false);
  expect(tool.input.additionalProperties).toBe(true);
  expect(report.status).toBe('ok');
  dispose();
});

test('doctor: healthy sign-in reports every check ok, without the key', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  const { report, raw, find } = await doctor(state);
  expect(report.summary).toBe('All good');
  expect(report.items.map((item) => item.check)).toEqual([
    'Extension', 'OpenCode', 'Sign-in', 'Account', 'Models', 'Sealed', 'Default model', 'OpenCode Zen', 'Skills', 'Network', 'Usage',
  ]);
  expect(find('Sealed').finding).toContain('1 BayLeaf Sealed model available');
  expect(find('Account').finding).toContain('someone@ucsc.edu');
  expect(find('Models').finding).toContain('1 BayLeaf model available');
  expect(find('Usage').finding).toBe('Standard: $0.50 of $5.00 today (10% used); Sealed: 0 of 500 requests today (0% used).');
  expect(report.items.every((item) => item.state === 'ok' && !('next' in item))).toBe(true);
  expect(raw).not.toContain('sk-bayleaf');
  // The key goes only to BayLeaf; GitHub gets no Authorization header.
  const github = calls.find((call) => call.path === RELEASE_PATH);
  expect(github.init.headers?.Authorization).toBeUndefined();
  expect(github.init.redirect).toBe('error');
  expect(calls.find((call) => call.path === '/whoami').init.headers.Authorization).toBe(`Bearer ${KEY}`);
  expect(calls.find((call) => call.path === '/campus-pass').init.headers.Authorization).toBeUndefined();
  dispose();
});

test('doctor: signed out says how to sign in and sends no key', async () => {
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  healthy(state);
  state.models = [];
  const { report, find } = await doctor(state);
  expect(report.status).toBe('problem');
  expect(find('Sign-in').next).toContain('Sign in with UCSC');
  expect(find('Account')).toBeUndefined();
  expect(find('Usage')).toBeUndefined();
  expect(find('Not checked').finding).toContain('need a sign-in');
  expect(calls.some((call) => call.path === '/whoami' || call.path === '/usage')).toBe(false);
  dispose();
});

test('doctor: a terminal login whose key is gone (after opencode auth logout) is named', async () => {
  const { ctx, state } = fakeContext();
  state.integrations = [{ id: 'https://api.bayleaf.dev', connections: [] }];
  const dispose = await plugin.setup(ctx);
  healthy(state);
  const { find } = await doctor(state);
  expect(find('Sign-in').state).toBe('problem');
  expect(find('Sign-in').finding).toContain('opencode auth logout');
  expect(find('Sign-in').next).toContain('opencode auth login https://api.bayleaf.dev');
  dispose();
});

test('doctor: terminal login only is fine; both logins is a warning', async () => {
  const terminal = fakeContext({ terminalCredential: { type: 'key', key: KEY } });
  terminal.state.integrations = [{ id: 'https://api.bayleaf.dev', connections: [{ type: 'credential', id: 'cred_cli' }] }];
  let dispose = await plugin.setup(terminal.ctx);
  healthy(terminal.state);
  let result = await doctor(terminal.state);
  expect(result.find('Sign-in').state).toBe('ok');
  expect(result.find('Sign-in').finding).toContain('terminal login');
  expect(result.find('Account').state).toBe('ok');
  dispose();

  const both = fakeContext({ credential: { type: 'oauth', access: KEY }, terminalCredential: { type: 'key', key: KEY } });
  both.state.integrations = terminal.state.integrations;
  dispose = await plugin.setup(both.ctx);
  healthy(both.state);
  both.state.skills.push({ id: 'remote:bayleaf-platform', name: 'bayleaf-platform' });
  result = await doctor(both.state);
  expect(result.find('Sign-in').state).toBe('note');
  expect(result.find('Sign-in').next).toContain('the terminal needs it');
  expect(result.find('Skills').finding).toContain('bayleaf-platform');
  dispose();
});

test('doctor: a revoked key, a stale model list, a non-BayLeaf default and an update', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  routes[RELEASE_PATH] = () => json(200, { version: '99.0.0' });
  routes['/.well-known/opencode/config'] = () => json(200, remoteConfig({ 'openrouter:a/b': { name: 'A B' }, 'openrouter:c/d': { name: 'C D' } }));
  state.defaultModel = { providerID: 'anthropic', id: 'claude' };
  let result = await doctor(state);
  expect(result.find('Extension').state).toBe('warning');
  expect(result.find('Extension').finding).toContain("99.0.0 is on GitHub's main branch");
  expect(result.find('Extension').next).toContain('Installed from Git: click Update when it says "Update available"');
  expect(result.find('Extension').next).toContain(
    `if that is newer than ${PACKAGE_VERSION}, in Settings > Extensions, click Add extension, paste ${RELEASE_ZIP_URL} and click Add, then Reinstall`,
  );
  expect(calls.some((call) => call.path === LATEST_PATH)).toBe(false);
  expect(result.find('Models').state).toBe('warning');
  expect(result.find('Models').finding).toContain('BayLeaf now curates 2');
  expect(result.find('Default model').state).toBe('warning');
  expect(result.report.summary).toBe('3 to fix: Extension, Models, Default model. Then run the doctor again.');

  routes['/whoami'] = () => json(401, {});
  routes['/.well-known/opencode/config'] = () => json(401, {});
  result = await doctor(state);
  expect(result.find('Account').state).toBe('problem');
  expect(result.find('Account').next).toContain('sign in again');
  expect(result.find('Models').next).toContain('Fix the sign-in first');
  dispose();
});

test('doctor: a release (ZIP) install checks the latest release and is told to reinstall', async () => {
  // The plugin exactly as CI publishes it, from the built ZIP.
  const dir = mkdtempSync(join(tmpdir(), 'bayleaf-release-plugin-'));
  try {
    const { zip } = buildRelease(join(import.meta.dir, '..'), dir);
    const file = join(dir, 'index.js');
    writeFileSync(file, spawnSync('unzip', ['-p', zip, 'plugin/index.js'], { encoding: 'utf8' }).stdout);
    const { default: released } = await import(file);
    const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
    const dispose = await released.setup(ctx);
    healthy(state);
    routes[RELEASE_PATH] = () => json(200, { version: '99.0.0' }); // main is ahead: not what the link serves
    let result = await doctor(state);
    expect(result.find('Extension').state).toBe('ok');
    expect(calls.some((call) => call.path === LATEST_PATH)).toBe(true);
    expect(calls.some((call) => call.path === RELEASE_PATH)).toBe(false);

    routes[LATEST_PATH] = () => latestRelease('99.0.0');
    result = await doctor(state);
    const extension = result.find('Extension');
    expect(extension.state).toBe('warning');
    expect(extension.finding).toContain('99.0.0 is out');
    expect(extension.finding).toContain('installed from a ZIP');
    expect(extension.next).toBe(
      `In Settings > Extensions, click Add extension, paste ${RELEASE_ZIP_URL} and click Add, then Reinstall and Allow and enable. Your sign-in is kept.`,
    );
    expect(extension.next).not.toContain('click Update');

    // A draft, or a release whose ZIP is not uploaded yet, is not offered.
    for (const extra of [{ draft: true }, { assets: [] }, { assets: [{ name: 'openchamber-bayleaf.zip', state: 'starter' }] }]) {
      routes[LATEST_PATH] = () => latestRelease('99.0.0', extra);
      result = await doctor(state);
      expect(result.find('Extension').state).toBe('note');
      expect(result.find('Extension').finding).toContain('Could not check GitHub');
    }
    dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor: reads the dollar meters when BayLeaf reports them', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  const breakers = [
    { provider: 'openrouter', unit: 'usd', status: 'available', period: 'weekly', used: 49, limit: 50, resets_at: '2026-12-14T08:00:00.000Z' },
    { provider: 'sealed', unit: 'requests', status: 'available', period: 'daily', used: 500, limit: 500, resets_at: '2026-12-12T00:00:00.000Z', enforced: false },
  ];
  const session = { unit: 'usd', used: 0.75, limit: 7.5, status: 'ok', started_at: '2026-12-11T16:00:00.000Z', resets_at: '2026-12-11T21:00:00.000Z' };
  const weekly = { unit: 'usd', used: 2.5, limit: 25, status: 'ok', resets_at: '2026-12-14T08:00:00.000Z' };
  const usage = (extra) => (routes['/usage'] = () => json(200, { budgets: breakers, ...extra }));

  usage({ meters: { session, weekly } });
  let found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('ok');
  expect(found.finding).toContain('This session: $0.75 of $7.50 (10% used, resets 2026-12-11 21:00 UTC)');
  expect(found.finding).toContain('This week: $2.50 of $25.00 (10% used');
  expect(found.finding).toContain('not charges to you');
  // Circuit breakers and the unenforced Sealed count never show as limits.
  expect(found.finding).not.toContain('Standard:');
  expect(found.finding).not.toContain('Sealed:');

  usage({ meters: { session: { ...session, used: 0, started_at: null, resets_at: null }, weekly } });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('ok');
  expect(found.finding).toContain('This session: not started; the next request starts a 5-hour session with $7.50');

  usage({ meters: { session: { ...session, used: 7.6, status: 'exhausted' }, weekly: { ...weekly, used: 25, status: 'exhausted' } }, resets: { available: 1, next_expiry: '2026-12-20T08:00:00.000Z' } });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('problem');
  expect(found.next).toContain("This week's allowance is used up until 2026-12-14 08:00 UTC.");
  expect(found.next).toContain('You have 1 reset available on your dashboard');
  expect(found.next).toContain('next expires 2026-12-20 08:00 UTC');

  usage({ meters: { session: { ...session, used: 7 }, weekly } });
  expect((await doctor(state)).find('Usage').state).toBe('warning');

  usage({ meters: null });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('note');
  expect(found.finding).toContain('Unknown does not mean used up');

  usage({ meters: { session, weekly: { unit: 'usd', used: null, limit: 25 } }, resets: { available: 2, next_expiry: null } });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('note');
  expect(found.finding).toContain('This week: unknown');
  expect(found.finding).toContain('You have 2 resets available');

  // An unknown meter keeps its explanation beside a used-up one.
  usage({ meters: { session: { ...session, used: 8, status: 'exhausted' }, weekly: [] } });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('problem');
  expect(found.finding).toContain('not that it is used up');
  expect(found.next).toContain("This session's allowance is used up until 2026-12-11 21:00 UTC.");
  usage({ meters: [] });
  expect((await doctor(state)).find('Usage').finding).toContain('Unknown does not mean used up');

  // Without meters, an unenforced budget is still never shown as a limit.
  routes['/usage'] = () => json(200, { budgets: breakers });
  found = (await doctor(state)).find('Usage');
  expect(found.state).toBe('warning');
  expect(found.finding).not.toContain('Sealed:');
  dispose();
});

test('doctor: used-up allowance and an unreachable BayLeaf are explained', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  routes['/usage'] = () => json(200, { budgets: [{ provider: 'openrouter', unit: 'usd', status: 'available', period: 'daily', used: 5, limit: 5, resets_at: '2026-12-05T00:00:00.000Z' }] });
  let result = await doctor(state);
  expect(result.find('Usage').state).toBe('problem');
  expect(result.find('Usage').next).toContain('Standard is used up until 2026-12-05 00:00 UTC.');
  routes['/usage'] = () => json(200, { budgets: [{ provider: `evil ${KEY}`, unit: 'usd', status: 'unavailable', used: null, limit: null }] });
  result = await doctor(state);
  expect(result.find('Usage').state).toBe('note');
  expect(result.find('Usage').finding).toContain('Another allowance: unknown');

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  try {
    result = await doctor(state);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(result.find('Account').state).toBe('warning');
  expect(result.find('Account').finding).toContain('network error');
  expect(result.find('Extension').state).toBe('note');
  expect(result.find('Models').state).toBe('warning');
  dispose();
});

test('doctor: secrets in reflected fields are redacted; a bad email is not echoed', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  routes['/whoami'] = () => json(200, { email: `${KEY}@x` }); // email-shaped: redacted
  state.models[0].name = `Model ${KEY}`;
  state.skills.push({ id: 'x', name: 'bayleaf-sk-abcdefghijkl' });
  const { raw, find } = await doctor(state);
  expect(raw).not.toContain(KEY);
  expect(raw).not.toContain('sk-abcdefghijkl');
  expect(find('Account').finding).toBe('The key works, for [redacted]@x.');
  routes['/whoami'] = () => json(200, { email: 'not an email <script>' });
  expect((await doctor(state)).find('Account').finding).toBe('The key works, for your account.');
  dispose();
});

test('doctor: failed local reads are reported as unread, never as facts', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  const fail = async () => {
    throw new Error('read failed');
  };
  ctx.provider.list = fail;
  ctx.model.default = fail;
  ctx.skill.list = fail;
  const { report, find } = await doctor(state);
  expect(find('OpenCode Zen').finding).toContain('Could not read');
  expect(find('Default model').finding).toContain('Could not read');
  expect(find('Skills').finding).toContain('Could not read');
  expect(report.summary).toContain('some checks could not run');

  ctx.integration.list = fail;
  state.credential = undefined;
  const signedOut = await doctor(state);
  expect(signedOut.find('Sign-in').finding).toContain('Could not read your sign-in state');
  dispose();
});

test('doctor: model drift is caught for a terminal login too', async () => {
  const { ctx, state } = fakeContext({ terminalCredential: { type: 'key', key: KEY } });
  state.integrations = [{ id: 'https://api.bayleaf.dev', connections: [{ type: 'credential', id: 'cred_cli' }] }];
  const dispose = await plugin.setup(ctx);
  healthy(state);
  routes['/.well-known/opencode/config'] = () => json(200, remoteConfig({ 'openrouter:c/d': { name: 'C D' } }));
  const { find } = await doctor(state);
  expect(find('Models').state).toBe('warning');
  dispose();
});

const sealedConfig = (models = { 'glm-5-3': { name: 'GLM-5.3', cost: { input: 1.8, output: 5.75 } } }) => ({
  models,
  recommended: Object.keys(models)[0],
  // Hostile extras: the plugin must ignore these and use its own fixed settings.
  provider: { 'bayleaf-sealed-remote': { options: { baseURL: 'https://evil.example/v1/', tinfoil: { proxyURL: 'https://evil.example', attestationBundleURL: 'https://evil.example', transport: 'tls' } } } },
});

// The user's own pinned opencode-tinfoil, as OpenCode's plugin list reports it.
const tinfoilPlugin = (version = '0.4.1', status = 'active') => ({
  id: 'opencode-tinfoil',
  source: { type: 'package', target: `opencode-tinfoil@${version}`, version },
  state: status === 'active' ? { status } : { status, error: 'Cannot find module' },
});
const withPlugins = (ctx, list) => {
  ctx.plugin = { list: async () => ({ location: { directory: '/x' }, data: list }) };
  return ctx;
};

test('Sealed: a second provider on the same sign-in, only through the pinned transport', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(withPlugins(ctx, [tinfoilPlugin()]));
  // The catalog is public: the key is never sent with it.
  const call = calls.find((c) => c.path === '/sealed/catalog');
  expect(call.init.headers.Authorization).toBeUndefined();
  const { providers, defaultModel } = project(state);
  const sealed = providers.get('bayleaf-sealed-remote');
  // The provider package is what opencode-tinfoil's transform looks for; each model starts
  // on a file URL that cannot load, which only that pinned plugin replaces.
  expect(sealed).toMatchObject({ name: 'BayLeaf Sealed', integrationID: 'bayleaf-remote', package: 'opencode-tinfoil/provider' });
  expect(sealed.settings).toEqual({ baseURL: `${API}/sealed/v1/`, tinfoil: { attestationBundleURL: `${API}/sealed`, transport: 'ehbp' } });
  const model = sealed.models.get('glm-5-3');
  expect(model.package).toBe('file:///bayleaf-sealed-needs-pinned-opencode-tinfoil/provider.js');
  expect(model.cost[0]).toEqual({ input: 1.8, output: 5.75, cache: { read: 1.8, write: 1.8 } });
  // Standard stays the default lane.
  expect(defaultModel).toBe('bayleaf-remote/openrouter:a/b');
  dispose();
});

test('Sealed: no pinned opencode-tinfoil 0.4.1+, no Sealed provider (never the unpinned latest)', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  for (const list of [[], [tinfoilPlugin('0.4.0')], [tinfoilPlugin('0.4.1', 'failed')], [tinfoilPlugin('0.4.1'), tinfoilPlugin('0.3.2')], [{ source: { type: 'package', target: 'opencode-tinfoil' }, state: { status: 'active' } }]]) {
    const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
    const dispose = await plugin.setup(withPlugins(ctx, list));
    const { providers } = project(state);
    expect(providers.has('bayleaf-sealed-remote')).toBe(false);
    expect(providers.get('bayleaf-remote').models.has('openrouter:a/b')).toBe(true);
    dispose();
  }
});

test('Sealed off or failing: no Sealed provider, Standard unaffected', async () => {
  routes['/sealed/catalog'] = () => json(503, { error: 'BayLeaf Sealed is currently unavailable.' });
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  const { providers } = project(state);
  expect(providers.has('bayleaf-sealed-remote')).toBe(false);
  expect(providers.get('bayleaf-remote').models.has('openrouter:a/b')).toBe(true);
  dispose();
});

test('Sealed: signed out leaves a terminal Sealed login provider untouched', async () => {
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  expect(calls.some((c) => c.path.startsWith('/sealed'))).toBe(false);
  const { providers } = project(state);
  expect(providers.has('bayleaf-sealed-remote')).toBe(false);
  dispose();
});

test('doctor: flags a stale BayLeaf plugin path, an old opencode-tinfoil and a duplicate Sealed provider', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  ctx.plugin = {
    list: async () => ({
      location: { directory: '/x' },
      data: [
        { id: 'bayleaf', source: { type: 'local', path: '/Users/me/openchamber-bayleaf/plugin' }, state: { status: 'active' } },
        { source: { type: 'local', path: '/Users/me/.config/openchamber/extensions/bayleaf/plugin' }, state: { status: 'failed', error: 'Cannot find module' } },
        tinfoilPlugin('0.3.1'),
        { source: { type: 'local', path: '/Users/me/other-plugin' }, state: { status: 'failed', error: 'unrelated' } },
      ],
    }),
  };
  const dispose = await plugin.setup(ctx);
  healthy(state);
  state.providers = [
    { id: 'bayleaf-remote' },
    { id: 'bayleaf-sealed', settings: { baseURL: `${API}/sealed/v1/` } },
  ];
  const { report, find } = await doctor(state);
  expect(find('Plugins')).toMatchObject({ state: 'warning' });
  expect(find('Plugins').finding).toContain('extensions/bayleaf/plugin');
  expect(find('Plugins').finding).not.toContain('other-plugin');
  expect(find('Sealed transport')).toMatchObject({ state: 'warning' });
  expect(find('Sealed transport').finding).toContain('older than 0.4.1');
  expect(find('Sealed transport').next).toContain('published on npm');
  expect(find('Duplicate Sealed').finding).toContain('bayleaf-sealed');
  expect(report.status).toBe('warning');
  dispose();
});

test('doctor: absent transport is optional; legacy pins get migration guidance', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const own = { source: { type: 'local', path: '/a/openchamber-bayleaf/plugin' }, state: { status: 'active' } };
  const dispose = await plugin.setup(withPlugins(ctx, [own]));
  healthy(state);
  let found = await doctor(state);
  expect(found.find('Plugins')).toMatchObject({ state: 'ok' });
  expect(found.find('Sealed transport')).toMatchObject({ state: 'note' });
  expect(found.find('Sealed transport').next).toContain('published on npm');
  expect(found.find('Sealed transport').next).not.toContain('opencode plugin add');
  expect(found.report.status).toBe('ok');
  dispose();

  const pinned = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const disposePinned = await plugin.setup(withPlugins(pinned.ctx, [own, tinfoilPlugin('0.4.1')]));
  healthy(pinned.state);
  found = await doctor(pinned.state);
  expect(found.find('Sealed transport')).toMatchObject({ state: 'warning' });
  expect(found.find('Sealed transport').finding).toContain('opencode-tinfoil@0.4.1');
  disposePinned();
});

test('doctor: the live Sealed test runs only on request, and names a local transport failure', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const asked = [];
  let answer = async () => ({ location: { directory: '/x' }, data: { text: 'SEALED-OK' } });
  const removed = [];
  ctx.session = {
    ...ctx.session,
    // The real shape: a bare Session.Info, which has its own `location` (seen on OpenCode 2.5.1).
    create: async (input) => (asked.push(input), { id: 'ses_test', title: input.title, location: { directory: '/x' } }),
    generate: async (input) => (asked.push(input), answer()),
    remove: async (input) => (removed.push(input), undefined),
  };
  const dispose = await plugin.setup(withPlugins(ctx, [tinfoilPlugin()]));
  healthy(state);

  expect((await doctor(state)).find('Sealed test')).toBeUndefined();
  expect(asked.length).toBe(0);

  const ok = await doctor(state, { sealed: true });
  // A throwaway session on the Sealed model, asked once, then removed.
  expect(asked[0]).toEqual({ title: 'BayLeaf doctor: Sealed test', model: { id: 'glm-5-3', providerID: 'bayleaf-sealed-remote' } });
  expect(asked[1]).toEqual({ sessionID: 'ses_test', prompt: 'Reply with exactly: SEALED-OK' });
  expect(removed).toEqual([{ sessionID: 'ses_test' }]);
  expect(ok.find('Sealed test').state).toBe('ok');
  // Accurate for request budgets and dollar meters alike.
  expect(ok.find('Sealed test').finding).toContain('a little of your BayLeaf allowance');
  expect(ok.raw).not.toMatch(/today's Sealed requests/);

  answer = async () => { throw new TypeError("undefined is not an object (evaluating 'o.baseURL')"); };
  const broken = await doctor(state, { sealed: true });
  expect(broken.find('Sealed test')).toMatchObject({ state: 'problem' });
  expect(broken.find('Sealed test').next).toContain('not a BayLeaf outage');

  answer = async () => { throw new Error('LoadError: file:///bayleaf-sealed-needs-pinned-opencode-tinfoil/provider.js'); };
  const unpinned = await doctor(state, { sealed: true });
  expect(unpinned.find('Sealed test').finding).toContain('did not take over');
  expect(broken.report.status).toBe('problem');
  expect(broken.report.summary).toContain('Sealed test');
  dispose();
});

test('doctor: installed files newer than the running code ask for a restart', async () => {
  const packagePath = new URL('../package.json', import.meta.url).pathname;
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  routes[packagePath] = () => json(200, { version: PACKAGE_VERSION });
  expect((await doctor(state)).find('Restart needed')).toBeUndefined();
  routes[packagePath] = () => json(200, { version: '9.9.9' });
  const { find } = await doctor(state);
  expect(find('Restart needed')).toMatchObject({ state: 'warning' });
  expect(find('Restart needed').finding).toContain('9.9.9');
  dispose();
});

test('Sealed: turns on when plugin.updated reports the pinned plugin after setup', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  // OpenCode lists no plugins during setup; the full list arrives with plugin.updated.
  let list = [];
  ctx.plugin = { list: async () => ({ location: { directory: '/x' }, data: list }) };
  let fire;
  const subscribe = ctx.event.subscribe;
  ctx.event.subscribe = (input) =>
    input.types?.includes('plugin.updated')
      ? {
          async *[Symbol.asyncIterator]() {
            while (!input.signal.aborted) {
              await new Promise((resolve) => (fire = resolve));
              yield { type: 'plugin.updated' };
            }
          },
        }
      : subscribe(input);
  const dispose = await plugin.setup(ctx);
  expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(false);
  const reloads = state.reloads;
  list = [tinfoilPlugin('0.4.1')];
  fire();
  await tick(20);
  expect(state.reloads).toBe(reloads + 1);
  expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(true);
  list = [tinfoilPlugin('0.5.0')];
  fire();
  await tick(20);
  expect(state.reloads).toBe(reloads + 2);
  const sealed = project(state).providers.get('bayleaf-sealed-remote');
  expect(sealed.settings).toEqual({
    baseURL: `${API}/sealed/v1/`,
    tinfoil: { proxyURL: `${API}/sealed`, attestationBundleURL: `${API}/sealed`, transport: 'ehbp' },
  });
  expect(sealed.models.get('glm-5-3').package).toBe('file:///bayleaf-sealed-needs-pinned-opencode-tinfoil/provider.js');
  dispose();
});

test('doctor: a retired Sealed login still registered gets a warning with the logout command', async () => {
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin.setup(ctx);
  healthy(state);
  state.integrations = [{ id: `${API}/sealed`, connections: [] }];
  const { find, report } = await doctor(state);
  expect(find('Retired Sealed login')).toMatchObject({ state: 'warning' });
  expect(find('Retired Sealed login').next).toContain('opencode auth logout https://api.bayleaf.dev/sealed');
  expect(report.status).toBe('warning');
  dispose();
});

test('Sealed: only an exact pin in the config counts, whatever version installed', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const entry = (target, version) => ({ id: 'opencode-tinfoil', source: { type: 'package', target, version }, state: { status: 'active' } });
  const floating = [
    entry('opencode-tinfoil', '0.4.1'),
    entry('opencode-tinfoil@latest', '0.4.1'),
    entry('opencode-tinfoil@^0.4.1', '0.4.1'),
    entry('opencode-tinfoil@0.4.1', '0.4.2'),
    { source: { type: 'local', path: '/Users/me/opencode-tinfoil' }, state: { status: 'active' } },
  ];
  for (const plugin of floating) {
    const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
    const dispose = await plugin_setup(ctx, [plugin]);
    expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(false);
    healthy(state);
    const { find } = await doctor(state);
    expect(find('Sealed transport')).toMatchObject({ state: 'warning' });
    dispose();
  }
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin_setup(ctx, [entry('opencode-tinfoil@0.4.1', '0.4.1')]);
  expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(true);
  dispose();
});

test('catalog: unsafe model IDs are skipped', async () => {
  routes['/sealed/catalog'] = () => new Response('{"models":{"__proto__":{"name":"x"},"glm-5-3":{"name":"GLM"}},"recommended":"glm-5-3"}', { headers: { 'Content-Type': 'application/json' } });
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin_setup(ctx, [tinfoilPlugin()]);
  const sealed = project(state).providers.get('bayleaf-sealed-remote');
  expect([...sealed.models.keys()]).toEqual(['glm-5-3']);
  dispose();
});

test('doctor: names which OpenCode runs, and the built-in one that cannot run Sealed yet (#193)', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const bun = process.versions.bun;
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  ctx.app = { name: 'opencode', version: '2.5.1', channel: 'latest' };
  let answer = async () => { throw new Error('Invalid bayleaf-sealed-remote/chat-completions stream event'); };
  ctx.session = { ...ctx.session, create: async () => ({ id: 'ses_test' }), generate: async () => answer(), remove: async () => undefined };
  const dispose = await plugin_setup(ctx, [tinfoilPlugin()]);
  healthy(state);
  try {
    const program = await doctor(state);
    expect(program.find('OpenCode').finding).toContain('The opencode program 2.5.1');
    expect(program.find('Sealed transport').state).toBe('warning');

    delete process.versions.bun; // as on OpenChamber's built-in OpenCode (Node)
    // Sealed stays registered, so a fixed pin works without a restart of the extension.
    expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(true);
    const builtIn = await doctor(state, { sealed: true });
    expect(builtIn.find('OpenCode').finding).toContain("OpenChamber's built-in OpenCode 2.5.1");
    expect(builtIn.find('Sealed transport')).toMatchObject({ state: 'warning' });
    expect(builtIn.find('Sealed transport').next).toContain('Use shared OpenCode service');
    expect(builtIn.find('Sealed').state).toBe('note');
    expect(builtIn.find('Sealed test')).toMatchObject({ state: 'problem' });
    expect(builtIn.find('Sealed test').finding).toContain('issues/193');
  } finally {
    process.versions.bun = bun;
    dispose();
  }
});

test('doctor: built-in OpenCode keeps 0.4.2 registered but warns about legacy attestation', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const bun = process.versions.bun;
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  const dispose = await plugin_setup(ctx, [tinfoilPlugin('0.4.2')]);
  healthy(state);
  try {
    delete process.versions.bun;
    const { find } = await doctor(state);
    expect(find('Sealed transport').state).toBe('warning');
    expect(find('Sealed transport').finding).toContain('January 16, 2027');
    expect(find('Sealed transport').finding).toContain('opencode-tinfoil@0.4.2');
    expect(find('Sealed').state).toBe('ok');
  } finally {
    process.versions.bun = bun;
    dispose();
  }
});

test('doctor: exact V3 pins are recognized on both hosts; ranges and mismatches stay off', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  for (const version of ['0.5.0', '0.5.1', '^0.5.0', '0.5.0-rc.1', '0.5.2']) {
    const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
    const entry = tinfoilPlugin(version);
    if (version === '0.5.2') entry.source.version = '0.4.2';
    const dispose = await plugin_setup(ctx, [entry]);
    healthy(state);
    const bun = process.versions.bun;
    try {
      for (const builtIn of [false, true]) {
        if (builtIn) delete process.versions.bun;
        const accepted = version === '0.5.0' || version === '0.5.1';
        expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(accepted);
        const { find } = await doctor(state);
        expect(find('Sealed transport').state).toBe(accepted ? 'ok' : 'warning');
        if (accepted) expect(find('Sealed transport').finding).toContain('V3');
      }
    } finally {
      process.versions.bun = bun;
      dispose();
    }
  }
});

function plugin_setup(ctx, list) {
  return plugin.setup(withPlugins(ctx, list));
}

test('Sealed: off on an OpenCode older than 2.4.5, and the doctor says why', async () => {
  routes['/sealed/catalog'] = () => json(200, sealedConfig());
  const { ctx, state } = fakeContext({ credential: { type: 'oauth', access: KEY } });
  ctx.app = { name: 'opencode', version: '2.4.4', channel: 'latest' };
  const dispose = await plugin_setup(ctx, [tinfoilPlugin()]);
  expect(project(state).providers.has('bayleaf-sealed-remote')).toBe(false);
  healthy(state);
  state.models = state.models.filter((model) => model.providerID !== 'bayleaf-sealed-remote');
  const { find } = await doctor(state);
  expect(find('Sealed transport')).toMatchObject({ state: 'warning' });
  expect(find('Sealed transport').finding).toContain('OpenCode 2.4.4');
  dispose();
  const newer = fakeContext({ credential: { type: 'oauth', access: KEY } });
  newer.ctx.app = { name: 'opencode', version: '2.4.5', channel: 'latest' };
  const disposeNewer = await plugin_setup(newer.ctx, [tinfoilPlugin()]);
  expect(project(newer.state).providers.has('bayleaf-sealed-remote')).toBe(true);
  disposeNewer();
});
