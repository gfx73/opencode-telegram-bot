import path from "node:path";
import { opencodeServerVersion, opencodeV2Client } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";

/**
 * Whether a folder still exists, as the OpenCode server sees it. "unknown" covers every
 * answer that is not a confirmed absence, and callers treat it as "present".
 */
export type FolderPresence = "present" | "missing" | "unknown";

/** The global project of non-git folders; it is never a folder that can vanish. */
const GLOBAL_PROJECT_FOLDER = "/";

// The folder listing failed in a way the server uses for a folder it cannot resolve:
// a 404/NotFoundError on newer servers, or a 500 where the folder lookup is undeclared.
const UNRESOLVED_FOLDER = "unresolved_folder";
const OTHER_FAILURE = "other_failure";

type FolderListing = string[] | typeof UNRESOLVED_FOLDER | typeof OTHER_FAILURE;

// Server paths are read in the server's style, which may differ from the bot's (Docker).
function pathStyleOf(folder: string): typeof path.win32 | typeof path.posix {
  return /^[a-zA-Z]:[\\/]/.test(folder) || /^\\\\/.test(folder) ? path.win32 : path.posix;
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { status?: unknown; data?: unknown; cause?: unknown };
  if (typeof record.status === "number") {
    return record.status;
  }
  if (typeof record.data === "object" && record.data !== null) {
    const status = (record.data as { status?: unknown }).status;
    if (typeof status === "number") {
      return status;
    }
  }
  if (typeof record.cause === "object" && record.cause !== null) {
    const status = (record.cause as { status?: unknown }).status;
    if (typeof status === "number") {
      return status;
    }
  }
  return undefined;
}

/**
 * Whether a failed folder listing means the server could not resolve the folder.
 * OpenCode V2 answers a deleted directory with HTTP 404; the adapter exposes that as
 * the V1-shaped plain `{ name: "NotFoundError" }` object, and some servers answer an
 * undeclared lookup failure with a 500 `ClientError`.
 */
function isUnresolvedFolderError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { name?: unknown; reason?: unknown };
  const name = typeof record.name === "string" ? record.name : "";
  if (name === "NotFoundError" || name.endsWith("NotFoundError")) {
    return true;
  }
  const status = errorStatus(error);
  if (status === 404) {
    return true;
  }
  return name === "ClientError" && record.reason === "UnexpectedStatus" && status === 500;
}

async function listFolder(folder: string): Promise<FolderListing> {
  const { data, error } = await opencodeV2Client.file.list({ path: folder });
  if (data) {
    return data;
  }
  logger.debug(`[FolderPresence] Listing failed for ${folder}:`, error);
  return isUnresolvedFolderError(error) ? UNRESOLVED_FOLDER : OTHER_FAILURE;
}

function namesMatch(pathStyle: typeof path.win32 | typeof path.posix, left: string, right: string) {
  return pathStyle === path.win32 ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Asks the server about one folder. It counts as missing only when its own listing fails
 * as unresolved (a not-found answer or a 500) and the nearest ancestor the server still
 * lists has no entry on the way to it; any other answer is "unknown", so a folder the
 * server merely failed to answer for stays.
 */
export async function checkFolderPresence(folder: string): Promise<FolderPresence> {
  if (folder === GLOBAL_PROJECT_FOLDER) {
    return "present";
  }
  if (opencodeServerVersion !== "v2") {
    return "unknown";
  }

  const own = await listFolder(folder);
  if (Array.isArray(own)) {
    return "present";
  }
  if (own !== UNRESOLVED_FOLDER) {
    return "unknown";
  }

  const pathStyle = pathStyleOf(folder);
  let child = folder;
  let parent = pathStyle.dirname(child);
  while (parent !== child) {
    const entries = await listFolder(parent);
    if (Array.isArray(entries)) {
      const name = pathStyle.basename(child);
      const listed = entries.some((entry) =>
        namesMatch(pathStyle, pathStyle.basename(entry.replace(/[\\/]+$/, "")), name),
      );
      if (listed) {
        return "unknown";
      }
      logger.info(`[FolderPresence] Folder no longer exists on the OpenCode server: ${folder}`);
      return "missing";
    }
    if (entries !== UNRESOLVED_FOLDER) {
      return "unknown";
    }
    child = parent;
    parent = pathStyle.dirname(child);
  }
  return "unknown";
}

export type FolderPresenceCache = Map<string, Promise<FolderPresence>>;

/** Cached folder presence within one listing or selection; concurrent lookups share a probe. */
export function getFolderPresence(
  folder: string,
  cache?: FolderPresenceCache,
): Promise<FolderPresence> {
  const cached = cache?.get(folder);
  if (cached) {
    return cached;
  }

  const pending = checkFolderPresence(folder).catch((error: unknown) => {
    logger.debug(`[FolderPresence] Could not check folder ${folder}:`, error);
    return "unknown" as const;
  });
  cache?.set(folder, pending);
  return pending;
}

/** A directory is read-only when the server confirms the folder no longer exists. */
export async function isReadOnlyDirectory(
  directory: string,
  cache?: FolderPresenceCache,
): Promise<boolean> {
  return (await getFolderPresence(directory, cache)) === "missing";
}

/** A session is read-only when its own folder is gone; metadata does not take part. */
export async function isSessionReadOnly(
  session: { directory: string },
  cache?: FolderPresenceCache,
): Promise<boolean> {
  return isReadOnlyDirectory(session.directory, cache);
}

/** The folders among these that the server confirms are gone; each is asked about once. */
export async function findMissingFolders(folders: Iterable<string>): Promise<Set<string>> {
  const unique = [...new Set(folders)];
  const presences = await Promise.all(unique.map((folder) => checkFolderPresence(folder)));
  return new Set(unique.filter((_, index) => presences[index] === "missing"));
}

/**
 * Reads a list newest-first, leaving out items whose folder is excluded, and asks the
 * source for more until at least `wanted` items remain or the source has no more.
 * Returns every remaining item read, in source order.
 */
export async function collectFromFolders<T>(
  fetchItems: (limit: number) => Promise<T[]>,
  folderOf: (item: T) => string,
  wanted: number,
  isExcluded?: (folder: string) => boolean,
): Promise<T[]> {
  let limit = Math.max(1, wanted);
  for (;;) {
    const items = await fetchItems(limit);
    const visible = isExcluded ? items.filter((item) => !isExcluded(folderOf(item))) : items;
    if (visible.length >= wanted || items.length < limit) {
      return visible;
    }
    limit *= 2;
  }
}
