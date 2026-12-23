# `src/autopilot/` (Autopilot fork integration)

This directory is the additive home for the Autopilot fork's job journal
integration. M0 bootstraps the empty scaffold only:

- `index.ts` exposes the pinned upstream baseline tag and commit.
- Upstream files carry `// autopilot hook` comments where M1–M3 attach to the
  bot: config, app container/startup, bot index, commands and routers,
  background session manager, settings store, and settings menu.

See [`docs/fork.md`](../../docs/fork.md) for provenance, upstream sync, fork
release/pinning, and the M1 hook-point map.
