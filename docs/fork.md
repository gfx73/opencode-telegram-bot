# Autopilot fork notes

This repository (`gfx73/opencode-telegram-bot`) is a public MIT fork of
[`grinev/opencode-telegram-bot`](https://github.com/grinev/opencode-telegram-bot).
It pins upstream `v0.31.0` (`3841f74546898cbc2968809b02810dd96f6ccec3`) as its
baseline and adds Autopilot job journal integration:

- the Python Autopilot local runner owns git/worktree/PR/queue work and writes
  a durable job journal (`.autopilot/jobs/<id>.json` + `<id>.events.jsonl`);
- the fork discovers those journals, renders job progress in Telegram, and adds
  `/jobs`, `/job`, `/ship`, the owner-confirmed `/merge` command, and
  owner-confirmed session deletion from `/sessions` and `/recent` (M1–M4).

The upstream `LICENSE` is unchanged (MIT, Copyright (c) 2026 Ruslan Grinev).
See [`NOTICE`](../NOTICE) for provenance and license attribution.

## Package metadata and bins

- npm package name: `@gfx73/opencode-telegram-bot`
- fork version baseline: `0.31.0-autopilot.7`
- bins:
  - `opencode-telegram` — existing upstream CLI name, kept for compatibility;
  - `opencode-telegram-autopilot` — explicit fork bin name pointing at the same
    `dist/cli.js`.
- repository/homepage/bugs point to `gfx73/opencode-telegram-bot`.

## Generic session metadata contract (`sessionUi`)

The bot reads an optional, generic UI hint contract from session metadata:

```json
{"sessionUi": {"origin"?: "ses_...", "interactive"?: false, "tags"?: ["queue", "issue:16"]}}
```

- `origin` is a short `ses_...` session id, `interactive` is a boolean, and `tags`
  are unique, short, non-empty strings without control characters (at most 8
  tags of 32 characters).
- Metadata is untrusted: unknown fields and invalid values are ignored. A missing
  or non-object `sessionUi` means an ordinary session (`null`); any plain object,
  even `{}`, marks the session as carrying the contract in list views.
- `/sessions` and `/recent` both read this contract through the shared session
  browser: valid `sessionUi` rows are task sessions, tasks with `origin` nest
  under their origin chat, tasks without `origin` stay as root task rows, and a
  missing/non-chat origin becomes an orphan root task tagged `orphan`.
- `sessionUi.interactive === false` marks a noninteractive session. The bot
  ignores its permission and question prompts and its background-session
  notifications, while a missing, invalid or untrusted `sessionUi` defaults to
  ordinary interactive behavior. Suppression is cached by session id from
  session events, session lists/search/recent/global loaders, and attach/select
  reads; subagent children inherit a cached noninteractive ancestor, and an
  ancestor's `interactive: false` takes precedence over a child's explicit
  `interactive: true`. Metadata updates replace the cached state, so a later
  `true`, missing or invalid value returns the session to interactive behavior.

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
fork never publishes to npm or to the upstream `@grinev` scope.

### Automatic releases on `main`

`.github/workflows/publish.yml` cuts fork releases automatically whenever a
commit lands on `main` (typically a merged pull request):

- it reads the `-autopilot.N` version from `package.json` and bumps `N` by one;
  if a merged PR already bumped `package.json` to a version whose tag does not
  exist yet (for example an upstream sync), that version is used as-is;
- it commits the version bump as `chore(release): vX.Y.Z-autopilot.N`, pushes
  the annotated `vX.Y.Z-autopilot.N` tag, and publishes the GitHub Release from
  the same workflow run (a tag pushed with `GITHUB_TOKEN` does not trigger other
  workflows, so the release build runs in the same run);
- commits whose message contains `[skip release]` are ignored, and release
  bumps include that marker in the commit body;
- the publish job is restricted to
  `github.repository == 'gfx73/opencode-telegram-bot'`, verifies `package.json`
  name is `@gfx73/opencode-telegram-bot` (never `@grinev/*`) and the version
  matches the tag, runs `npm ci`, lint, typecheck, build, and tests, creates an
  `npm pack` tarball and its `.sha256` checksum, and creates a GitHub Release
  with the curated `docs/release-notes/vX.Y.Z-autopilot.N.md` notes when present
  (otherwise notes are generated from commits since the previous tag).

The automatic version bump commit and tag push need `contents: write` on the
default branch. If branch protection is enabled on `main` later, this flow
needs an exemption (for example a GitHub App token) or a release PR.

### Manual release commands

Pushing a release tag manually is still supported. Make sure the version in
`package.json` and `package-lock.json` matches the intended tag
(`vX.Y.Z-autopilot.N`), then:

```bash
git tag -a v0.31.0-autopilot.2 -m "Autopilot fork release v0.31.0-autopilot.2"
git push origin v0.31.0-autopilot.2
```

Pushing the tag triggers `.github/workflows/publish.yml`, which verifies the
package identity/version, runs lint, typecheck, build, and tests, packs the
tarball plus `.sha256`, and creates the GitHub Release.

Manual dispatch is also supported after the tag exists:

```bash
gh workflow run publish.yml -f tag=v0.31.0-autopilot.2
```

### Pinning in Autopilot

Pin consumers to the fork repository plus a release tag or full commit SHA (the
Autopilot setup template uses `telegram.bot_repo` and `telegram.bot_ref`, for
example `gfx73/opencode-telegram-bot` at `v0.31.0-autopilot.2`). For a tarball
install, download the GitHub Release asset and verify the checksum:

```bash
sha256sum -c gfx73-opencode-telegram-bot-0.31.0-autopilot.2.tgz.sha256
npm install -g ./gfx73-opencode-telegram-bot-0.31.0-autopilot.2.tgz
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build, and tests on Node
`22.14`, `24`, and `26` so the fork and native `better-sqlite3` dependency stay
compatible with the supported runtimes.

## M3a commands and settings

- `/jobs [all] [page]` lists up to 10 jobs per page from the job store
  (`JobStore` scanning/containment/sanitization). It defaults to the currently
  selected project; if no project is selected it falls back to all allowed
  project roots (same as `/jobs all`). Rows show phase/status, a short job id,
  a sanitized/truncated task snippet, elapsed time, and inline `Details` and
  `Open PR` buttons; pagination/refresh buttons use short callback data.
- `/job <id>` searches all allowed projects for an exact id or unique id
  prefix (ambiguous prefixes show project-labelled buttons). It displays
  sanitized/truncated title, status/phase, elapsed, notify mode, project/path,
  branch, worktree relative to the project, PR URL, session id, report path
  relative to the project, last action, and summary/error. Reports are never
  uploaded.
- `/ship <task>` forwards the task to the normal prompt pipeline with the
  `/ship ` prefix preserved for the orchestrator agent; empty input replies
  with usage. The bot never dispatches a runner itself.
- `/settings` adds `Autopilot job updates: On/Off` (`showAutopilotJobs`,
  default on). Turning it off pauses all job-monitor Telegram delivery; a
  job's own `notify: off` still stays silent when updates are on.
- `/status` adds `Autopilot jobs: N active` when the integration is enabled
  (omitted when no roots are configured).
- `/jobs`, `/job`, `/ship`, and `/merge` are allowed by the interaction guard
  while the agent is busy with no blocking prompt/interaction active; they do
  not bypass permission/question interactions.

## M3b `/merge` command

`/merge <target> [--base BRANCH] [--squash] [--no-wait] [--timeout-minutes N] [--poll-seconds S]`
merges an explicitly owner-requested PR through the project's approved
`scripts/autopilot-local merge` runner (falling back to
`python3 -m autopilot_lane.local_runner --repo <projectRoot> merge ...` with the
wrapper's `PYTHONPATH` rules when no executable wrapper exists).

- **Targets:** PR number (`16` or `#16`), same-repository PR URL, branch name,
  or detached job id. Targets are validated (non-empty, no newlines/control
  chars/whitespace, at most 200 chars) and passed as a single argv element;
  only `--base`, `--squash`, `--no-wait`, `--timeout-minutes`, and
  `--poll-seconds` are accepted. Unknown flags such as `--admin` or `--force`
  are rejected. The bot never runs raw GitHub CLI merge commands or network
  API calls itself.
- **Project resolution:** uses the currently selected project; a linked git
  worktree resolves to its main repository root. The resolved root must be
  under the configured Autopilot project roots (`AUTOPILOT_PROJECT_ROOTS` or
  `PROJECT_FOLDERS_INCLUDE`), otherwise `/merge` refuses with a clear message.
- **Confirmation:** enabled by default (`AUTOPILOT_MERGE_CONFIRMATION=true`).
  `/merge` replies with project name/path, raw target, flags, and a warning
  that drafts are marked ready, checks are awaited, the merge uses a merge
  commit and deletes the branch (irreversible), plus inline
  `✅ Confirm merge` / `✖ Cancel` buttons (`autopilot:merge:confirm:<token>` /
  `autopilot:merge:cancel:<token>`). Tokens are random UUIDs pending for ~120s
  and scoped to the owner chat/user; expired, reused, unknown, or foreign-chat
  tokens are rejected without executing. Only one confirmation is pending per
  chat/project. With `AUTOPILOT_MERGE_CONFIRMATION=false`, an explicit
  `/merge <target>` executes directly (still owner-only).
- **Execution:** `/merge` is unavailable in task/job mode (`AUTOPILOT_TASK_MODE`
  or `AUTOPILOT_JOB_ID` set), strips both markers from the child environment,
  and enforces a per-project in-flight lock. A silent progress message is
  edited with elapsed time every ~10s while checks are awaited; the single
  final normal notification reports the merge commit/PR URL/runner summary or
  a sanitized failure/refusal with a hint (for example `gh auth login`,
  pending/failed checks, fork/base/closed/draft refusals). The child timeout is
  `AUTOPILOT_MERGE_TIMEOUT_MINUTES * 60 + 60s` and the process tree is killed
  on timeout/shutdown. `AUTOPILOT_MERGE_POLL_SECONDS` is the default runner poll
  interval.
- **Callbacks:** the merge callback handler answers the callback query,
  validates token/chat/user/expiry/state, removes the inline keyboard, then
  runs the merge or clears the cancelled confirmation. Callback tokens fit
  Telegram's 64-byte `callback_data` limit (`autopilot:merge:confirm:<uuid>` is
  60 bytes).

