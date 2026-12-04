# Shorter onboarding path: findings (prototype branch, bayleaf#192)

Prototype notes for branch `shorter-path`. Not for release as is. Checked against
`@openchamber/sdk` 2.8.2, OpenChamber source at tag `v2.8.2` and OpenCode
`@opencode/plugin` 2.4.3 types, then in an isolated `@openchamber/web` 2.8.2 instance
with OpenCode 2.4.3 (2026-12-04 UTC).

## What an extension can and cannot do

| Question | Answer | Why |
|---|---|---|
| (a) Open Settings > Providers > BayLeaf, or start the sign-in itself | **No** | `host.openSurface` takes only context-panel modes (`chat`, `diff`, `browser`, `plugin:<id>`, ...), never Settings. `host.openUrl` takes only http(s). The service's OpenCode access (`provides: ["opencode"]`) is read-only and refuses writes and plugin RPC, so it cannot call OpenCode's `integration.oauth.connect`. The plugin context has `credential.activate` only, so a plugin cannot store a key it fetched itself. |
| (b) A first-run "Sign in to BayLeaf" prompt without finding the panel | **Partly** | `statusSection.source` puts a BayLeaf section in Work Status with no new approval line (prototyped here). It can only say where to go: rows, chips and buttons cannot open Settings. The service learns the sign-in state only from usage reads, which lag (see below). |
| (c) No need to keep Settings open while waiting | **No** | Settings' OAuth card cancels the attempt when it unmounts (`ProviderOAuthMethods.tsx`, the unmount effect calls `integration.oauth.cancel`). OpenCode 2.4.3 gives the plugin no cancel signal, and the plugin cannot save a late approval. |
| (d) A deep link to the provider page, or install-then-sign-in | **No** | The desktop shell dispatches only `connect`, `focus`, `session`, `extensions` and `host`; `extensions/install` reads only `url`. `openchamber://settings/<section>` is parsed only by the mobile app. The web UI accepts `?settings=providers` but no provider. |

Shortest existing in-app route: with Zen hidden and no provider, the composer's
**Select model** menu offers **Add new provider**, which opens Connect provider
directly (one click fewer than Settings > Providers > Connect provider, when Settings
is closed). Right after **Allow and enable**, Settings is still open on Extensions, so
that route saves nothing there.

## Click count (from the web page, macOS or Windows)

| Step | Today | With this prototype |
|---|---|---|
| Add on api.bayleaf.dev/openchamber | 1 | 1 |
| Browser asks to open OpenChamber | 1 | 1 |
| (switch to OpenChamber, often) | (1) | (1) |
| Add in Add extension | 1 | 1 |
| Allow and enable | 1 | 1 |
| Providers (Settings is still open) | 1 | 1 |
| Connect provider | 1 | 1 |
| Type "BayLeaf", choose it | 1 + typing | 1 + typing |
| Connect (browser opens by itself) | 1 | 1 |
| CILogon, if not signed in | (n) | (n) |
| Approve | 1 | 1 |
| (back to OpenChamber) | (1) | (1) |
| **Total** | **9 clicks + typing, 1-2 window switches** | **same; 8 when the user comes back later and uses the model menu** |

The prototype does not cut clicks. It cuts wayfinding: the prompt is on screen in the
chat's Work Status (when that panel is open) and warns to keep Settings open before the
user can lose a sign-in.

## The prototype

`contributes.statusSection.source` (`/status`, every 10 s while shown) on the existing
usage service. Until a usage read carries a `bayleaf-remote` key: "Account: Not signed
in" and "Sign in: model menu > Add new provider > BayLeaf > Connect. Keep Settings open
until your browser approves." Afterwards: "Account: Signed in". It stores one byte
(`signed-in`) in `OPENCHAMBER_SERVICE_DATA_DIR`, never the key.

Defects found in the instance, why it should not ship as is:

- **Stale state.** It flipped to Signed in only after a page reload, and after
  sign-out it still said Signed in, also after reload: OpenChamber stops asking an
  unconfigured usage provider, so the service never learns. The only reliable signal
  open to an extension is `provides: ["opencode"]`, which also exposes every session's
  messages. Not worth that grant.
- **Cannot hide itself.** An empty `rows` list draws "empty", so the section stays after
  sign-in until the user hides it.
- **Work Status may be closed.** It was open on the instance's first launch and closed
  after a reload; the prompt is only seen when the panel is open.

## Only upstream can fix

1. **SDK: open a provider's page or start its sign-in** (for example
   `host.openSettings({ page: 'providers', providerId })`, or a status-row action that
   does). Saves Providers, Connect provider, search and choose: 3 clicks and the typing.
2. **Manifest: an onboarding target** (for example `onboarding.provider:
   "bayleaf-remote"`) that OpenChamber opens after **Allow and enable**. Same saving,
   no click on the extension's side.
3. **Keep OAuth attempts alive when Settings closes**: drop the unmount cancel, show a
   global "Waiting for BayLeaf sign-in" indicator, let OpenCode finish in the background.
   Removes the "keep Settings open" trap seen on Windows.
4. **Desktop deep links**: dispatch `openchamber://settings/providers?provider=...`
   (the parser exists for the phone), and allow `extensions/install?...&then=...`.
   Also bring the window to the front after a deep link (macOS evidence).
5. **Connect provider list**: show providers contributed by enabled extensions above
   the hardcoded Popular list (`connectableProviders.ts`), so nobody has to type.
6. **Status section API**: let a section hide itself, and pass the connected provider
   IDs (not credentials) in the `/status` query, so an extension can show a sign-in
   prompt without broad read access.

With 1 or 2 and 3, the path from the web page is Add, open, Add, Allow and enable,
Connect, Approve: 6 clicks, no typing, no trap.
