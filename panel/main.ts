// The BayLeaf panel: your account, network, allowances and BayLeaf's status, live from
// the extension's service (GET /panel), then a Run doctor button and the places to go for
// help. It holds no key: the service answers with the email and the figures, never the key.
// It asks when it opens and when you click Refresh, never on a timer.

import { connectHost, HostRequestError } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountList,
  mountProgress,
  mountSeparator,
  mountSpinner,
  type Tone,
} from '@openchamber/sdk/ui';

const PROMPT = 'Run the bayleaf_doctor tool and tell me what, if anything, I need to fix.';
const STATUS_PAGE = 'https://status.bayleaf.dev/';

const LINKS = [
  { id: 'https://api.bayleaf.dev/', title: 'API dashboard', subtitle: 'Your key, allowances and app tokens' },
  { id: STATUS_PAGE, title: 'Service status', subtitle: 'Each BayLeaf check, and its history' },
  { id: 'https://github.com/bayleaf-ucsc/bayleaf/blob/main/OPENCHAMBER.md', title: 'Getting started', subtitle: 'Setting up and using BayLeaf in OpenChamber' },
  { id: 'https://github.com/bayleaf-ucsc/bayleaf/blob/main/SUPPORT.md', title: 'Get help', subtitle: 'Where to ask, and what to include' },
];

// The service's answer (service/main.js, readPanel).
type Panel = {
  account: { state: 'ok'; email: string } | { state: 'waiting' | 'refused' | 'unreachable' };
  allowances: { name: string; usedPercent: number; label?: string; resetAt: number | null; pending?: boolean }[] | null;
  // Absent from a service older than the dollar allowance (bayleaf#194).
  allowanceShape?: 'meters' | 'budgets' | 'unknown' | null;
  resets?: { available: number; nextExpiry: number | null } | null;
  network: 'campus' | 'off-campus' | 'unknown';
  status: { state: 'up' | 'degraded'; up: number; total: number; down: string[] } | { state: 'unknown' };
  checkedAt: number;
};

const host = connectHost();

const toast = (kind: 'info' | 'success' | 'error', message: string) => void host.toast({ kind, message }).catch(() => {});
const openUrl = (url: string) => void host.openUrl(url).catch(() => toast('error', `Could not open ${url}`));

async function runDoctor(button: { update(props: { loading?: boolean; disabled?: boolean }): void }) {
  button.update({ loading: true, disabled: true });
  try {
    const { sent } = await host.prompt({ text: PROMPT, send: true });
    if (sent === 'no-model') toast('error', 'Pick a model in the composer first, then run the doctor.');
    else if (sent !== 'sent') toast('error', 'The request was not sent. Type "run the BayLeaf doctor" in the chat instead.');
  } catch (error) {
    const code = error instanceof HostRequestError ? error.code : undefined;
    if (code === 'NO_SESSION') toast('info', 'Open or start a chat first, then run the doctor.');
    else if (code === 'SESSION_BUSY') toast('info', 'The agent is busy. Run the doctor when it finishes.');
    else toast('error', 'Could not ask the agent. Type "run the BayLeaf doctor" in the chat instead.');
  } finally {
    button.update({ loading: false, disabled: false });
  }
}

