# `src/autopilot/` (Autopilot fork integration)

This directory is the additive home for the Autopilot fork's job journal
integration (M1):

- `index.ts` exposes the pinned upstream baseline tag/commit and public exports.
- `types.ts` isolates journal/state schema constants and shared types.
- `config.ts` parses `AUTOPILOT_*` environment configuration (disabled with no roots).
- `sanitize.ts` provides defense-in-depth secret redaction/formatting.
- `job-journal.ts` tails and parses `.events.jsonl` safely (legacy/torn/corrupt tolerance).
- `job-store.ts` discovers projects/jobs with realpath containment and persists delivery state.
- `job-renderer.ts` implements `full`/`compact`/`slim`/`off` modes via upstream Telegram primitives.
- `job-monitor-service.ts` reconciles/watches jobs and serializes per-job delivery.
- `job-session-registry.ts` suppresses upstream permission/question/background notices for job sessions.
- Upstream files carry `// autopilot hook` comments where M1–M3 attach to the
  bot: config, app container/startup, bot index, commands and routers,
  background session manager, settings store, and settings menu.

See [`docs/fork.md`](../../docs/fork.md) for provenance, upstream sync, fork
release/pinning, and the hook-point map.
