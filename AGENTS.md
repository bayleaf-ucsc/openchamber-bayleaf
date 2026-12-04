# AGENTS.md

Guidance for agents working on the BayLeaf OpenChamber extension.

This repository is **public** and users install it straight from `main`. It is a
satellite of the BayLeaf monorepo
([bayleaf-ucsc/bayleaf](https://github.com/bayleaf-ucsc/bayleaf)); read that repo's
`AGENTS.md` for the project frame and data posture. Origin:
[bayleaf#192](https://github.com/bayleaf-ucsc/bayleaf/issues/192).

## What is here

- `package.json`: the OpenChamber manifest (`openchamber` block). It must stay at the
  repository root: OpenChamber installs from the https Git URL and reads it there.
- `plugin/index.js`: the OpenCode 2.4 promise-API plugin: sign-in, config, skills,
  Zen, and the `bayleaf_doctor` tool. OpenCode loads it with a bare `import()`, so it
  **imports nothing** and uses Web APIs only.
- `service/main.js`: the usage service (`service.provides: ["quota"]`), plain Node with
  no dependencies. OpenChamber posts `usage.read` to `/quota` with the `bayleaf-remote`
  credential; it reads BayLeaf's `GET /usage`.
- `panel/`: the BayLeaf panel (Run doctor, links). `main.ts` is bundled into the
  committed `main.js` with `bunx openchamber-guest-bundle panel/main.ts panel/main.js`.
- `assets/bayleaf.png`: the provider logo (`providerLogos`) and the panel's logo, from
  the monorepo's `chat/models/basic/profile.png`.
- `test/plugin.test.js`, `test/service.test.js`: offline tests (`bun test`) with a fake
  plugin context and a fake `fetch`; the service test also runs the real process and
  checks its answers with the SDK's quota schemas.

## Invariants

- **No state at module level.** OpenCode runs one plugin instance per location; keep
  all state inside `setup()`.
- **Every request has a deadline** (`request()` adds one) and talks only to
  `https://api.bayleaf.dev`, with one exception: the doctor's update check reads
  `RELEASE_URL` on raw.githubusercontent.com, with no credential. Do not add another
  destination without updating the README's table.
- **The doctor is read-only** and its output never holds the key or a device code (a
  test checks). It reports what the plugin and OpenCode know; it applies nothing.
- **The doctor's output shape is a contract with `contributes.tools` in
  `package.json`**: `{ status, summary, items: [{ check, state, finding, next? }] }`,
  states `ok`, `note`, `warning`, `problem`. Change both together. It stays a direct
  tool (`codemode: false`) so small models call it by name, and it accepts any input.
- **`VERSION` in `plugin/index.js` equals `package.json`'s `version`** (a test checks);
  raise both together.
- **The service** listens only on `127.0.0.1`, checks the service token on every
  request, keeps nothing, logs nothing, and never returns the key. The panel never
  receives the key.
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

## Checks

```sh
bun test
bunx openchamber-guest-check
```

CI runs both on every push and pull request.

## Releasing

OpenChamber detects updates by comparing the remote root `package.json` `version`
with the installed one. Raise `version` (semver), and `VERSION` in the plugin, in the
same change as any code or manifest edit users should receive. Rebuild `panel/main.js`
if the panel changed.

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
