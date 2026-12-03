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
- `plugin/index.js`: the OpenCode 2.4 promise-API plugin, the only code. OpenCode
  loads it with a bare `import()`, so it **imports nothing** and uses Web APIs only.
- `assets/bayleaf.png`: the provider logo (`providerLogos`), from the monorepo's
  `chat/models/basic/profile.png`.
- `test/plugin.test.js`: offline tests (`bun test`) with a fake plugin context and a
  fake `fetch`.

## Invariants

- **No state at module level.** OpenCode runs one plugin instance per location; keep
  all state inside `setup()`.
- **Every request has a deadline** (`request()` adds one) and talks only to
  `https://api.bayleaf.dev`. Do not add another destination without updating the
  README's table.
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
with the installed one. Raise `version` (semver) in the same change as any code or
manifest edit users should receive.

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