const el = (tag: string, className?: string, text?: string) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const day = (at: number) => {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? time(at)
    : date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

// A labelled line: name on the left, a badge or text on the right.
function line(root: HTMLElement, name: string, badge?: { label: string; tone: Tone }, text?: string) {
  const row = el('div', 'line');
  row.append(el('span', 'name', name));
  const right = el('span', 'value', text);
  if (badge) mountBadge(right, badge);
  row.append(right);
  root.append(row);
}

const ACCOUNT: Record<string, { title: string; body: string; tone: 'info' | 'warning' }> = {
  waiting: {
    tone: 'info',
    title: 'Account appears after a usage reading',
    body: 'OpenChamber hands this panel your BayLeaf sign-in when it reads usage. Open Settings → Usage, or show BayLeaf in the Work Status panel, then Refresh. Not signed in yet? Use Settings → Providers.',
  },
  refused: {
    tone: 'warning',
    title: 'BayLeaf refused the saved key',
    body: 'Sign in again in Settings → Providers → BayLeaf.',
  },
  unreachable: {
    tone: 'warning',
    title: 'Could not reach BayLeaf',
    body: 'Check your connection, and the service status below.',
  },
};

function draw(root: HTMLElement, panel: Panel) {
  root.replaceChildren();

  if (panel.account.state === 'ok') line(root, 'Signed in', undefined, panel.account.email);
  else {
    const box = el('div');
    root.append(box);
    mountBanner(box, ACCOUNT[panel.account.state]!);
  }

  const network = {
    campus: { label: 'UCSC campus', tone: 'success' as Tone },
    'off-campus': { label: 'Off campus', tone: 'neutral' as Tone },
    unknown: { label: 'Unknown', tone: 'neutral' as Tone },
  }[panel.network];
  line(root, 'Network', network);

  if (panel.allowanceShape === 'unknown') {
    mountSeparator(root, { label: 'Allowance' });
    line(root, 'Used so far', { label: 'Unknown right now', tone: 'neutral' });
    root.append(el('div', 'muted small', 'BayLeaf could not read it. Unknown does not mean used up.'));
  } else if (panel.allowances?.length) {
    mountSeparator(root, { label: 'Allowance' });
    for (const allowance of panel.allowances) {
      const box = el('div', 'allowance');
      const head = el('div', 'line');
      head.append(el('span', 'name', allowance.name), el('span', 'value', allowance.label ?? `${Math.round(allowance.usedPercent)}%`));
      box.append(head);
      const bar = el('div');
      const tone: Tone = allowance.usedPercent >= 90 ? 'error' : allowance.usedPercent >= 70 ? 'warning' : 'primary';
      mountProgress(bar, { value: allowance.usedPercent, tone, label: `${allowance.name} allowance used` });
      box.append(bar);
      const usedUp = allowance.usedPercent >= 100;
      if (allowance.resetAt) box.append(el('div', 'muted small', `${usedUp ? 'Used up until' : 'Resets'} ${day(allowance.resetAt)}`));
      else if (allowance.pending) box.append(el('div', 'muted small', 'Starts with your next request'));
      else if (usedUp) box.append(el('div', 'muted small', 'Used up'));
      root.append(box);
    }
    if (panel.allowanceShape === 'meters') {
      root.append(el('div', 'muted small', 'One allowance for Standard and Sealed. Dollars here are allowance units, not a bill.'));
    }
  }
  // Resets are counted apart from the meters, so they show even when usage is unknown.
  const resets = panel.resets;
  if (resets && resets.available > 0 && (panel.allowanceShape === 'unknown' || panel.allowances?.length)) {
    const count = resets.available === 1 ? '1 reset' : `${resets.available} resets`;
    const expiry = resets.nextExpiry ? `, next expires ${day(resets.nextExpiry)}` : '';
    root.append(el('div', 'muted small', `${count} available on your API dashboard${expiry}`));
  }

  mountSeparator(root, { label: 'BayLeaf status' });
  const status = panel.status;
  if (status.state === 'up') line(root, 'Services', { label: `All ${status.total} checks passing`, tone: 'success' });
  else if (status.state === 'degraded') {
    line(root, 'Services', { label: `${status.total - status.up} of ${status.total} failing`, tone: 'warning' });
    for (const name of status.down) root.append(el('div', 'muted small', name));
  } else line(root, 'Services', { label: 'Unknown', tone: 'neutral' });

  const foot = el('div', 'line foot');
  foot.append(el('span', 'muted small', `Checked ${time(panel.checkedAt)}`));
  const refresh = el('span');
  foot.append(refresh);
  root.append(foot);
  return refresh;
}

async function load(root: HTMLElement, fresh: boolean) {
  root.replaceChildren();
  mountSpinner(root, { size: 'sm', label: 'Checking BayLeaf…' });
  let panel: Panel | undefined;
  try {
    const { status, body } = await host.serviceRequest({ method: 'GET', path: fresh ? '/panel?fresh=1' : '/panel' });
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    if (status === 200 && parsed?.account) panel = parsed as Panel;
  } catch {
    // Shown below.
  }
  let refreshRoot: HTMLElement;
  if (panel) refreshRoot = draw(root, panel);
  else {
    root.replaceChildren();
    mountBanner(root, { tone: 'warning', title: 'Could not check BayLeaf', body: 'The extension’s service did not answer. Try again, or run the doctor.' });
    refreshRoot = el('div');
    root.append(refreshRoot);
  }
  mountButton(refreshRoot, { label: 'Refresh', variant: 'ghost', size: 'xs', onClick: () => void load(root, true) });
}

let mounted = false;
host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  void load(document.querySelector<HTMLElement>('#live')!, false);
  const button = mountButton(document.querySelector<HTMLElement>('#doctor')!, {
    label: 'Run doctor',
    variant: 'outline',
    onClick: () => void runDoctor(button),
  });
  const links = document.querySelector<HTMLElement>('#links')!;
  mountSeparator(links, { label: 'Links' });
  mountList(links, {
    items: LINKS,
    ariaLabel: 'BayLeaf links',
    onSelect: openUrl,
  });
});