## M4 session deletion UI

`/sessions` (including search results) and `/recent` add an explicit `🗑 Delete`
action beside each session row. This is manual deletion only: there is no new
slash command and no automatic retention or cleanup.

- **Confirmation:** tapping Delete sends a separate inline confirmation message
  naming the session and warning that the session and all of its history will
  be permanently deleted. Nothing is deleted without explicit confirmation.
  Cancel removes the confirmation and leaves the session, selection, and
  original menu untouched.
- **Callback data:** menu buttons carry a fresh 12-hex menu revision and a row
  index (`autopilot:sdel:ask:<revision>:<row>`), and confirmation buttons carry
  a single-use UUID (`autopilot:sdel:ok:<uuid>` / `autopilot:sdel:no:<uuid>`);
  every payload fits within Telegram's 64-byte `callback_data` limit. Session
  ids are never placed in callback data.
- **Stale/state checks:** actions only run while the rendered menu revision is
  still the active `session`/`recent` inline menu or `session-search` results
  state for the same message; old revisions, closed menus, foreign chats/users,
  expired, replayed, or unknown tokens are rejected with localized feedback.
  Missing/already-deleted sessions show a benign localized notice and refresh
  the menu.
- **Guards:** deletion is refused while a foreground turn is running (the
  existing busy-blocked reply pointing to `/abort`) and while an active
  (non-terminal) Autopilot job references that `session_id` in the job store;
  the localized confirmation text states the permanent deletion risk.
