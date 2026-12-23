import { createHash } from "node:crypto";

const VIRTUAL_PROJECT_ID_PREFIX = "dir_";
const VIRTUAL_PROJECT_ID_HASH_LENGTH = 16;

/** Stable project id for a session directory cached without an OpenCode project. */
export function createVirtualProjectId(worktree: string): string {
  const hash = createHash("sha1")
    .update(worktree)
    .digest("hex")
    .slice(0, VIRTUAL_PROJECT_ID_HASH_LENGTH);
  return `${VIRTUAL_PROJECT_ID_PREFIX}${hash}`;
}

/**
 * Cached-only project entries have no real OpenCode projectID to filter by, so
 * callers list their sessions by directory instead.
 */
export function isVirtualProjectId(projectId: string): boolean {
  return projectId.startsWith(VIRTUAL_PROJECT_ID_PREFIX);
}
