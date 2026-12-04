// BayLeaf usage for OpenChamber's usage display (bayleaf-ucsc/bayleaf#192).
//
// An OpenChamber extension service with provides: ["quota"]. OpenChamber starts it on
// demand and posts usage.read to /quota with the credential OpenCode stores for the
// "bayleaf-remote" integration (the extension's own sign-in) and nothing else. This asks
// BayLeaf's GET /usage with that key and answers the windows OpenChamber draws on its
// Usage page, header and Work Status.
//
// It also answers OpenChamber's Work Status section (GET /status): a sign-in prompt
// until a usage read carries a BayLeaf key. PROTOTYPE (branch shorter-path): that state
// is one byte in the extension's data folder, and it is stale until the next usage read.
//
// It keeps no key between calls, logs nothing, and talks only to
// https://api.bayleaf.dev. The key never reaches a page: OpenChamber hands it to this
// process over loopback, with the service token. Plain Node, no dependencies.

import { timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const API = 'https://api.bayleaf.dev';
const PROVIDER_ID = 'bayleaf-remote';
const REQUEST_TIMEOUT_MS = 15_000; // OpenChamber waits 20 s for the whole call
const MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 5_000;
const PERIOD_SECONDS = { daily: 86_400, weekly: 7 * 86_400, monthly: 30 * 86_400 };
// Window names come only from this list, never from the response.
const NAMES = { openrouter: 'Standard', sealed: 'Sealed', vertex: 'Vertex', bedrock: 'Bedrock' };

const money = (n) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// BayLeaf's /usage answer, as OpenChamber's quota windows. Names show as written.
export function toWindows(body) {
  const windows = {};
  for (const budget of Array.isArray(body?.budgets) ? body.budgets : []) {
    if (budget?.status !== 'available' || !finite(budget.used) || !finite(budget.limit) || budget.limit === 0) continue;
    const name = Object.hasOwn(NAMES, budget.provider) ? NAMES[budget.provider] : undefined;
    if (!name || windows[name]) continue;
    const period = Object.hasOwn(PERIOD_SECONDS, budget.period) ? budget.period : undefined;
    const resetAt = Date.parse(budget.resets_at);
    windows[name] = {
      usedPercent: Math.min(100, (budget.used / budget.limit) * 100),
      windowSeconds: period ? PERIOD_SECONDS[period] : null,
      resetAt: Number.isFinite(resetAt) && resetAt >= 0 ? resetAt : null,
      valueLabel: budget.unit === 'usd' ? `${money(budget.used)} / ${money(budget.limit)}` : `${budget.used} / ${budget.limit} requests`,
    };
  }
  return windows;
}

// Whether the last usage.read carried a BayLeaf credential. The Work Status section shows
// a sign-in prompt until one arrives. Kept as one byte in the extension's own data folder
// (never the key), so a restarted service does not prompt a signed-in user.
const stateFile = () => (process.env.OPENCHAMBER_SERVICE_DATA_DIR ? join(process.env.OPENCHAMBER_SERVICE_DATA_DIR, 'signed-in') : undefined);
let signedIn;
const readSignedIn = () => {
  if (signedIn !== undefined) return signedIn;
  try { signedIn = readFileSync(stateFile(), 'utf8') === '1'; } catch { signedIn = false; }
  return signedIn;
};
const noteSignedIn = (value) => {
  if (readSignedIn() === value) return;
  signedIn = value;
  try { writeFileSync(stateFile(), value ? '1' : '0'); } catch {}
};
export const hasKey = (credentials) => {
  const credential = credentials?.[PROVIDER_ID];
  const key = credential?.type === 'oauth' ? credential.access : credential?.type === 'api' ? credential.key : undefined;
  return typeof key === 'string' && key.length > 0;
};

// The Work Status section (contributes.statusSection.source), drawn by OpenChamber.
export function statusView(isSignedIn) {
  if (isSignedIn) {
    return { rows: [{ kind: 'line', id: 'account', label: 'Account', dot: 'success', value: 'Signed in' }] };
  }
  return {
    rows: [
      { kind: 'line', id: 'account', label: 'Account', dot: 'warning', value: 'Not signed in', valueTone: 'warning' },
      { kind: 'note', id: 'how', tone: 'info', text: 'Sign in: model menu > Add new provider > BayLeaf > Connect. Keep Settings open until your browser approves.' },
    ],
  };
}

const failure = (error, configured = true) => ({ ok: false, configured, error, usage: null });

// One usage.read: the `data` of OpenChamber's { ok: true, data } envelope.
export async function readUsage(credentials, fetchImpl = fetch) {
  const credential = credentials?.[PROVIDER_ID];
  const key = credential?.type === 'oauth' ? credential.access : credential?.type === 'api' ? credential.key : undefined;
  if (typeof key !== 'string' || !key) return failure('Not signed in to BayLeaf', false);
  let response;
  try {
    response = await fetchImpl(`${API}/usage`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return failure('Could not reach BayLeaf. Check your connection.');
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return failure('BayLeaf refused the saved key. Sign in again in Settings > Providers.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    return failure(`BayLeaf answered HTTP ${response.status}. Try again shortly.`);
  }
  const body = await response.json().catch(() => undefined);
  const windows = toWindows(body);
  if (Object.keys(windows).length === 0) return failure('BayLeaf reported no allowances it could read.');
  return { ok: true, configured: true, usage: { windows } };
}

const authorized = (token, header) => {
  if (!token || typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

function serve(token, port) {
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  http
    .createServer((req, res) => {
      if (!authorized(token, req.headers.authorization)) return send(res, 401, {});
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/health') return send(res, 200, {});
      if (path === '/status') return send(res, 200, statusView(readSignedIn()));
      if (path !== '/quota' || req.method !== 'POST') return send(res, 404, {});
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) req.destroy();
        else chunks.push(chunk);
      });
      // The whole body must arrive quickly; OpenChamber's deadline covers the call.
      req.setTimeout(BODY_TIMEOUT_MS, () => req.destroy());
      req.on('end', async () => {
        let call;
        try {
          call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return send(res, 400, {});
        }
        const credentials = call?.input?.credentials;
        const wellFormed =
          call?.v === 1 && call.method === 'usage.read' && typeof call.requestId === 'string' &&
          credentials !== null && typeof credentials === 'object' && !Array.isArray(credentials);
        if (!wellFormed) return send(res, 400, {});
        noteSignedIn(hasKey(credentials));
        try {
          send(res, 200, { ok: true, data: await readUsage(credentials) });
        } catch {
          send(res, 200, { ok: false, error: { message: 'The BayLeaf usage service failed. Try again.' } });
        }
      });
    })
    .listen(port, '127.0.0.1');
}

// OpenChamber sets both when it starts the service; importing this file (the tests) starts nothing.
if (process.env.OPENCHAMBER_SERVICE_PORT) {
  serve(process.env.OPENCHAMBER_SERVICE_TOKEN, Number(process.env.OPENCHAMBER_SERVICE_PORT));
}
