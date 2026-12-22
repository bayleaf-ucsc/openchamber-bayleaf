# AGENTS.md

Guidance for agents working on the BayLeaf OpenChamber extension.

This repository is **public**. Most users install the release ZIP CI publishes for
each version (no Git needed); some install straight from `main` with Git. It is a
satellite of the BayLeaf monorepo
([bayleaf-ucsc/bayleaf](https://github.com/bayleaf-ucsc/bayleaf)); read that repo's
`AGENTS.md` for the project frame and data posture. Origin:
[bayleaf#192](https://github.com/bayleaf-ucsc/bayleaf/issues/192).

## What is here

- `package.json`: the OpenChamber manifest (`openchamber` block). It must stay at the
  repository root and at the root of the release ZIP: OpenChamber reads it there.
- `scripts/build-release.mjs`: builds `dist/openchamber-bayleaf.zip`, the release asset
  (only the files that run, plus the README), stamping `CHANNEL = 'release'` into the
  plugin. Its `FILES` list must cover everything the manifest points at (a test checks).
- `plugin/index.js`: the OpenCode 2.4 promise-API plugin: sign-in, config (Standard as
  `bayleaf-remote`, Sealed as `bayleaf-sealed-remote`), skills, Zen, and the
  `bayleaf_doctor` tool. OpenCode loads it with a bare `import()`, so it
  **imports nothing** and uses Web APIs only.
- `service/main.js`: the usage service (`service.provides: ["quota"]`), plain Node with
  no dependencies. OpenChamber posts `usage.read` to `/quota` with the `bayleaf-remote`
  credential; it reads BayLeaf's `GET /usage`.
- `panel/`: the BayLeaf panel (live account, network, allowances and status from the
  service's `GET /panel`; Run doctor; links). `main.ts` is bundled into the
  committed `main.js` with `bunx openchamber-guest-bundle panel/main.ts panel/main.js`.
- `assets/bayleaf.png`: the panel's full-colour logo, from the monorepo's
  `chat/models/basic/profile.png`.
- `assets/bayleaf.svg`, `assets/bayleaf-sealed.svg`: line icons in `currentColor`, so
  they follow the theme: the rail icon and Standard's provider logo (a bay leaf), and
  Sealed's provider logo (the leaf shut in a glass jar). Check them at 16 px.
- `test/plugin.test.js`, `test/service.test.js`, `test/release.test.js`: offline tests
  (`bun test`) with a fake plugin context and a fake `fetch`; the service test also runs
  the real process and checks its answers with the SDK's quota schemas; the release test
  builds the ZIP and checks its contents (needs `zip` and `unzip`).

## Invariants

- **Sealed's encryption is the user's pinned `opencode-tinfoil`, never ours.** The
  extension registers `bayleaf-sealed-remote` only while OpenCode lists exactly one
  active `opencode-tinfoil` whose config `target` names an exact version of at least
  `TINFOIL_MIN` (never trust `source.version`, which a floating entry also has; local
  checkouts count as unpinned), with provider package
  `TINFOIL_PROVIDER` and every model on `SEALED_UNPINNED` (a file URL that cannot load),
  which only that plugin's transform replaces with its own `provider.js`. Never bundle
  the transport, never let a model fall back to the bare `opencode-tinfoil/provider`
  (npm `latest`), and keep `SEALED_SETTINGS` fixed in code, never from the response.
  `TINFOIL_MIN` preserves existing pins during migration. `TINFOIL_V3` gates the
  explicit `/sealed` EHBP `proxyURL`; `attestationBundleURL` names that same
  mount for both V3 relays. Refresh providers on pin changes. The setup skill
  is hosted by the BayLeaf API. Check release availability before recommending
  an exact install command.
  OpenCode lists no plugins during setup; the `plugin.updated` listener rechecks.
- **No state at module level.** OpenCode runs one plugin instance per location; keep
  all state inside `setup()`.
- **Every request has a deadline** (`request()` adds one) and talks only to
  `https://api.bayleaf.dev`, with one exception: the doctor's update check reads
  `MAIN_PACKAGE_URL` on raw.githubusercontent.com (source builds) or
  `LATEST_RELEASE_URL` on api.github.com (release builds), with no credential. The
  service's panel read also fetches `STATUS_URL` (UptimeRobot's undocumented JSON
  behind status.bayleaf.dev), keyless, and treats any unexpected shape as unknown. Do not
  add another destination without updating the README's table.
- **The doctor is read-only** and its output never holds the key or a device code (a
  test checks). It reports what the plugin and OpenCode know; it applies nothing. Its
  one local read is the extension's own `package.json` (Bun's `fetch` of a `file:`
  URL, no import), to tell installed files from the running code. It spends allowance
  only when called with `{"sealed": true}`: one fixed prompt (`LIVE_PROMPT`) to a
  Sealed model through `ctx.generate.text`. Keep that opt-in; never send user content.
- **The doctor's output shape is a contract with `contributes.tools` in
  `package.json`**: `{ status, summary, items: [{ check, state, finding, next? }] }`,
  states `ok`, `note`, `warning`, `problem`. Change both together. It stays a direct
  tool (`codemode: false`) so small models call it by name, and it accepts any input.
- **`VERSION` in `plugin/index.js` equals `package.json`'s `version`** (a test checks);
  raise both together.
- **`const CHANNEL = 'source';` appears exactly once in the plugin.** The release build
  rewrites it to `'release'` and fails otherwise. The doctor uses it to tell a ZIP
  install to reinstall from the release link (OpenChamber offers ZIP installs no
  updates) and a Git install to update in Settings > Extensions.
- **Every release ZIP gets a build attestation** (`actions/attest-build-provenance` in
  `check.yml`), so users can check it with `gh attestation verify`.
- **The release asset is named exactly `openchamber-bayleaf.zip`**, and every release
  is marked latest: BayLeaf's launcher, the API dashboard and the README link to
  `releases/latest/download/openchamber-bayleaf.zip`. It must stay under OpenChamber's
  20 MB download limit (the build checks).
- **The service** listens only on `127.0.0.1`, checks the service token on every
  request, writes nothing, logs nothing, and never returns the key. The panel never
  receives the key. Its one piece of state is the key from the last `usage.read`,
  held in memory inside `serve()` for `GET /panel`, replaced by each usage read
  (dropped when that read has no credential or BayLeaf refuses it) and dropped
  when the panel read is refused. Never persist it: OpenChamber's quota channel is
  the only consented source, and it works wherever OpenChamber runs, unlike
  reading OpenCode's `auth.json`, which holds every provider's key and exists
  only beside a local OpenCode.
- **Requests go only to validated `https://api.bayleaf.dev` URLs** (`apiURL()`), with
  `redirect: 'error'`. Skill files must sit under `/docs/opencode/skills/<name>/`.
- **The sign-in poll is stoppable.** It stops when a new sign-in starts (the slot is
  claimed before any `await`), when a different credential arrives, or when the
  plugin is disposed. OpenCode 2.4.3 gives the plugin no cancel signal, so a cancel
  in OpenChamber is not seen; the README says so. An approval already received is
  returned, never dropped by the plugin: BayLeaf deleted it on delivery. If OpenCode
  still holds that older attempt, it saves the credential; that is the user's own
  approved key, so saving beats losing it.
- **Logs carry fixed categories** (`describe()`), never error messages, response text,
  the key or the device code.
- **`authorize()` never throws.** Every failure returns an authorization whose callback
  rejects with a readable reason; OpenChamber shows it as a failed sign-in. (The
  promise adapter turns that rejection into an Effect defect; a typed failure is not
  available to promise-API plugins.)
- **Refresh keeps the last good config** for the same key when BayLeaf is
  unreachable, commits only if the credential is unchanged after the fetches, and
  retries a failed reload on the next pass. Sign-out clears it.
- **With a terminal login present, skip embedding hosted skills**: its remote config
  loads them already, later in OpenCode's transform order.
- **Signed out, leave a `bayleaf-remote` provider defined elsewhere alone**, so the
  extension never breaks a terminal (`opencode auth login`) setup.
- Integration ID and provider ID are both `bayleaf-remote`. They must match, or
  OpenChamber's provider page shows a key form with no sign-out.

## Testing against a real OpenCode

- **There are two hosts.** OpenChamber's built-in OpenCode (the default) runs on
  Electron's Node; the `opencode` program and OpenChamber's shared OpenCode service are
  Bun-compiled. They share config and sign-ins, not code: Node has no `fetch` of
  `file:` URLs and shares no modules with plugins (bayleaf#193). A maintainer on the
  shared service tests only the Bun host. To test the built-in one, run
  `ELECTRON_RUN_AS_NODE=1 /Applications/OpenChamber.app/Contents/MacOS/OpenChamber
  /Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs serve --port <p>`
  with isolated `XDG_*` directories, and drive it with `opencode run --server http://127.0.0.1:<p>`
  (it prints the password to use as `OPENCODE_PASSWORD`).

- Switching an install between the release ZIP and a local folder can leave
  `~/.config/opencode/opencode.json` pointing at the removed copy's `plugin/` path
  (OpenChamber 2.9, December 2026); OpenCode then starts without BayLeaf. Check the
  path before restarting. The doctor's Plugins check reports it once loaded.
- Restarting the OpenCode server (`opencode service restart`) ends the session that
  runs it, so do it from a separate terminal, not from the chat.
- Try plugin changes in an isolated OpenCode instead:
  `XDG_CONFIG_HOME=<tmp> opencode run --standalone --archived -m <model> "..."` with a
  config that loads `plugin/` (and `opencode-tinfoil@<version>` for Sealed). It shares
  the sign-in store, not your config or running server.

## Checks

```sh
bun test
bunx openchamber-guest-check
```

CI runs both on every push and pull request.

## Releasing

Raise `version` (semver), and `VERSION` in the plugin, in the same change as any code
or manifest edit users should receive. Rebuild `panel/main.js` if the panel changed.
On a push to `main` whose version has no release yet, CI (after the checks) builds the
ZIP, runs `openchamber-guest-check` on it unpacked, and publishes release `v<version>`
with it, marked latest unless a newer release already exists. Do not publish a release by hand unless CI cannot.

For Git installs OpenChamber detects updates by comparing the remote root
`package.json` `version` with the installed one. ZIP installs get no update offers;
a release build's doctor compares with the latest published release that has its ZIP
uploaded (so it never suggests a reinstall the link cannot deliver), a source build's
with `main`'s `version`.

## House rules

- **No secrets.** No keys, tokens or `.env` files, not even in tests.
- No emdashes; use colons, commas or parentheses. Use endashes for ranges.
- No emoji.
- Keep the README honest about what runs, what is sent where, and the ZDR boundary.
  Claim BayLeaf API's no-content-retention *posture*, not an attested guarantee.
- Do not commit or push unless asked. Show a diff first.

## Commit style

```
add:    new content or feature
update: change to existing content or feature
fix:    bug fix
docs:   documentation only
chore:  tooling, deps, CI
```

Concise, imperative mood: `add periodic config refresh`.
