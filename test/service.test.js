// Tests for service/main.js, the usage (quota) service: the mapping, the failures, and the
// real process answering OpenChamber's wire, checked with the SDK's own schemas.

import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { guestStatusViewSchema, quotaProviderSchemasV1 } from '@openchamber/sdk/schemas';
import { hasKey, readUsage, statusView, toWindows } from '../service/main.js';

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

test('the Work Status section parses, and prompts only when no key was seen', () => {
  for (const signedIn of [true, false]) {
    expect(guestStatusViewSchema.safeParse(statusView(signedIn)).success).toBe(true);
  }
  expect(JSON.stringify(statusView(false))).toContain('Not signed in');
  expect(JSON.stringify(statusView(true))).not.toContain('Not signed in');
  expect(hasKey({ 'bayleaf-remote': { type: 'oauth', access: 'k' } })).toBe(true);
  expect(hasKey({ 'bayleaf-remote': { type: 'oauth', access: '' } })).toBe(false);
  expect(hasKey({})).toBe(false);
});
