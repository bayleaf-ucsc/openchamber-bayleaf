// Tests for service/main.js, the usage (quota) service: the mapping, the failures, and the
// real process answering OpenChamber's wire, checked with the SDK's own schemas.

import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { quotaProviderSchemasV1 } from '@openchamber/sdk/schemas';
import { readPanel, readUsage, serve, shapeOf, toResets, toStatus, toWindows } from '../service/main.js';

const KEY = 'sk-bayleaf-test';
const usageBody = {
  observed_at: '2026-12-04T04:03:14.155Z',
  budgets: [
    { provider: 'openrouter', unit: 'usd', status: 'available', period: 'daily', used: 0.003796413, limit: 5, remaining: 4.996, resets_at: '2026-12-05T00:00:00.000Z' },
    { provider: 'sealed', unit: 'requests', status: 'available', period: 'daily', used: 3, limit: 500, remaining: 497, resets_at: '2026-12-05T00:00:00.000Z' },
    { provider: 'vertex', unit: 'requests', status: 'available', period: 'daily', used: null, limit: 100, remaining: null, resets_at: null },
  ],
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const valid = (data) => quotaProviderSchemasV1.data['usage.read'].safeParse(data).success;

test('maps BayLeaf budgets to usage windows, skipping unknown readings', () => {
  const windows = toWindows(usageBody);
  expect(Object.keys(windows)).toEqual(['Standard', 'Sealed']);
  expect(Object.keys(toWindows({ budgets: [{ provider: '__proto__', status: 'available', used: 1, limit: 2 }, { provider: 'x'.repeat(500), status: 'available', used: 1, limit: 2 }] }))).toEqual([]);
  expect(windows['Standard'].valueLabel).toBe('$0.0038 / $5.00');
  expect(windows['Standard'].resetAt).toBe(Date.parse('2026-12-05T00:00:00.000Z'));
  expect(windows['Standard'].windowSeconds).toBe(86_400);
  expect(windows['Sealed']).toMatchObject({ usedPercent: 0.6, valueLabel: '3 / 500 requests' });
});

// The dollar allowance (bayleaf#194): meters replace the budgets, which keep only
// provider circuit breakers and an unenforced Sealed request count.
const metersBody = {
  observed_at: '2026-12-11T18:00:00.000Z',
  budgets: [
    { provider: 'openrouter', unit: 'usd', status: 'available', period: 'weekly', used: 1, limit: 50, remaining: 49, resets_at: '2026-12-14T08:00:00.000Z' },
    { provider: 'sealed', unit: 'requests', status: 'available', period: 'daily', used: 3, limit: 500, remaining: 497, resets_at: '2026-12-12T00:00:00.000Z', enforced: false },
  ],
  meters: {
    session: { unit: 'usd', used: 0.75, limit: 7.5, status: 'ok', started_at: '2026-12-11T16:00:00.000Z', resets_at: '2026-12-11T21:00:00.000Z' },
    weekly: { unit: 'usd', used: 25, limit: 25, status: 'exhausted', resets_at: '2026-12-14T08:00:00.000Z' },
  },
  resets: { available: 2, next_expiry: '2026-12-20T08:00:00.000Z' },
};

test('prefers the dollar meters, never showing circuit breakers or unenforced budgets', () => {
  const windows = toWindows(metersBody);
  expect(Object.keys(windows)).toEqual(['This session', 'This week']);
  expect(windows['This session']).toEqual({ usedPercent: 10, windowSeconds: 18_000, resetAt: Date.parse('2026-12-11T21:00:00.000Z'), valueLabel: '$0.75 / $7.50' });
  expect(windows['This week']).toMatchObject({ usedPercent: 100, windowSeconds: 604_800, valueLabel: '$25.00 / $25.00' });
  // Before the first request the session has no reset time.
  const fresh = toWindows({ ...metersBody, meters: { ...metersBody.meters, session: { unit: 'usd', used: 0, limit: 7.5, status: 'ok', started_at: null, resets_at: null } } });
  expect(fresh['This session']).toMatchObject({ usedPercent: 0, resetAt: null, valueLabel: '$0.00 / $7.50, starts with your next request' });
  // Older budgets marked unenforced are skipped even without meters.
  expect(Object.keys(toWindows({ budgets: metersBody.budgets }))).toEqual(['Standard']);
  expect(shapeOf(usageBody)).toBe('budgets');
  expect(shapeOf(metersBody)).toBe('meters');
  expect(shapeOf({ ...metersBody, meters: null })).toBe('unknown');
  expect(toWindows({ ...metersBody, meters: null })).toEqual({});
  // Malformed meters are unknown too, never the circuit breakers.
  for (const meters of [[], {}, { session: { unit: 'usd', used: 'x', limit: 7.5 } }]) {
    expect(shapeOf({ ...metersBody, meters })).toBe('unknown');
    expect(toWindows({ ...metersBody, meters })).toEqual({});
  }
  // Settled costs can pass the limit; BayLeaf's exhausted verdict shows as full.
  const over = toWindows({ meters: { weekly: { unit: 'usd', used: 30, limit: 25, status: 'exhausted', resets_at: 'bad' } } });
  expect(over['This week']).toMatchObject({ usedPercent: 100, resetAt: null });
  const marked = toWindows({ meters: { session: { unit: 'usd', used: 7, limit: 7.5, status: 'exhausted', started_at: '2026-12-11T16:00:00.000Z', resets_at: null } } });
  expect(marked['This session'].usedPercent).toBe(100);
});

test('meters that BayLeaf could not read are unknown, not used up and not the circuit breaker', async () => {
  const credentials = { 'bayleaf-remote': { type: 'api', key: KEY } };
  const unknown = await readUsage(credentials, async () => json(200, { ...metersBody, meters: null }));
  expect(unknown.ok).toBe(false);
  expect(unknown.error).toContain('Unknown does not mean used up');
  expect(valid(unknown)).toBe(true);
  const known = await readUsage(credentials, async () => json(200, metersBody));
  expect(known.ok).toBe(true);
  expect(Object.keys(known.usage.windows)).toEqual(['This session', 'This week']);
  expect(valid(known)).toBe(true);
});

test('reads /usage with the stored key and answers what OpenChamber accepts', async () => {
  let seen;
  const data = await readUsage({ 'bayleaf-remote': { type: 'oauth', access: KEY, refresh: '', expires: 0 } }, async (url, init) => {
    seen = { url, init };
    return json(200, usageBody);
  });
  expect(seen.url).toBe('https://api.bayleaf.dev/usage');
  expect(seen.init.headers.Authorization).toBe(`Bearer ${KEY}`);
  expect(seen.init.redirect).toBe('error');
  expect(data.ok).toBe(true);
  expect(valid(data)).toBe(true);
});

test('failures are readable and never carry the key', async () => {
  const cases = [
    [undefined, () => json(200, usageBody), 'Not signed in'],
    [{ type: 'oauth', access: KEY }, () => json(401, {}), 'refused the saved key'],
    [{ type: 'oauth', access: KEY }, () => json(503, {}), 'HTTP 503'],
    [{ type: 'oauth', access: KEY }, () => { throw new TypeError('fetch failed'); }, 'Could not reach'],
    [{ type: 'oauth', access: KEY }, () => new Response(`oops ${KEY}`), 'no allowances'],
  ];
  for (const [credential, respond, message] of cases) {
    const data = await readUsage(credential ? { 'bayleaf-remote': credential } : {}, async () => respond());
    expect(data.ok).toBe(false);
    expect(data.error).toContain(message);
    expect(JSON.stringify(data)).not.toContain(KEY);
    expect(valid(data)).toBe(true);
  }
});

test('the service process checks its token and speaks the quota wire', async () => {
  const port = 45000 + Math.floor(Math.random() * 1000);
  // Node, as OpenChamber runs it (not Bun, which runs this test).
  const child = spawn('node', ['service/main.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: 't' },
    stdio: 'ignore',
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let health;
    for (let i = 0; i < 50 && !health; i++) {
      health = await fetch(`${base}/health`, { headers: { Authorization: 'Bearer t' } }).catch(() => undefined);
      if (!health) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(health.status).toBe(200);
    expect((await fetch(`${base}/health`)).status).toBe(401);
    const post = (body) => fetch(`${base}/quota`, { method: 'POST', headers: { Authorization: 'Bearer t' }, body });
    expect((await post('not json')).status).toBe(400);
    const answer = await post(JSON.stringify({ v: 1, requestId: 'r', method: 'usage.read', provider: 'ext-bayleaf', input: { credentials: {} } }));
    const envelope = quotaProviderSchemasV1.envelope.safeParse(await answer.json());
    expect(envelope.success).toBe(true);
    expect(envelope.data.ok).toBe(true);
    expect(envelope.data.data.configured).toBe(false);
    expect(quotaProviderSchemasV1.data['usage.read'].safeParse(envelope.data.data).success).toBe(true);
    for (const bad of [{ v: 1, method: 'usage.read' }, { v: 1, method: 'usage.read', requestId: 'r', input: { credentials: [] } }, { v: 2 }]) {
      expect((await post(JSON.stringify(bad))).status).toBe(400);
    }
  } finally {
    child.kill();
  }
});

const statusBody = {
  statistics: { counts: { up: 9, total: 10 } },
  psp: { monitors: [{ name: 'BayLeaf API: Health', statusClass: 'success' }, { name: 'BayLeaf Chat: Health', statusClass: 'danger' }] },
};
const campusBody = { campus_network: false };

// A fake fetch for the panel: answers by URL, records what each request carried.
const fakeBayLeaf = (overrides = {}) => {
  const seen = [];
  const impl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization, redirect: init.redirect });
    if (overrides[url]) return overrides[url]();
    if (url.endsWith('/whoami')) return json(200, { credential: 'key', email: 'slug@ucsc.edu' });
    if (url.endsWith('/usage')) return json(200, usageBody);
    if (url.endsWith('/campus-pass')) return json(200, campusBody);
    if (url.includes('uptimerobot')) return json(200, statusBody);
    return json(404, {});
  };
  return { impl, seen };
};

