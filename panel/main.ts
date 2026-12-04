// The BayLeaf panel: a Run doctor button and the places to go for help.
// It reads nothing and holds no key; the doctor itself is the plugin's bayleaf_doctor tool.

import { connectHost, HostRequestError } from '@openchamber/sdk';
import { applyHostReady, mountButton, mountList, mountSeparator } from '@openchamber/sdk/ui';

const PROMPT = 'Run the bayleaf_doctor tool and tell me what, if anything, I need to fix.';

const LINKS = [
  { id: 'https://api.bayleaf.dev/', title: 'API dashboard', subtitle: 'Your key, allowances and app tokens' },
  { id: 'https://status.bayleaf.dev/', title: 'Service status', subtitle: 'Is BayLeaf up right now?' },
  { id: 'https://github.com/bayleaf-ucsc/bayleaf/blob/main/GETTING-STARTED.md', title: 'Getting started', subtitle: 'The guide to BayLeaf Chat, API and agents' },
  { id: 'https://github.com/bayleaf-ucsc/bayleaf/blob/main/SUPPORT.md', title: 'Get help', subtitle: 'Where to ask, and what to include' },
];

const host = connectHost();

const toast = (kind: 'info' | 'success' | 'error', message: string) => void host.toast({ kind, message }).catch(() => {});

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

let mounted = false;
host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  const button = mountButton(document.querySelector<HTMLElement>('#doctor')!, {
    label: 'Run doctor',
    onClick: () => void runDoctor(button),
  });
  const links = document.querySelector<HTMLElement>('#links')!;
  mountSeparator(links, { label: 'Links' });
  mountList(links, {
    items: LINKS,
    ariaLabel: 'BayLeaf links',
    onSelect: (url) => void host.openUrl(url).catch(() => toast('error', `Could not open ${url}`)),
  });
});
