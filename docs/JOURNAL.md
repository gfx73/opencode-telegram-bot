# Journal

## 2026-12-24 — Clean title-first session browser rows

- Reworked `/sessions`, `/recent`, and search result rows to match the clean
  delete-picker look: the title comes first after the status glyph and task
  marker, while the current marker, localized read-only badge, tags, and date
  move to compact `, `-separated trailing metadata. Titles now take budget
  priority; metadata is appended only when it fits within Telegram's 64-char
  label limit instead of squeezing the title.
- Removed the status and task legend lines from the browser/search menu text;
  the message carries only its heading. Updated tests and docs.

## 2026-12-24 — Allow session switching and busy-session prompts while work runs

- Scoped busy checks to the current/attached session (`isForegroundBusy`,
  `isSessionBusy` in `run-control-service`): a background run no longer blocks
  prompts, queue dispatch, callbacks, or switching in an idle attached session.
  The interaction guard allows `/sessions`, `/recent`, `/new`, `/projects`
  outside active interactions and session/project navigation callbacks in
  inline menus and search states, while keeping permission/question gating.
- Session switching commands, search/page/select callbacks, project callbacks,
  and background-notification open no longer reply `bot.session_busy`. Switching
  away from a busy session (session switch, `/new`, project switch) now leaves
  its run going and behaves like `/detach` via `session-leave-service`: hand
  over waiting queue/inbox entries, clear foreground/run/attached state, keep
  background notifications, then attach the target. Attaching a busy session
  restores busy state. `/new` from a busy or noninteractive task session creates
  a fresh interactive session with interactive defaults.
- Busy-session prompts route through the existing OpenCode V2 inbox path
  (steer/queue, including the prompt-handler late-busy fallback) instead of
  replying `bot.session_busy`; queue-off keeps the explicit refusal. Session
  deletion busy checks target the session being deleted.
- Updated `docs/fork.md`, `README.md`, `PRODUCT.md`, tests (busy switching,
  queue hand-over, busy restore, idle-session prompting while another session
  runs, V2 steer/queue admission), and verified full typecheck, lint, tests,
  and build.

## 2026-12-24 — Fix session browser UX, missing-folder detection, and task settings leak

- Reworked the shared `/sessions`/`/recent`/search browser: rows are single
  full-width buttons with the status glyph first, explicit `↳ task`/`[task]`
  markers, the read-only badge before the title, tags, and date/project info;
  menu text carries status and row legends. Removed per-row delete buttons in
  favor of one `🗑 Delete session` entry that opens a separate full-width
  picker (`sdel:pick` / `sdel:close`) while keeping the existing owner-confirmed
  `sdel:ask`/`sdel:ok`/`sdel:no` revision and token checks, stale-picker
  rejection, and refresh behavior.
- Fixed missing-folder detection for real OpenCode V2 responses: `fs.list` on a
  deleted folder returns HTTP 404 `FileNotFoundError`, which the V2 adapter
  exposes as a plain V1-shaped `{ name: "NotFoundError" }` error (legacy 500
  `ClientError` still recognized), so `/new`, prompts, commands, skills, goals,
  and attachments are blocked and missing-folder/read-only notices point to
  `/projects` in all 14 locales. Added tests covering the actual adapter error
  shape and confirmed detection against the live OpenCode V2 server response.
- Stopped `applySessionSettings` from writing agent/model from cached
  noninteractive task sessions (`sessionUi.interactive === false`) or read-only
  missing-folder sessions into chat settings; ordinary interactive sessions
  still adopt their agent/model and return to interactive/project defaults.
- Updated `docs/fork.md`, `README.md`, `PRODUCT.md`, tests, and all locale
  files; verified with typecheck, lint, full tests, and build.

## 2026-12-24 — Final cleanup: remove Autopilot job/merge/ship integration (task B5)

- Removed the `src/autopilot/` job journal, store, renderer, monitor, merge
  service/flow, config/sanitize modules, the `/jobs`, `/job`, `/ship`, `/merge`
  commands and their callback handlers/routes, and the `/settings` job-updates
  toggle, `/status` active-jobs line, job-specific env config parsing, and job
  env references; ordinary chat goes straight to the interactive OpenCode agent.
- Rehomed generic session deletion to `src/app/services/session-delete-service.ts`,
  `src/bot/menus/session-delete-menu.ts`, and
  `src/bot/callbacks/session-delete-callback-handler.ts`, with generic
  `sdel:*` callback data and no job-store dependency; legacy stored
  `showAutopilotJobs` in `settings.json` is ignored and dropped on load.
- Cleaned all 14 locale files of obsolete Autopilot command/job/merge/ship
  keys (including `sessions.delete.active_job`); kept generic session
  metadata, `/sessions`/`/recent` browser, read-only, deletion, streaming, and
  background notification behavior.
- Updated `docs/fork.md`, `README.md`, and tests; replaced the fork bootstrap
  test with assertions that the removed job/merge/ship layers stay gone.

## 2026-12-24 — Metadata-based noninteractive session suppression (task B4)

- Replaced the Autopilot job-session registry with a generic metadata cache
  (`src/app/services/session-metadata-cache.ts`): sessions whose
  `sessionUi.interactive === false` (or a cached ancestor) are noninteractive
  and default missing/invalid/true metadata stays interactive.
- Permission/question prompts and background notifications ignore noninteractive
  sessions; metadata is cached from session events, list/search/recent/global
  loaders, and attach/select session reads, and updated or forgotten on events.
- Removed `src/autopilot/job-session-registry.ts` and its monitor/test imports;
  documented the suppression contract in `docs/fork.md` and `README.md`.
- Verified with new cache, event-router, listing, interaction, background, and
  summary suppression tests plus the full check suite.

## 2026-12-24 — Read-only sessions for missing folders (task B3)

- Missing-folder sessions are now included in `/sessions`, `/recent`, search,
  and origin-chat grouping, marked `readOnly` with a localized `read-only`
  badge, and derived only from `checkFolderPresence` (cached by directory).
- Selecting/previewing them keeps history and the latest reply readable while
  skipping directory-scoped loads, event subscription, and context refresh.
- Continuation paths (text/queue/inbox prompts, commands, skills, goals,
  compaction, permission/question answers, message revert/fork, attachments)
  are blocked with one localized message; `/abort` is safe and `/messages`
  works from the session directory even when it differs from the project or no
  project is selected.
- Verified with new service, menu, selection, attach, and block-path tests plus
  the full `npm test` suite.