test('reads BayLeaf status defensively', () => {
  expect(toStatus(statusBody)).toEqual({ state: 'degraded', up: 9, total: 10, down: ['BayLeaf Chat: Health'] });
  expect(toStatus({ statistics: { counts: { up: 3, total: 3 } } })).toEqual({ state: 'up', up: 3, total: 3, down: [] });
  for (const odd of [undefined, '<html>', { statistics: { counts: { up: '9', total: 10 } } }, { statistics: { counts: { up: 0, total: 0 } } }]) {
    expect(toStatus(odd)).toEqual({ state: 'unknown' });
  }
});

test('the panel shows account, allowances, network and status, and never the key', async () => {
  const { impl, seen } = fakeBayLeaf();
  const panel = await readPanel(KEY, impl);
  expect(panel.account).toEqual({ state: 'ok', email: 'slug@ucsc.edu' });
  expect(panel.allowances.map((a) => a.name)).toEqual(['Standard', 'Sealed']);
  expect(panel.network).toBe('off-campus');
  expect(panel.status.state).toBe('degraded');
  expect(JSON.stringify(panel)).not.toContain(KEY);
  // The key goes only to BayLeaf's keyed endpoints, never to the keyless ones.
  for (const { url, auth, redirect } of seen) {
    expect(redirect).toBe('error');
    expect(auth).toBe(url.endsWith('/whoami') || url.endsWith('/usage') ? `Bearer ${KEY}` : undefined);
  }
});

