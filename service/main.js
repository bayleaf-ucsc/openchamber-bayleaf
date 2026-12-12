// BayLeaf usage for OpenChamber's usage display, and the live BayLeaf panel
// (bayleaf-ucsc/bayleaf#192).
//
// An OpenChamber extension service with provides: ["quota"]. OpenChamber starts it on
// demand and posts usage.read to /quota with the credential OpenCode stores for the
// "bayleaf-remote" integration (the extension's own sign-in) and nothing else. This asks
// BayLeaf's GET /usage with that key and answers the windows OpenChamber draws on its
// Usage page, header and Work Status.
//
// The panel asks GET /panel. It reuses the key the last usage read handed over, held in
// this process's memory only: never written, dropped when BayLeaf refuses it or the
// usage read arrives without it, and gone when OpenChamber stops the idle service. So
// the panel sees the account only after OpenChamber has read usage once. The key itself
// never reaches the panel.
//
// It writes no files, logs nothing, and talks only to https://api.bayleaf.dev, plus
// BayLeaf's public status page (STATUS_URL), keyless. Plain Node, no dependencies.

import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';

const API = 'https://api.bayleaf.dev';
// UptimeRobot's public JSON behind https://status.bayleaf.dev. Undocumented, so read
// defensively: anything unexpected becomes "unknown", never an error.
const STATUS_URL = 'https://stats.uptimerobot.com/api/getMonitorList/tJ1Qkm7L0R';
const PANEL_CACHE_MS = 60_000;
const PROVIDER_ID = 'bayleaf-remote';
const REQUEST_TIMEOUT_MS = 15_000; // OpenChamber waits 20 s for the whole call
const MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 5_000;
const PERIOD_SECONDS = { daily: 86_400, weekly: 7 * 86_400, monthly: 30 * 86_400 };
// Window names come only from this list, never from the response.
const NAMES = { openrouter: 'Standard', sealed: 'Sealed', vertex: 'Vertex', bedrock: 'Bedrock' };

const money = (n) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const when = (text) => {
  const at = typeof text === 'string' ? Date.parse(text) : NaN;
  return Number.isFinite(at) && at >= 0 ? at : null;
};

// BayLeaf's dollar allowance (bayleaf#194): a 5-hour session opened by the first request
// and a week ending Monday 00:00 Pacific, one pool for Standard and Sealed. When /usage
// carries `meters`, they are the limits BayLeaf enforces, and `budgets` holds only
// provider circuit breakers, which are not the user's allowance.
const METERS = [
  ['session', 'This session', 5 * 3600],
  ['weekly', 'This week', 7 * 86_400],
];

// The shape of a /usage answer: 'meters' (dollar allowance on), 'budgets' (the older
// per-provider daily budgets) or 'unknown' (allowance on, but BayLeaf could not read it).
// Meters that are present but unreadable (null, malformed, no valid meter) are unknown.
export function shapeOf(body) {
  if (body && typeof body === 'object' && Object.hasOwn(body, 'meters') && body.meters !== undefined) {
    const { meters } = body;
    const readable = meters && typeof meters === 'object' && !Array.isArray(meters) && Object.keys(meterWindows(meters)).length > 0;
    return readable ? 'meters' : 'unknown';
  }
  return 'budgets';
}

const PENDING = ', starts with your next request';

// Operator-granted resets the user can redeem on the API dashboard: counts and the
// next expiry only, never reasons. Null when absent or unreadable.
export function toResets(resets) {
  if (!resets || typeof resets !== 'object' || !Number.isInteger(resets.available) || resets.available < 0) return null;
  return { available: resets.available, nextExpiry: when(resets.next_expiry) };
}

function meterWindows(meters) {
  const windows = {};
  for (const [field, name, seconds] of METERS) {
    const meter = meters[field];
    if (meter?.unit !== 'usd' || !finite(meter.used) || !finite(meter.limit) || meter.limit === 0) continue;
    // A session not yet opened has no reset time: the next request starts it.
    const pending = field === 'session' && meter.started_at === null;
    windows[name] = {
      // BayLeaf's own verdict wins: an exhausted meter shows as full.
      usedPercent: meter.status === 'exhausted' ? 100 : Math.min(100, (meter.used / meter.limit) * 100),
      windowSeconds: seconds,
      resetAt: pending ? null : when(meter.resets_at),
      valueLabel: `${money(meter.used)} / ${money(meter.limit)}${pending ? PENDING : ''}`,
    };
  }
  return windows;
}

// BayLeaf's /usage answer, as OpenChamber's quota windows. Names show as written.
export function toWindows(body) {
  const shape = shapeOf(body);
  if (shape === 'meters') return meterWindows(body.meters);
  if (shape === 'unknown') return {};
  const windows = {};
  for (const budget of Array.isArray(body?.budgets) ? body.budgets : []) {
    // enforced: false marks a budget the meters replaced: it limits nothing.
    if (budget?.enforced === false) continue;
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

const failure = (error, configured = true) => ({ ok: false, configured, error, usage: null });
export const REFUSED = 'BayLeaf refused the saved key. Sign in again in Settings > Providers.';

// The BayLeaf key in a usage.read's credentials, or undefined.
export function keyOf(credentials) {
  const credential = credentials?.[PROVIDER_ID];
  const key = credential?.type === 'oauth' ? credential.access : credential?.type === 'api' ? credential.key : undefined;
  return typeof key === 'string' && key ? key : undefined;
}

// One usage.read: the `data` of OpenChamber's { ok: true, data } envelope.
export async function readUsage(credentials, fetchImpl = fetch) {
  const key = keyOf(credentials);
  if (!key) return failure('Not signed in to BayLeaf', false);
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
    return failure(REFUSED);
  }
  if (!response.ok) {
    await response.body?.cancel();
    return failure(`BayLeaf answered HTTP ${response.status}. Try again shortly.`);
  }
  const body = await response.json().catch(() => undefined);
  const windows = toWindows(body);
  if (shapeOf(body) === 'unknown') return failure('BayLeaf could not read your allowance right now. Unknown does not mean used up.');
  if (Object.keys(windows).length === 0) return failure('BayLeaf reported no allowances it could read.');
  return { ok: true, configured: true, usage: { windows } };
}

// One GET with a deadline and no redirects; resolves to parsed JSON or throws { status }.
async function getJSON(url, key, fetchImpl) {
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('http'), { status: response.status });
  }
  return response.json();
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const bounded = (text, max = 120) => (typeof text === 'string' ? text.slice(0, max) : '');