- **Current session:** deleting the attached idle session performs the `/detach`
  cleanup (detach, clear prompt response mode, mark idle, clear run, reset
  interactions, clear session, reset keyboard context) before deleting. Deleting
  another session never changes the current selection.
- **Client and refresh:** deletes go through the shared `opencodeClient` so V1
  `session.delete` and the V2 adapter's `session.remove` both work. After success
  the menu reloads and removes the row, steps to the previous page when the
  current page becomes empty (removing the keyboard at page 0), and shows a
  brief localized success with the session title.
- **Fork modules/tests:** `src/autopilot/session-delete-service.ts`,
  `src/autopilot/session-delete-menu.ts`,
  `src/autopilot/session-delete-callback-handler.ts`, plus
  `tests/autopilot/session-delete.test.ts` and
  `tests/autopilot/session-delete-i18n.test.ts`.

## Unified session browser

`/sessions` (current project scope) and `/recent` (all allowed projects scope)
now share one browser service and renderer:

- `src/app/services/session-browser-service.ts` loads root sessions
  (`parentID == null`) for the selected scope, preserves the project filter /
  virtual-directory fallback, and builds rows with `session`, `kind` (`chat` /
  `task` / `root_task`), `depth`, `status`
  (running/question/permission/unread/idle), `tags` (from `sessionUi.tags`,
  plus `orphan` when a task's origin cannot be resolved to an allowed root
  chat) and `readOnly` (true when the session folder is confirmed missing).
- Origin tasks render as flat, indented rows directly under their chat, newest
  first; tasks whose origin is not among loaded chats are looked up once with
  `session.get` and either included as a chat group or shown as orphan root
  rows, including origin chats in missing folders. Manual root tasks stay root
  rows and subagents are never rows.