test('the panel shows session and week meters, a session not yet started, and resets', async () => {
  const pendingSession = { unit: 'usd', used: 0, limit: 7.5, status: 'ok', started_at: null, resets_at: null };
  const { impl } = fakeBayLeaf({ 'https://api.bayleaf.dev/usage': () => json(200, { ...metersBody, meters: { ...metersBody.meters, session: pendingSession } }) });
  const panel = await readPanel(KEY, impl);
  expect(panel.allowanceShape).toBe('meters');
  expect(panel.allowances.map((a) => a.name)).toEqual(['This session', 'This week']);
  // The pending note shows once, on its own line, not in the label too.
  expect(panel.allowances[0]).toMatchObject({ pending: true, resetAt: null, label: '$0.00 / $7.50' });
  expect(panel.allowances[1].pending).toBeUndefined();
  expect(panel.resets).toEqual({ available: 2, nextExpiry: Date.parse('2026-12-20T08:00:00.000Z') });

  const old = await readPanel(KEY, fakeBayLeaf().impl);
  expect(old.allowanceShape).toBe('budgets');
  expect(old.resets).toBeNull();
  const unknown = await readPanel(KEY, fakeBayLeaf({ 'https://api.bayleaf.dev/usage': () => json(200, { ...metersBody, meters: null }) }).impl);
  expect(unknown).toMatchObject({ allowanceShape: 'unknown', allowances: [], resets: { available: 2 } });
  // An open session with a missing reset time is not "pending".
  const open = { unit: 'usd', used: 1, limit: 7.5, status: 'ok', started_at: '2026-12-11T16:00:00.000Z', resets_at: null };
  const noReset = await readPanel(KEY, fakeBayLeaf({ 'https://api.bayleaf.dev/usage': () => json(200, { ...metersBody, meters: { ...metersBody.meters, session: open } }) }).impl);
  expect(noReset.allowances[0].pending).toBeUndefined();
  expect(toResets({ available: '2' })).toBeNull();
  expect(toResets({ available: 0, next_expiry: null })).toEqual({ available: 0, nextExpiry: null });
});

