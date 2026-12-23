/**
 * Autopilot fork integration (M0 scaffold + M1 job journal monitor).
 *
 * Keep fork-specific modules additive under `src/autopilot/`. The job journal
 * reader, job store, renderer, and monitor live here; hook points in
 * upstream files are marked with `// autopilot hook`.
 */
export const AUTOPILOT_UPSTREAM_BASE_TAG = "v0.31.0";
export const AUTOPILOT_UPSTREAM_BASE_COMMIT = "3841f74546898cbc2968809b02810dd96f6ccec3";

export * from "./types.js";
export * from "./sanitize.js";
export * from "./config.js";
export * from "./job-journal.js";
export * from "./job-store.js";
export * from "./job-command-helpers.js";
export * from "./job-session-registry.js";
export * from "./job-renderer.js";
export * from "./job-monitor-service.js";
export * from "./merge-service.js";
export * from "./merge-flow.js";
export * from "./session-delete-service.js";
export * from "./session-delete-menu.js";
