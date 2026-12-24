import type { GlobalSession } from "@opencode-ai/sdk/v2";
import { opencodeClient } from "../../opencode/client.js";
import { getCurrentSession } from "../stores/settings-store.js";
import { checkFolderPresence, collectFromPresentFolders } from "./folder-presence-service.js";
import { getLegacyProjectFolderExclusion, isProjectFolderAllowed } from "./project-folder-filter.js";
import {
  type SessionRunStatus,
  loadSessionStatuses,
} from "./session-status-service.js";
import {
  type SessionUiMetadata,
  withSessionUiMetadata,
} from "./session-ui-metadata.js";

export type RecentStatus = SessionRunStatus;
export type RecentSessionInfo = Pick<GlobalSession, "id" | "directory" | "title" | "time"> & {
  metadata?: unknown;
  sessionUi?: SessionUiMetadata | null;
};
export type RecentSession = { session: RecentSessionInfo; status: RecentStatus };

export { resolveSessionParentChain } from "./session-status-service.js";

async function loadGlobalSessions(limit: number): Promise<GlobalSession[]> {
  const { data, error } = await opencodeClient.experimental.session.list({ roots: true, limit });
  if (error || !data) throw error || new Error("No sessions received from OpenCode");
  return data;
}

/** The sessions /recent lists at this moment, newest first, without their statuses. */
export async function loadRecentSessionInfos(limit: number): Promise<RecentSessionInfo[]> {
  const legacyExcluded = getLegacyProjectFolderExclusion();
  const isExcluded = (directory: string) =>
    !isProjectFolderAllowed(directory) || legacyExcluded?.(directory) === true;
  const sessions: RecentSessionInfo[] = (
    await collectFromPresentFolders(loadGlobalSessions, (session) => session.directory, limit, isExcluded)
  ).slice(0, limit);
  const attached = getCurrentSession();
  if (attached && !sessions.some((session) => session.id === attached.id) && sessions.length > 0) {
    const { data, error } = await opencodeClient.session.get({
      sessionID: attached.id,
      directory: attached.directory,
    });
    if (
      !error &&
      data &&
      !data.parentID &&
      !isExcluded(data.directory) &&
      (await checkFolderPresence(data.directory)) !== "missing"
    ) {
      sessions.splice(limit - 1, 1, data);
    }
  }
  sessions.sort((a, b) => b.time.updated - a.time.updated);
  return sessions.map((session) => withSessionUiMetadata(session));
}

/** The folders /recent lists at this moment, for callers that only need its project names. */
export async function loadRecentSessionDirectories(limit: number): Promise<string[]> {
  const sessions = await loadRecentSessionInfos(limit);
  return [...new Set(sessions.map((session) => session.directory))];
}

export async function loadRecentSessions(limit: number): Promise<RecentSession[]> {
  const sessions = await loadRecentSessionInfos(limit);
  const statuses = await loadSessionStatuses(sessions);
  return sessions.map((session) => ({ session, status: statuses.get(session.id) ?? "idle" }));
}