test('the panel without a key, with a refused key, and offline', async () => {
  const { impl, seen } = fakeBayLeaf();
  const waiting = await readPanel(undefined, impl);
  expect(waiting.account.state).toBe('waiting');
  expect(waiting.allowances).toBeNull();
  expect(waiting.network).toBe('off-campus');
  expect(seen.some(({ auth }) => auth)).toBe(false);

  const refused = await readPanel(KEY, fakeBayLeaf({ 'https://api.bayleaf.dev/whoami': () => json(401, {}) }).impl);
  expect(refused.account.state).toBe('refused');

  const offline = await readPanel(KEY, async () => { throw new TypeError('fetch failed'); });
  expect(offline).toMatchObject({ account: { state: 'unreachable' }, allowances: null, network: 'unknown', status: { state: 'unknown' } });
});

test('the service holds the key from a usage read, in memory, for the panel', async () => {
  const { impl, seen } = fakeBayLeaf();
  const server = serve('t', 0, impl);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: 'Bearer t' };
  const panel = async (fresh) => (await fetch(`${base}/panel${fresh ? '?fresh=1' : ''}`, { headers: auth })).json();
  const quota = (credentials) => fetch(`${base}/quota`, { method: 'POST', headers: auth, body: JSON.stringify({ v: 1, requestId: 'r', method: 'usage.read', provider: 'ext-bayleaf', input: { credentials } }) });
  try {
    expect((await fetch(`${base}/panel`)).status).toBe(401);
    expect((await panel()).account.state).toBe('waiting');
    await quota({ 'bayleaf-remote': { type: 'api', key: KEY } });
    const signedIn = await panel();
    expect(signedIn.account).toEqual({ state: 'ok', email: 'slug@ucsc.edu' });
    expect(JSON.stringify(signedIn)).not.toContain(KEY);
    // Cached for a minute: a second ask makes no new requests, unless asked fresh.
    const count = seen.length;
    await panel();
    expect(seen.length).toBe(count);
    await panel(true);
    expect(seen.length).toBeGreaterThan(count);
    // A usage read without the credential (signed out) drops the held key.
    await quota({});
    expect((await panel()).account.state).toBe('waiting');
  } finally {
    server.close();
  }
});
