# Autopilot fork notes

This repository (`gfx73/opencode-telegram-bot`) is a public MIT fork of
[`grinev/opencode-telegram-bot`](https://github.com/grinev/opencode-telegram-bot).
It pins upstream `v0.31.0` (`3841f74546898cbc2968809b02810dd96f6ccec3`) as its
baseline and adds Autopilot job journal integration:

- the Python Autopilot local runner owns git/worktree/PR/queue work and writes
  a durable job journal (`.autopilot/jobs/<id>.json` + `<id>.events.jsonl`);
- the fork discovers those journals, renders job progress in Telegram, and adds
  `/jobs`, `/job`, `/merge`, and `/ship` (M1–M3).

The upstream `LICENSE` is unchanged (MIT, Copyright (c) 2026 Ruslan Grinev).
See [`NOTICE`](../NOTICE) for provenance and license attribution.

## Package metadata and bins

- npm package name: `@gfx73/opencode-telegram-bot`
- fork version baseline: `0.31.0-autopilot.1`
- bins:
  - `opencode-telegram` — existing upstream CLI name, kept for compatibility;
  - `opencode-telegram-autopilot` — explicit fork bin name pointing at the same
    `dist/cli.js`.
- repository/homepage/bugs point to `gfx73/opencode-telegram-bot`.

## Upstream sync

Keep fork changes additive under `src/autopilot/` and limit edits to upstream
files to documented `// autopilot hook` points. To sync with upstream:

```bash
git remote add upstream https://github.com/grinev/opencode-telegram-bot.git
git fetch upstream --tags
git checkout main
git merge --ff-only upstream/main   # or merge a pinned upstream tag
npm ci
npm run build && npm run typecheck && npm run lint && npm test
```

If upstream bumps the baseline, update:

1. `AUTOPILOT_UPSTREAM_BASE_TAG` / `AUTOPILOT_UPSTREAM_BASE_COMMIT` in
   `src/autopilot/index.ts`;
2. the provenance in `NOTICE`, this file, `README.md`, and the package metadata
   if the fork version baseline changes;
3. `tests/autopilot/fork-bootstrap.test.ts` expectations.

Resolve conflicts by keeping `src/autopilot/**` additive and preserving the
`// autopilot hook` markers. Do not remove the fork release guard or reintroduce
upstream npm publishing.

## Fork release and pinning

The upstream npm publish workflow is disabled for this fork. In particular, this
fork never publishes to npm or to the upstream `@grinev` scope. The owner
creates and pushes tags manually; task automation must not push tags.

### Owner release command

After the version in `package.json` and `package-lock.json` matches the intended
tag (`vX.Y.Z-autopilot.N`):

```bash
git tag -a v0.31.0-autopilot.1 -m "Autopilot fork release v0.31.0-autopilot.1"
git push origin v0.31.0-autopilot.1
```

Pushing the tag triggers `.github/workflows/publish.yml`, which:

- is restricted to `github.repository == 'gfx73/opencode-telegram-bot'`;
- verifies `package.json` name is `@gfx73/opencode-telegram-bot` (never
  `@grinev/*`) and the version matches the tag;
- runs `npm ci`, lint, typecheck, build, and tests;
- creates an `npm pack` tarball and its `.sha256` checksum;
- creates a GitHub Release with the tarball and checksum attached.

Manual dispatch is also supported after the tag exists:

```bash
gh workflow run publish.yml -f tag=v0.31.0-autopilot.1
```

### Pinning in Autopilot

Pin consumers to the fork repository plus a release tag or full commit SHA (the
Autopilot setup template uses `telegram.bot_repo` and `telegram.bot_ref`, for
example `gfx73/opencode-telegram-bot` at `v0.31.0-autopilot.1`). For a tarball
install, download the GitHub Release asset and verify the checksum:

```bash
sha256sum -c gfx73-opencode-telegram-bot-0.31.0-autopilot.1.tgz.sha256
npm install -g ./gfx73-opencode-telegram-bot-0.31.0-autopilot.1.tgz
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build, and tests on Node
`22.14`, `24`, and `26` so the fork and native `better-sqlite3` dependency stay
compatible with the supported runtimes.

## M1 hook points

| File | Hook |
|---|---|
| `src/config.ts` | Parse `AUTOPILOT_*` env keys (project roots, notify mode, poll/catch-up, merge options, state pruning). |
| `src/app/bootstrap/app-container.ts` | Expose the Autopilot job monitor/state service and lifecycle. |
| `src/app/bootstrap/start-bot-app.ts` | Start/stop the job monitor alongside the bot lifecycle and catch-up. |
| `src/bot/index.ts` | Register Autopilot commands and callback routes. |
| `src/bot/commands/definitions.ts` | Add fork commands (`jobs`, `job`, `merge`, `ship`) to the central command list. |
| `src/bot/routers/command-router.ts` | Register Autopilot command handlers. |
| `src/bot/callbacks/callback-router.ts` | Add Autopilot callback prefixes (for example `autopilot:merge`). |
| `src/app/managers/background-session-manager.ts` | Ignore job root/child sessions to suppress duplicate upstream background notices. |
| `src/app/stores/settings-store.ts` | Add Autopilot setting getters/setters (for example `showAutopilotJobs`). |
| `src/bot/menus/settings-menu.ts` | Add the Autopilot job updates toggle to `/settings`. |

The M0 scaffold itself lives in `src/autopilot/index.ts` and
`src/autopilot/README.md`; its smoke test is
`tests/autopilot/fork-bootstrap.test.ts`.