- `src/bot/menus/session-browser-menu.ts` renders the same inline keyboard for
  both scopes (status glyphs, tags/chips, a localized `read-only` badge on
  read-only rows, indentation, delete buttons, paging via `session:page:<n>`).
  `/sessions` keeps search and `session:<id>` callbacks; `/recent` keeps
  `recent:<index>` callbacks and switches to the session's project before
  previewing/selecting. `/recent` pagination also uses `session:page:<n>`
  while the active menu is `recent`.
- `src/app/services/session-status-service.ts` holds the shared status
  computation so both scopes show the same running/question/permission/unread
  indicators with per-folder failure fallback.

## Read-only sessions (missing folders)

Sessions whose folder the OpenCode server confirms is gone stay visible in
`/sessions` (list and search), `/recent`, and origin-chat grouping instead of
being filtered out. Read-only is determined only by
`checkFolderPresence(session.directory) === "missing"` (metadata never takes
part) and is cached by directory within a listing or selection; the reusable
helpers are `isReadOnlyDirectory` / `isSessionReadOnly` in
`src/app/services/folder-presence-service.ts`. `SessionListItem`,
`RecentSessionInfo`, and `SessionBrowserRow` carry `readOnly: boolean`.

- Selecting or previewing a read-only session works from `/sessions`, `/recent`,
  search, and background/delete flows. Its history and latest assistant preview
  remain readable; attach skips directory-scoped loads (`session.status`,
  `question.list`, `permission.list`, goal refresh, typing/context metrics),
  event subscription, and context refresh, and treats the session as idle.
- Continuation is blocked with a localized message
  (`readonly.session_blocked`): text and queued prompts, inbox prompts,
  `/commands` and `/skills` execution, `/ship`, goal actions, manual compaction
  details/confirm, messages revert/fork, permission and question answers, and
  attachment confirmations. Permission/question callbacks inform the user and
  do not call OpenCode; events for a read-only attached session are ignored.
  `/abort` in a read-only session ends as no active run without server calls.
- `/messages` works for read-only sessions and for sessions whose directory
  differs from the current project worktree: it loads history from the session
  directory and keeps the message-history interaction keyed to that directory;
  with no selected project it still works when the current session is
  read-only. `/new` keeps refusing a missing project folder with the localized
  missing-folder notice.
- Global and recent collectors respect limits and explicit folder
  include/exclude filters without hiding missing-folder sessions;
  worktree/project listing may still hide missing project folders.

## M1 hook points

| File | Hook |
|---|---|
| `src/config.ts` | Parse `AUTOPILOT_*` env keys (project roots, notify mode, poll/catch-up, merge options, state pruning). |
| `src/app/bootstrap/app-container.ts` | Expose the Autopilot job monitor/state service and lifecycle. |
| `src/app/bootstrap/start-bot-app.ts` | Start/stop the job monitor alongside the bot lifecycle and catch-up. |
| `src/bot/index.ts` | Register Autopilot commands and callback routes. |
| `src/bot/commands/definitions.ts` | Add fork commands (`jobs`, `job`, `merge`, `ship`) to the central command list. |
| `src/bot/routers/command-router.ts` | Register Autopilot command handlers. |
| `src/bot/callbacks/callback-router.ts` | Add Autopilot callback prefixes (`autopilot:merge`, `autopilot:sdel`, jobs). |
| `src/app/managers/background-session-manager.ts` | Ignore noninteractive (`sessionUi.interactive === false`) sessions to suppress duplicate upstream background notices. |
| `src/app/stores/settings-store.ts` | Add Autopilot setting getters/setters (for example `showAutopilotJobs`). |
| `src/bot/menus/settings-menu.ts` | Add the Autopilot job updates toggle to `/settings`. |
| `src/bot/menus/session-browser-menu.ts` | Shared renderer/deletion rows for `/sessions` and `/recent`; old selection-menu modules delegate to it. |
| `src/bot/menus/session-selection-menu.ts` | Delegate `/sessions` and search views to the shared browser renderer; keep background open button helpers. |
| `src/bot/menus/recent-selection-menu.ts` | Delegate `/recent` rendering to the shared browser renderer. |
| `src/bot/commands/sessions-command.ts` | Bind the rendered session delete revision to inline menu metadata. |
| `src/bot/callbacks/session-callback-handler.ts` | Bind delete revisions for paginated `/sessions` and search result menus. |
| `src/bot/commands/recent-command.ts` | Bind the rendered recent delete revision to inline menu metadata. |

The M0 scaffold itself lives in `src/autopilot/index.ts` and
`src/autopilot/README.md`; its smoke test is
`tests/autopilot/fork-bootstrap.test.ts`.
