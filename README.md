# BayLeaf for OpenChamber

An [OpenChamber](https://openchamber.dev) extension that signs you in to
[BayLeaf](https://bayleaf.dev), UC Santa Cruz's situated counterplatform for
generative AI, without a terminal. After you approve the sign-in in your browser,
OpenChamber shows BayLeaf's curated models, starts new sessions on BayLeaf's
recommended model and hides OpenCode Zen. It needs no restart.

It also adds a **BayLeaf doctor** that checks your setup and says what to fix, a
**BayLeaf panel** with a Run doctor button and the links you need, and your **BayLeaf
allowances** in OpenChamber's usage display.

Background and design: [bayleaf-ucsc/bayleaf#192](https://github.com/bayleaf-ucsc/bayleaf/issues/192).

## Install and sign in

Requires OpenChamber 2.8.2 or later (desktop or web; VS Code and the phone load no
extensions). For a friendlier walkthrough with a screenshot of each step, see
[Connecting OpenChamber to BayLeaf](https://github.com/bayleaf-ucsc/bayleaf/blob/main/OPENCHAMBER.md).

1. Install: in OpenChamber, open Settings → Extensions → **Add extension**, paste

   ```text
   https://github.com/bayleaf-ucsc/openchamber-bayleaf/releases/latest/download/openchamber-bayleaf.zip
   ```

   and click **Add**. This needs nothing else on your computer: no Git, no terminal.
   (The link
   `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2Fbayleaf-ucsc%2Fopenchamber-bayleaf%2Freleases%2Flatest%2Fdownload%2Fopenchamber-bayleaf.zip`
   opens the same dialog with the address filled in; your browser may ask to open
   OpenChamber first, and OpenChamber may stay behind the browser window.)
   OpenChamber then asks you to approve BayLeaf: click **Allow and enable**. The dialog
   says that plugin code runs inside OpenCode with your full access, that a small local
   service receives the BayLeaf key OpenCode stores for this extension (to show your
   usage), and that the panel may send a message in your chat (the Run doctor button).
   Below is exactly what each does.
2. Sign in: Settings → Providers → **Connect provider**, search for **BayLeaf**, and
   under "Sign in with UCSC" click **Connect**. Your browser opens BayLeaf's approval
   page (through UCSC's login if you are not signed in yet). Check that the request
   code matches the one OpenChamber shows, then approve.
   - **Keep Settings open until the sign-in finishes.** Closing it, or clicking outside
     it, cancels the sign-in, and approving that code in the browser afterwards does
     nothing (see [Known limits](#known-limits)). Click **Connect** again for a new code.
   - **BayLeaf missing from the search right after Allow and enable?** Close Settings
     and open it again; the provider list does not always notice the new provider at
     first.
   - Connect provider is also one click from the composer: the model menu has an
     **Add new provider** entry.
3. Pick a BayLeaf model in the composer, or just start: new sessions use BayLeaf's
   recommended model unless your own OpenCode config sets `model`.

To sign out, open Settings → Providers → BayLeaf and remove the connection.

### Updating

OpenChamber does not offer updates for an extension installed from a ZIP. The
[doctor](#the-doctor) tells you when a newer version is out. To update, repeat step 1
with the same link: when OpenChamber says BayLeaf is already installed, click
**Reinstall**, then **Allow and enable**. Your sign-in is kept, and BayLeaf is back in
Settings → Providers within seconds.

### Optional: install from Git, for automatic update offers

Installing from the repository URL instead,
`https://github.com/bayleaf-ucsc/openchamber-bayleaf` (paste it in Add extension, or
open `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2Fbayleaf-ucsc%2Fopenchamber-bayleaf`),
makes OpenChamber check for new versions and offer them in Settings → Extensions: the
BayLeaf card says "Update available"; open it and click **Update**. It needs Git on your
computer; without it the install fails with "Could not clone that repository".

- **Mac:** Git comes with Apple's command line developer tools. OpenChamber may already
  have asked to install them at first launch ("The 'git' command requires the command
  line developer tools"); click **Install** there (a large download),
  or run `xcode-select --install` in Terminal, then restart OpenChamber.
- **Windows:** install [Git for Windows](https://git-scm.com/download/win) with its
  default options, then restart OpenChamber.

### Switching between the ZIP and Git

OpenChamber keeps one copy of BayLeaf, whichever way you installed it. Adding it from
the other source says "Extension already installed"; click **Reinstall**, then **Allow
and enable**, and the new copy replaces the old one. Your sign-in is kept. Moving from
an older Git install (0.1.x) to the ZIP works the same way; OpenChamber asks you to
approve the usage service and the panel added since.

## What runs on your computer

Three pieces of code, plus the BayLeaf logo ([`assets/bayleaf.png`](assets/bayleaf.png)) and two
icons ([`assets/bayleaf.svg`](assets/bayleaf.svg), [`assets/bayleaf-sealed.svg`](assets/bayleaf-sealed.svg)):

- [`plugin/index.js`](plugin/index.js), about 850 lines of plain JavaScript with no
  dependencies. OpenChamber hands it to the OpenCode server it runs, and OpenCode runs
  it with your user account's access, like any OpenCode plugin.
- [`service/main.js`](service/main.js), about 130 lines of plain Node with no
  dependencies: the usage service. OpenChamber starts it when it refreshes your usage
  and stops it after ten idle minutes. It listens only on `127.0.0.1` and answers only
  OpenChamber.
- The panel, [`panel/index.html`](panel/index.html) with
  [`panel/main.ts`](panel/main.ts) (bundled into `panel/main.js` with OpenChamber's
  SDK). It runs in OpenChamber's sandboxed frame: it has no network access, cannot see
  your key, and can only send a message to your chat and open links.

While the extension is on, the plugin:

- adds **BayLeaf** to Connect provider, with a "Sign in with UCSC" method;
- after sign-in, adds the `bayleaf-remote` provider with the models BayLeaf curates,
  and makes BayLeaf's recommended model the default (your own `model` setting wins);
- adds BayLeaf's hosted agent skills (`bayleaf-platform` and others);
- **hides OpenCode Zen** (provider `opencode`), even before you sign in. Zen's free
  models keep prompts and completions to train or improve those models, which does
  not fit BayLeaf's zero-data-retention posture. Turn the extension off to get Zen
  back. (A provider you define yourself in OpenCode's config is yours to keep.)
- adds the `bayleaf_doctor` tool for the agent (see [The doctor](#the-doctor)).

OpenCode stores your BayLeaf key in its own credential store, the same place it
keeps other provider logins. The plugin and the service write no files and keep
nothing else; the plugin remembers, in memory, when it last fetched the model list and
whether that worked, for the doctor.

## The doctor

Ask the agent "is my BayLeaf setup OK?", or click **Run doctor** in the BayLeaf panel
(the leaf on the right-hand rail), which sends that request to the agent in your
current chat. The agent calls the `bayleaf_doctor` tool, and the chat shows its answer
as a card, one line per check, each with what to do next when something is wrong:

| Check | What it looks at |
|---|---|
| Extension | this version against the latest `version` on GitHub, and how to update for the way you installed it |
| Restart needed | shown only when the installed files are newer than the code OpenCode is running (an update OpenCode has not loaded yet) |
| Sign-in | the extension's sign-in; a terminal login (`opencode auth login https://api.bayleaf.dev`) and whether its key is still there (after `opencode auth logout` it is not, though OpenCode keeps the login listed); both at once |
| Account | whether BayLeaf accepts the key, and the account email it belongs to |
| Models | how many BayLeaf models OpenCode offers, when the plugin last fetched the list, and whether BayLeaf curates something different now |
| Sealed | how many BayLeaf Sealed models OpenCode offers, and which pinned `opencode-tinfoil` encrypts them |
| Default model | what new sessions start on, against BayLeaf's recommended model |
| OpenCode Zen | whether Zen is hidden |
| Skills | BayLeaf skills listed more than once |
| Plugins | BayLeaf or `opencode-tinfoil` entries in your OpenCode config that failed to load, such as the path of a copy that was removed |
| Sealed transport | the `opencode-tinfoil` pinned in your own OpenCode config, whether it supports V3 attestation, and how to check for a verified release |
| Duplicate Sealed | shown only when another provider (a hand-written one, or a terminal Sealed login) also points at BayLeaf Sealed |
| Retired Sealed login | shown only when the retired `opencode auth login https://api.bayleaf.dev/sealed` is still registered, with the command to remove it |
| Network | whether this network is on campus, so that Campus Pass would also work |
| Usage | how much of your allowance you have used, and when it resets |

The doctor reads OpenCode's state on your computer (the BayLeaf credentials, the list of
integrations, plugins, models, the default model, providers and skills, and the
extension's own `package.json`) and changes no settings and spends no allowance. A check
it could not read says so, rather than passing. The
card is the tool's output, so it also goes to the model the chat uses, like any tool
result: it holds your account email and your allowances, never your key or a device code
(the output is scrubbed of key-shaped text before it leaves the plugin).

**Testing Sealed for real.** Some Sealed failures only show when a request is made, such
as an OpenCode update the pinned encryption plugin does not support yet. Ask the agent to
"test BayLeaf Sealed" and it runs the doctor with `{"sealed": true}`: it also sends one
fixed sentence ("Reply with exactly: SEALED-OK") to a Sealed model, which uses a little
of your BayLeaf allowance. When the encryption cannot be set up, nothing is sent, and the
doctor says what to run.

One effect on BayLeaf's side: any request made with your key (the doctor's, the usage
display's, the model-list refresh, as well as chatting) marks your BayLeaf account as
active that day. BayLeaf keeps a last-active date per account, not a log of requests,
and retires accounts after 18 months without activity. So while OpenChamber runs signed
in, even without chatting, your account stays active.

## Usage in OpenChamber

When you signed in with the extension, OpenChamber's usage display (the Usage page,
the header and the Work Status panel) shows your BayLeaf allowance, with when it resets.
Where BayLeaf has turned on its dollar allowance, that is two meters shared by Standard
and Sealed: this session (5 hours from your first request) and this week (until Monday
00:00 Pacific). The dollars are units of the allowance, not a bill. Until then, it shows
the older daily allowances: Standard in dollars and Sealed in requests. When BayLeaf
cannot read your allowance, it says so: unknown never means used up, or unlimited. OpenChamber asks the
extension's service for them, handing it the key OpenCode stores for this extension's
sign-in (`bayleaf-remote`) and no other credential. The panel never sees the key.

The BayLeaf panel shows the same allowances (and any allowance resets you can redeem on
the API dashboard), plus the account you're signed in as,
whether you're on the campus network, and whether BayLeaf's monitoring checks are
passing. For the account and allowances, the service reuses the key from OpenChamber's
last usage reading, kept in memory only: it is never written to disk, is dropped when
BayLeaf refuses it or you sign out, and is gone when OpenChamber stops the idle service
(after ten quiet minutes). So right after OpenChamber starts, the panel asks you to open
Settings → Usage once (or show BayLeaf in the Work Status panel). The panel checks when
you open it and when you click Refresh, at most once a minute, never on a timer.

## What is sent, and where

Every request the plugin and the service make has a deadline (10 seconds, 15 for
usage), and they refuse redirects. There is no telemetry. All their requests go to
`https://api.bayleaf.dev`, except the doctor's one update check on GitHub and the
panel's read of BayLeaf's public status page.

| When | From | Request | Carries |
|---|---|---|---|
| You click Sign in | plugin | `POST /auth/claim/initiate` | the label `OpenChamber` |
| While you approve | plugin | `GET /auth/claim/poll?d=…` about every 1.5 s, up to 10 minutes | the one-time device code; the reply carries your key once |
| Startup, sign-in, and every 10 minutes while signed in | plugin | `GET /.well-known/opencode/config` | your key, to get the curated models |
| Same times | plugin | `GET /sealed/catalog` | nothing (public): the curated Sealed models and prices |
| Same times | plugin | `GET /docs/opencode/skills/…` | nothing (public files) |
| The doctor runs | plugin | `GET /whoami`, `GET /usage`, `GET /.well-known/opencode/config` | your key (none when signed out) |
| The doctor runs | plugin | `GET /campus-pass` | nothing; BayLeaf sees your network address, as with any request |
| The doctor runs with `{"sealed": true}` | OpenCode, for the plugin | one encrypted request to `https://api.bayleaf.dev/sealed/v1/` | your key and the fixed test sentence |
| The doctor runs | plugin | installed from the release ZIP: `GET https://api.github.com/repos/bayleaf-ucsc/openchamber-bayleaf/releases/latest`; otherwise `GET https://raw.githubusercontent.com/bayleaf-ucsc/openchamber-bayleaf/main/package.json` | nothing (GitHub sees your network address) |
| OpenChamber refreshes usage (about every 3 minutes while it shows usage) | service | `GET /usage` | your key |
| You open the BayLeaf panel or click Refresh (at most once a minute) | service | `GET /whoami`, `GET /usage` | your key, when held from a usage reading |
| Same times | service | `GET /campus-pass` | nothing; BayLeaf sees your network address |
| Same times | service | `GET https://stats.uptimerobot.com/api/getMonitorList/tJ1Qkm7L0R` (the data behind status.bayleaf.dev) | nothing (UptimeRobot sees your network address) |

Other parties take part, outside the plugin and the service:

- **OpenChamber itself**, when you install or reinstall: it downloads the ZIP from
  `github.com`, which redirects to GitHub's download host
  (`release-assets.githubusercontent.com`). GitHub sees your network address. With the
  optional Git route, OpenChamber's update checks also contact GitHub.
- **Your browser**, when you approve: it opens BayLeaf's approval page, which signs
  you in through UCSC's identity provider (via CILogon) if you are not signed in yet.
- **OpenCode itself**, when you chat with a BayLeaf model: it sends the conversation
  to `https://api.bayleaf.dev/v1/chat/completions` with your key.
- **OpenCode itself**, when you turn Sealed on: it installs the exact plugin version
  you pin from npm (npm sees your network address). With V3, the plugin requests
  router and enclave attestation through `https://api.bayleaf.dev/sealed/router-attestation`
  and `https://api.bayleaf.dev/sealed/.well-known/tinfoil-attestation`. Legacy pins
  use the earlier bundle relay under the same `/sealed` mount. The plugin verifies
  the evidence on your computer and sends the conversation encrypted to
  `https://api.bayleaf.dev/sealed/v1/` with your key.

The key BayLeaf hands over is your existing BayLeaf API key (it creates one if you
have none), the same one shown on your [dashboard](https://api.bayleaf.dev/).

## Where your prompts go

The extension offers two BayLeaf providers, signed in once: **BayLeaf** (the
plaintext lane, the default) and **BayLeaf Sealed** (the encrypted lane).

BayLeaf models use BayLeaf API's **plaintext lane**. BayLeaf forwards each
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
terms.

**BayLeaf Sealed** models are stronger: OpenCode encrypts each request on your computer
to a Tinfoil enclave whose attestation it has verified, and BayLeaf only relays
ciphertext it cannot read. BayLeaf still sees metadata (time, size, your account). If
that encryption cannot be set up, OpenCode refuses the request and sends nothing; it
never falls back to the plaintext lane.

### Turning Sealed on

Sealed requires an exact `opencode-tinfoil` pin in your own OpenCode settings.
**Upgrade legacy pins before January 16, 2027**, when Tinfoil retires the old
attestation path. The extension keeps existing 0.4.1 and 0.4.2 pins registered
during the transition. On OpenChamber's built-in OpenCode, 0.4.1 lists models
but cannot answer ([bayleaf#193](https://github.com/bayleaf-ucsc/bayleaf/issues/193)).

For a new setup or upgrade, check **BayLeaf Sealed in OpenCode** in
[BayLeaf's setup guide](https://api.bayleaf.dev/llms.txt) or ask for the hosted
`bayleaf-sealed` skill. The first V3 target is `opencode-tinfoil` 0.5.0.
Wait until BayLeaf confirms V3 support and npm publishes the recommended version.
Before removing a working pin, verify the exact release in an empty directory
with `npm install opencode-tinfoil@<version>` and `npm audit signatures`.
Check for verified provenance. Remove the old entry with `opencode plugin remove
opencode-tinfoil@<old-version>`, then run `opencode plugin add opencode-tinfoil@<version>`
with the verified version. Keep exactly one pin. Run the BayLeaf doctor again.

The BayLeaf Sealed models appear, usually within a minute (otherwise Settings > General >
Restart server). No `opencode` command? Install it with
`curl -fsSL https://opencode.ai/v2/install | bash` and open a new terminal. Sealed needs
OpenCode 2.4.5 or later; when OpenChamber bundles an older one, the extension keeps Sealed
off and the doctor says so. The extension does not ship
or choose that code. It marks its Sealed provider, and the plugin you pinned takes over
its models, running its own copy of the encryption. So the version that encrypts your
prompts is the one you chose, and it changes only when you run that command again with a
newer version. Without the plugin the extension offers no Sealed models at all; it never
falls back to whatever version npm has. Each release from 0.4.1 is published with
provenance from a public build; check an install with `npm audit signatures`.

What you still trust BayLeaf for: this extension runs inside OpenCode with access to your
chats, so a malicious release could read a prompt before it is encrypted. Releases reach
you only when you install them, and each one carries a signed record of the commit it was
built from (`gh attestation verify openchamber-bayleaf.zip --repo
bayleaf-ucsc/openchamber-bayleaf`). The skills the extension loads come from BayLeaf
automatically, every ten minutes. BayLeaf's operator also maintains `opencode-tinfoil`.
The [security assessment](https://github.com/bayleaf-ucsc/bayleaf/blob/main/politics/SECURITY.md)
sets this out in full.

## Signing out and revoking

Removing a BayLeaf connection in Settings → Providers deletes that saved key from
OpenCode. It does not revoke the key, because the same key may work in your other
apps. To revoke it everywhere, use your [BayLeaf dashboard](https://api.bayleaf.dev/).

Removing the extension (Settings → Extensions → BayLeaf → Remove) does **not** sign you
out: OpenCode keeps the key, and installing BayLeaf again picks it up with no new
sign-in. Once the extension is gone, Settings → Providers no longer shows BayLeaf, so
remove the connection there first if you want the key gone too.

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
  extension's entry and `api.bayleaf.dev`). That is harmless. To tidy up: if you also
  run `opencode` in a terminal, keep `api.bayleaf.dev` (the terminal uses it) and remove
  the extension's BayLeaf connection; otherwise remove `api.bayleaf.dev`.
- **Curated-model changes** reach you within about 10 minutes, or at once when you
  sign in again or restart OpenChamber.
- **Usage shows only for the extension's sign-in.** OpenChamber hands an extension the
  credentials of plain provider IDs it lists, and a terminal login is stored under
  `https://api.bayleaf.dev`, which is not one. With only a terminal login, the usage
  display says BayLeaf is not configured; the doctor still reports your usage, and so
  does your [dashboard](https://api.bayleaf.dev/).
- **Run doctor needs an open chat.** With none open, it asks you to open or start one
  (starting a chat itself would need a broader permission).

## Development

```sh
bun install
bun test                      # offline tests with a fake OpenCode and a fake network
bunx openchamber-guest-check  # the package check OpenChamber runs, also in CI
bunx openchamber-guest-bundle panel/main.ts panel/main.js   # after editing the panel
```

The built `panel/main.js` is committed, because installing never builds.

To try a local copy, add this folder in Settings → Extensions. OpenChamber reloads it
when files change.

To release, raise `version` in `package.json` (and `VERSION` in the plugin) and push
to `main`. CI runs the checks, then builds the release ZIP
(`bun scripts/build-release.mjs`), checks the unpacked ZIP with
`openchamber-guest-check`, and publishes it as GitHub release `v<version>` with the
asset `openchamber-bayleaf.zip`, which the install link above always points at. For Git
installs, OpenChamber compares the `version` on `main` with the installed one and offers
the update in Settings → Extensions; append `#v<version>` to the Git install URL to pin
a release.