// BayLeaf's status page counts, and the names of monitors that are not up.
export function toStatus(body) {
  const counts = body?.statistics?.counts;
  if (!Number.isInteger(counts?.up) || !Number.isInteger(counts?.total) || counts.total <= 0) return { state: 'unknown' };
  const monitors = Array.isArray(body?.psp?.monitors) ? body.psp.monitors : [];
  const down = monitors.filter((m) => m?.statusClass && m.statusClass !== 'success').map((m) => bounded(m.name)).filter(Boolean).slice(0, 10);
  return { state: counts.up === counts.total ? 'up' : 'degraded', up: counts.up, total: counts.total, down };
}

// What the panel shows. `key` is the one the last usage read handed over, or undefined.
// Every part fails on its own: a missing part says why, the rest still shows.
export async function readPanel(key, fetchImpl = fetch) {
  const [whoami, usage, campus, status] = await Promise.allSettled([
    key ? getJSON(`${API}/whoami`, key, fetchImpl) : Promise.reject({ status: 0 }),
    key ? getJSON(`${API}/usage`, key, fetchImpl) : Promise.reject({ status: 0 }),
    getJSON(`${API}/campus-pass`, undefined, fetchImpl),
    getJSON(STATUS_URL, undefined, fetchImpl),
  ]);
  const refused = [whoami, usage].some((r) => r.status === 'rejected' && (r.reason?.status === 401 || r.reason?.status === 403));
  let account;
  if (!key) account = { state: 'waiting' };
  else if (refused) account = { state: 'refused' };
  else if (whoami.status === 'fulfilled' && EMAIL.test(whoami.value?.email ?? '')) account = { state: 'ok', email: whoami.value.email };
  else account = { state: 'unreachable' };
  const shape = usage.status === 'fulfilled' ? shapeOf(usage.value) : undefined;
  const allowances = usage.status === 'fulfilled'
    ? Object.entries(toWindows(usage.value)).map(([name, w]) => {
      // The panel says "starts with your next request" on its own line.
      const pending = shape === 'meters' && name === 'This session' && usage.value.meters.session?.started_at === null;
      return {
        name,
        usedPercent: w.usedPercent,
        label: pending ? w.valueLabel.slice(0, -PENDING.length) : w.valueLabel,
        resetAt: w.resetAt,
        ...(pending ? { pending: true } : {}),
      };
    })
    : null;
  const onCampus = campus.status === 'fulfilled' ? campus.value?.campus_network : undefined;
  return {
    account,
    allowances,
    // 'meters' (session and week), 'budgets' (older per-provider), 'unknown', or null
    // when /usage was not read.
    allowanceShape: shape ?? null,
    resets: usage.status === 'fulfilled' ? toResets(usage.value?.resets) : null,
    network: onCampus === true ? 'campus' : onCampus === false ? 'off-campus' : 'unknown',
    status: status.status === 'fulfilled' ? toStatus(status.value) : { state: 'unknown' },
    checkedAt: Date.now(),
  };
}

const authorized = (token, header) => {
  if (!token || typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

export function serve(token, port, fetchImpl = fetch) {
  // The key from the last usage read, in memory only (see the top of this file).
  let held;
  let panel; // { key, at, promise }: one answer a minute, shared by concurrent asks
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  return http
    .createServer((req, res) => {
      if (!authorized(token, req.headers.authorization)) return send(res, 401, {});
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      if (path === '/health') return send(res, 200, {});
      if (path === '/panel' && req.method === 'GET') {
        const fresh = url.searchParams.get('fresh') === '1';
        if (fresh || !panel || panel.key !== held || Date.now() - panel.at > PANEL_CACHE_MS) {
          panel = { key: held, at: Date.now(), promise: readPanel(held, fetchImpl) };
        }
        const asked = panel;
        return asked.promise.then(
          (answer) => {
            if (answer.account.state === 'refused' && held === asked.key) held = undefined;
            // Keep no second copy of a key that is no longer held.
            if (panel === asked && asked.key !== held) panel = { ...asked, key: undefined, at: 0 };
            send(res, 200, answer);
          },
          () => send(res, 200, { error: 'The BayLeaf panel service failed. Try again.' }),
        );
      }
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
        try {
          const key = keyOf(credentials);
          const data = await readUsage(credentials, fetchImpl);
          held = data.error === REFUSED ? undefined : key;
          if (panel && panel.key !== held) panel = undefined; // no stale copy of a dropped key
          send(res, 200, { ok: true, data });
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
