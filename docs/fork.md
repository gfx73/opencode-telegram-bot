# Autopilot fork notes

This repository (`gfx73/opencode-telegram-bot`) is a public MIT fork of
[`grinev/opencode-telegram-bot`](https://github.com/grinev/opencode-telegram-bot).
It pins upstream `v0.31.0` (`3841f74546898cbc2968809b02810dd96f6ccec3`) as its
baseline and adds generic Telegram client session features:

- optional `sessionUi` session metadata, the unified `/sessions` and `/recent`
  browser, read-only missing-folder sessions, noninteractive-session
  suppression, and owner-confirmed session deletion from `/sessions` and
  `/recent`;
- Autopilot job monitoring, job journal reading, and job/merge/ship commands
  were removed: the runner/agent owns task dispatch, worktrees, PRs, and
  owner-confirmed merges outside the bot (see
  [Simplified bot scope](#simplified-bot-scope)).

The upstream `LICENSE` is unchanged (MIT, Copyright (c) 2026 Ruslan Grinev).
See [`NOTICE`](../NOTICE) for provenance and license attribution.

## Package metadata and bins

- npm package name: `@gfx73/opencode-telegram-bot`
- fork version baseline: `0.31.0-autopilot.10`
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

Fork changes are limited to the generic session features documented below and
keep upstream behavior intact. To sync with upstream:

```bash
git remote add upstream https://github.com/grinev/opencode-telegram-bot.git
git fetch upstream --tags
git checkout main
git merge --ff-only upstream/main   # or merge a pinned upstream tag
npm ci
npm run build && npm run typecheck && npm run lint && npm test
```

If upstream bumps the baseline, update:

1. the provenance in `NOTICE`, this file, `README.md`, and the package metadata
   if the fork version baseline changes;
2. `tests/autopilot/fork-bootstrap.test.ts` expectations.

Do not remove the fork release guard or reintroduce upstream npm publishing.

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

## Simplified bot scope

The bot is a generic Telegram client for OpenCode. The earlier Autopilot job
monitoring and merge integrations were removed in full:

- there is no job journal, job store, job renderer, job monitor, merge service,
  or merge flow module, and no job/merge-specific environment variables are
  parsed or stored;
- the `/jobs`, `/job`, `/ship`, and `/merge` commands, their job/merge callback
  routes, the `/settings` job-updates toggle, and the `/status` active-jobs
  line are gone;
- ordinary chat text goes directly to the interactive OpenCode agent;
  runner/agent tooling handles task dispatch, worktrees, PR creation, and
  owner-confirmed merges;
- generic background session notifications, live streaming, session tracking,
  and `sessionUi.interactive` suppression remain unchanged.

## Session deletion UI

`/sessions` (including search results) and `/recent` offer manual deletion from
one `🗑 Delete session` entry below the rows instead of a delete button beside
each session. Tapping it sends a separate full-width delete picker listing the
current page's sessions; tapping a picker row sends the confirmation. This is
manual deletion only: there is no new slash command and no automatic retention
or cleanup.

- **Confirmation:** the picker row opens a separate inline confirmation message
  naming the session and warning that the session and all of its history will
  be permanently deleted. Nothing is deleted without explicit confirmation.
  Cancel removes the confirmation and leaves the session, selection, picker and
  original menu untouched; the picker's own Cancel closes only the picker.
- **Callback data:** the browser entry carries a fresh 12-hex menu revision
  (`sdel:pick:<revision>`), its picker cancel carries the same revision
  (`sdel:close:<revision>`), picker rows carry the revision and row index
  (`sdel:ask:<revision>:<row>`), and confirmation buttons carry a single-use
  UUID (`sdel:ok:<uuid>` / `sdel:no:<uuid>`); every payload fits within
  Telegram's 64-byte `callback_data` limit. Session ids are never placed in
  callback data.
- **Stale/state checks:** actions only run while the rendered menu revision is
  still the active `session`/`recent` inline menu or `session-search` results
  state for the same original menu message, and picker actions must come from
  that menu's tracked picker message in the same chat; old revisions, closed
  menus, foreign chats/users/pickers, expired, replayed, or unknown tokens are
  rejected with localized feedback. Missing/already-deleted sessions show a
  benign localized notice and refresh the menu.
- **Guards:** deletion is refused while the session being deleted is busy (the
  existing busy-blocked reply pointing to `/abort`); the localized confirmation
  text states the permanent deletion risk.
- **Current session:** deleting the attached idle session performs the `/detach`
  cleanup (detach, clear prompt response mode, mark idle, clear run, reset
  interactions, clear session, reset keyboard context) before deleting. Deleting
  another session never changes the current selection.
- **Client and refresh:** deletes go through the shared `opencodeClient` so V1
  `session.delete` and the V2 adapter's `session.remove` both work. After success
  the menu reloads and removes the row, steps to the previous page when the
  current page becomes empty (removing the keyboard at page 0), and shows a
  brief localized success with the session title.
- **Fork modules/tests:** `src/app/services/session-delete-service.ts`,
  `src/bot/menus/session-delete-menu.ts`,
  `src/bot/callbacks/session-delete-callback-handler.ts`, plus
  `tests/bot/callbacks/session-delete-callback-handler.test.ts` and
  `tests/i18n/session-delete-keys.test.ts`.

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
- `src/bot/menus/session-browser-menu.ts` renders the same clean inline
  keyboard for both scopes and search results: menu text is only the heading
  (no status/task legends), and each session gets one full-width numbered row
  button whose title comes first — after the status glyph and any explicit
  localized task marker (`↳ task` for tasks nested under their chat and
  `[task]` for standalone/root tasks) — followed by compact trailing metadata
  (`, `-separated current marker, localized `read-only` badge, tags, and the
  date for project/search rows; recent rows carry the project name before the
  title). Metadata never pushes the title out of the button: title truncation
  takes priority and metadata parts are appended with `, ` separators only
  while they fit within Telegram's 64-character limit. There is one `🗑 Delete session` entry below
  the rows (opening the delete picker) and paging via `session:page:<n>`; no
  per-row delete button competes with the title width. `/sessions` keeps search
  and `session:<id>` callbacks; `/recent` keeps `recent:<index>` callbacks and
  switches to the session's project before previewing/selecting. `/recent`
  pagination also uses `session:page:<n>` while the active menu is `recent`.
- `src/app/services/session-status-service.ts` holds the shared status
  computation so both scopes show the same running/question/permission/unread
  indicators with per-folder failure fallback.

## Switching sessions while work runs

Busy checks are scoped to the relevant session rather than any session in
foreground state: `isForegroundBusy` checks the currently selected/attached
session (its attachment or foreground busy entry), `isSessionBusy(deps,
sessionId)` checks a named session, and busy state from another running session
never blocks prompts, commands, or callbacks in the idle current session. The
interaction guard, prompt queue dispatch, prompt processing, and
session/project callbacks and handlers all use these scoped checks.

- `/sessions`, `/recent` (including search, paging, result/select callbacks),
  `/new`, `/projects` and project callbacks (selection, search, paging), plus
  background-notification open, are not refused with `bot.session_busy` for a
  busy current or background session. While the busy branch is active, the
  guard allows those switching commands outside an active interaction and
  allows session/project navigation callbacks in inline menus and the
  session-search/project-search custom states; permission/question interactions
  keep their existing gating.
- Leaving a busy attached session for another session, `/new`, or another
  project uses `src/app/services/session-leave-service.ts` and behaves like
  `/detach` for the old session: its OpenCode run is never aborted,
  `handOverPromptQueue` hands waiting prompt-queue/inbox entries over to it,
  `detachAttachedSession` clears its attachment/goal/manual-compaction/stream
  throttle and resets the aggregator, `clearPromptResponseMode`,
  `foregroundSessionState.markIdle`, `assistantRunState.clearRun`,
  `resetInteractions`, and `clearSession` clear the old foreground/run state.
  The event stream and background-session tracker stay active, so background
  notices keep arriving for the old session. Switching to a busy target reads
  its status in `attachToSession`, marks both the attached and foreground state
  busy, and follows its streaming via the summary aggregator.
- `/new` while attached to a busy or noninteractive (`sessionUi.interactive ===
  false`) task session creates and attaches a fresh interactive session in the
  current project; it leaves the old session running with the same hand-over
  and resolves the normal stored interactive/project agent and model defaults,
  never the task session's agent/model.
- Prompts in a busy attached session continue through the existing OpenCode V2
  inbox path (`Steer` by default, `Queue` in queue mode) for text, voice, photo,
  rich-photo, document, and media-group inputs; with the prompt queue mode set
  to `Off`, the existing explicit busy refusal remains. When the attached
  session is idle but another session is busy in the background, prompts run
  normally in the attached session and are not queued into the other session's
  inbox. The prompt handler's own busy check routes through the same inbox
  admission helper (`tryEnqueuePromptForDeps`) when the session becomes busy
  after preparation; `/abort` still targets the current attached session.

## Read-only sessions (missing folders)

Sessions whose folder the OpenCode server confirms is gone stay visible in
`/sessions` (list and search), `/recent`, and origin-chat grouping instead of
being filtered out. Read-only is determined only by
`checkFolderPresence(session.directory) === "missing"` (metadata never takes
part) and is cached by directory within a listing or selection; the reusable
helpers are `isReadOnlyDirectory` / `isSessionReadOnly` in
`src/app/services/folder-presence-service.ts`. Folder presence recognizes the
real OpenCode V2 deleted-directory listing failure (`fs.list` answers HTTP 404
with `FileNotFoundError`, which the V2 adapter exposes as the V1-shaped plain
`{ name: "NotFoundError", data: ... }`; some servers answer the undeclared
lookup with a 500 `ClientError`), then walks up to the nearest listing ancestor
and confirms the path segment is absent. `SessionListItem`,
`RecentSessionInfo`, and `SessionBrowserRow` carry `readOnly: boolean`.

- Selecting or previewing a read-only session works from `/sessions`, `/recent`,
  search, and background/delete flows. Its history and latest assistant preview
  remain readable; attach skips directory-scoped loads (`session.status`,
  `question.list`, `permission.list`, goal refresh, typing/context metrics),
  event subscription, and context refresh, and treats the session as idle.
- Continuation is blocked with a localized message
  (`readonly.session_blocked`): text and queued prompts, inbox prompts,
  `/commands` and `/skills` execution, goal actions, manual compaction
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
- The missing-folder notice (`bot.project_folder_missing` /
  `bot.project_folder_missing_worktree`) and read-only continuation block
  (`readonly.session_blocked`) clearly point to `/projects` (or `/worktree`
  where applicable) and suggest switching to another project.

## Session settings adoption

Switching to an ordinary interactive session keeps adopting the agent, model,
and variant it last ran with. Noninteractive task sessions
(`sessionUi.interactive === false`, including cached ancestors via
`src/app/services/session-metadata-cache.ts`) and read-only missing-folder
sessions never write their agent or model into the chat's stored settings, so a
task worker agent cannot leak into interactive chats; returning to an ordinary
chat resolves the interactive/project defaults again, and `/new` from such a
session creates a fresh interactive session with those defaults.
