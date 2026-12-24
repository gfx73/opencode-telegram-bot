# Journal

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
