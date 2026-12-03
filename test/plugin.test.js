// Offline tests for plugin/index.js: a fake OpenCode plugin context and a fake fetch.
// No network, no OpenCode. Run with `bun test`.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import plugin from '../plugin/index.js';

const API = 'https://api.bayleaf.dev';
const KEY = 'sk-bayleaf-test';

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

function fakeContext({ credential } = {}) {
  const state = { credential, statuses: [], reloads: 0, transforms: {} };
  const queue = [];
  let wake;
  const ctx = {
    integration: {
      transform: async (cb) => void (state.transforms.integration = cb),
      connection: {
        active: async () => (state.credential ? { type: 'credential', id: 'cred_1' } : undefined),
        resolve: async () => state.credential,
        status: async (input) => void state.statuses.push(input.status),
      },
    },
    provider: { transform: async (cb) => void (state.transforms.provider = cb), reload: async () => void state.reloads++ },
    model: { transform: async (cb) => void (state.transforms.model = cb), reload: async () => {} },
    skill: { transform: async (cb) => void (state.transforms.skill = cb), reload: async () => {} },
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
    json(200, { device_code: 'd1', user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=ABCD-EFGH`, expires_in: 600, poll_interval: 1 });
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
    json(200, { device_code: `d${++device}`, user_code: 'ABCD-EFGH', claim_url: `${API}/auth/claim?c=X`, expires_in: 600 });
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
  expect(result).toContain('replaced or cancelled');
  const afterStop = polled.length;
  await tick(1700);
  expect(polled.slice(afterStop).includes('d1')).toBe(false);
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
  routes['/auth/claim/initiate'] = () => json(200, { device_code: 'd', user_code: 'U', claim_url: `${API}/auth/claim?c=U`, expires_in: 600 });
  routes['/auth/claim/poll'] = () => json(410, { status: 'denied' });
  const { ctx, state } = fakeContext();
  const dispose = await plugin.setup(ctx);
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('denied');
  routes['/auth/claim/poll'] = () => json(404, { status: 'expired' });
  expect(await failure((await oauthMethod(state).authorize({})).callback)).toContain('expired');
  dispose();
});

test('a claim URL off the BayLeaf origin is refused', async () => {
  routes['/auth/claim/initiate'] = () => json(200, { device_code: 'd', user_code: 'U', claim_url: 'https://evil.example/claim', expires_in: 600 });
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
