# BayLeaf for OpenChamber

An [OpenChamber](https://openchamber.dev) extension that signs you in to
[BayLeaf](https://bayleaf.dev), UC Santa Cruz's situated counterplatform for
generative AI, without a terminal. After you approve the sign-in in your browser,
OpenChamber shows BayLeaf's curated models, starts new sessions on BayLeaf's
recommended model and hides OpenCode Zen. It needs no restart.

Background and design: [bayleaf-ucsc/bayleaf#192](https://github.com/bayleaf-ucsc/bayleaf/issues/192).

## Install and sign in

Requires OpenChamber 2.8.2 or later (desktop or web; VS Code and the phone load no
extensions).

1. Install: open
   `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2Fbayleaf-ucsc%2Fopenchamber-bayleaf`,
   or paste `https://github.com/bayleaf-ucsc/openchamber-bayleaf` into
   Settings → Extensions. OpenChamber asks you to approve it, and says that plugin
   code runs inside OpenCode with your full access (see below for exactly what it does).
2. Sign in: Settings → Providers → Connect provider → **BayLeaf** →
   **Sign in with UCSC**. Your browser opens BayLeaf's approval page. Check that the
   request code matches the one OpenChamber shows, then approve.
3. Pick a BayLeaf model in the composer, or just start: new sessions use BayLeaf's
   recommended model unless your own OpenCode config sets `model`.

To sign out, open Settings → Providers → BayLeaf and remove the connection.

## What runs on your computer

One file, [`plugin/index.js`](plugin/index.js), about 500 lines of plain JavaScript
with no dependencies. OpenChamber hands it to the OpenCode server it runs, and
OpenCode runs it with your user account's access, like any OpenCode plugin. The
extension has no page, no background service and no other code. It also ships the
BayLeaf logo ([`assets/bayleaf.png`](assets/bayleaf.png)).

While the extension is on, the plugin:

- adds **BayLeaf** to Connect provider, with a "Sign in with UCSC" method;
- after sign-in, adds the `bayleaf-remote` provider with the models BayLeaf curates,
  and makes BayLeaf's recommended model the default (your own `model` setting wins);
- adds BayLeaf's hosted agent skills (`bayleaf-platform` and others);
- **hides OpenCode Zen** (provider `opencode`), even before you sign in. Zen's free
  models keep prompts and completions to train or improve those models, which does
  not fit BayLeaf's zero-data-retention posture. Turn the extension off to get Zen
  back. (A provider you define yourself in OpenCode's config is yours to keep.)

OpenCode stores your BayLeaf key in its own credential store, the same place it
keeps other provider logins. The plugin writes no files and keeps nothing else.

## What the plugin sends, and where

The plugin's own requests all go to `https://api.bayleaf.dev`. Each has a 10-second
deadline, and redirects are refused. There is no telemetry and no other destination.

| When | Request | Carries |
|---|---|---|
| You click Sign in | `POST /auth/claim/initiate` | the label `OpenChamber` |
| While you approve | `GET /auth/claim/poll?d=…` about every 1.5 s, up to 10 minutes | the one-time device code; the reply carries your key once |
| Startup, sign-in, and every 10 minutes while signed in | `GET /.well-known/opencode/config` | your key, to get the curated models |
| Same times | `GET /docs/opencode/skills/…` | nothing (public files) |

Two other parties take part, outside the plugin:

- **Your browser**, when you approve: it opens BayLeaf's approval page, which signs
  you in through UCSC's identity provider (via CILogon) if you are not signed in yet.
- **OpenCode itself**, when you chat with a BayLeaf model: it sends the conversation
  to `https://api.bayleaf.dev/v1/chat/completions` with your key.

The key BayLeaf hands over is your existing BayLeaf API key (it creates one if you
have none), the same one shown on your [dashboard](https://api.bayleaf.dev/).

## Where your prompts go

BayLeaf models here use BayLeaf API's **plaintext lane**. BayLeaf forwards each
request to [OpenRouter](https://openrouter.ai), only to zero-data-retention (ZDR)
provider endpoints and only to verifiably open-weight models. Those providers process
your prompt and do not keep it or train on it.

BayLeaf API itself stores **no prompt or completion content**: no request-body
logging, no response caching, and Cloudflare Workers observability turned off. It
records request metadata (model, token counts, time) for usage limits. This is a
posture, not a hardware-attested guarantee: someone with deploy rights to BayLeaf API
could ship a version that logs content, and nothing technical stops that.
BayLeaf's [privacy notice](https://github.com/bayleaf-ucsc/bayleaf/blob/main/PRIVACY.md)
has the full account.

Outside that boundary: the OpenCode server that OpenChamber talks to keeps your
session history in its own storage (on your computer, for the desktop app), and
OpenChamber's other features (other providers, other extensions) follow their own
terms. BayLeaf Sealed, the encrypted lane, is not part of this extension.

## Signing out and revoking

Removing a BayLeaf connection in Settings → Providers deletes that saved key from
OpenCode. It does not revoke the key, because the same key may work in your other
apps. To revoke it everywhere, use your [BayLeaf dashboard](https://api.bayleaf.dev/).

## Known limits

- **A cancelled sign-in can still finish in the browser.** OpenCode 2.4's plugin API
  does not tell a plugin when you cancel a sign-in, so the plugin keeps checking
  until the request expires (10 minutes). If you cancel in OpenChamber and then still
  approve that same request in the browser, the plugin receives your key and drops
  it: OpenCode stores nothing, because the sign-in was cancelled. To avoid this, deny
  or ignore a request you cancelled. Starting a new sign-in, a sign-in completing in
  another project, or turning the extension off or quitting OpenChamber ends the old
  request's checks (a check already under way is abandoned).
- **A sign-in that cannot start** (BayLeaf unreachable, too many requests) shows as a
  failed sign-in with the reason, rather than an error from OpenCode.
- **Alongside a terminal login.** If you already ran
  `opencode auth login https://api.bayleaf.dev`, installing the extension leaves that
  login working. If you also sign in with the extension, both feed the same
  `bayleaf-remote` provider with the same models, the extension's key is used, the
  hosted skills appear once, and Connect provider lists BayLeaf twice (the
  extension's entry and `api.bayleaf.dev`). Keep one: remove the terminal login's
  connection, or don't sign in with the extension.
- **Curated-model changes** reach you within about 10 minutes, or at once when you
  sign in again or restart OpenChamber.

## Development

```sh
bun install
bun test                      # offline tests with a fake OpenCode and a fake network
bunx openchamber-guest-check  # the package check OpenChamber runs, also in CI
```

To try a local copy, add this folder in Settings → Extensions. OpenChamber reloads it
when files change.

To release, raise `version` in `package.json` and push to `main`. OpenChamber
compares that version with the installed one and offers the update in
Settings → Extensions. Append `#<tag>` to the install URL to pin a release.
