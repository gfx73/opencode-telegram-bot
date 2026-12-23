import type { Session } from "@opencode-ai/sdk/v2";
import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { formatSessionTitle } from "../formatters/session-title-formatter.js";
import type { ProjectInfo } from "../types/project.js";
import { collectFromPresentFolders, findMissingFolders } from "./folder-presence-service.js";
import {
  isFilteredGlobalProjectGroup,
  loadEligibleGlobalSessions,
} from "./global-project-sessions-service.js";
import { hasProjectFolderFilter, isProjectFolderAllowed } from "./project-folder-filter.js";
import { isVirtualProjectId } from "./session-project-id.js";
import { type SessionUiMetadata, withSessionUiMetadata } from "./session-ui-metadata.js";

export type SessionListItem = {
  id: string;
  title: string;
  directory: string;
  time: { created: number };
  metadata?: unknown;
  sessionUi?: SessionUiMetadata | null;
};

export type SessionPage = {
  sessions: SessionListItem[];
  hasNext: boolean;
  page: number;
};

type SessionListRequest = {
  directory?: string;
  project?: string;
  limit?: number;
  roots: true;
};

function buildSessionListRequest(project: ProjectInfo, limit?: number): SessionListRequest {
  return {
    ...(isVirtualProjectId(project.id) ? { directory: project.worktree } : { project: project.id }),
    ...(limit !== undefined ? { limit } : {}),
    roots: true,
  };
}

function listProjectSessions(project: ProjectInfo, limit?: number) {
  const params = buildSessionListRequest(project, limit) as Parameters<
    typeof opencodeClient.session.list
  >[0];
  return opencodeClient.session.list(params);
}

function toSessionListItem(session: Session): SessionListItem {
  return withSessionUiMetadata(session);
}

export async function loadSessionPage(
  project: ProjectInfo,
  page: number,
  pageSize: number,
): Promise<SessionPage> {
  const start = page * pageSize;
  const end = start + pageSize;
  let sessions: SessionListItem[];
  if (isFilteredGlobalProjectGroup(project)) {
    sessions = (await loadEligibleGlobalSessions(end + 1)).map(toSessionListItem);
  } else {
    const loaded = await collectFromPresentFolders(
      async (limit) => {
        const { data, error } = await listProjectSessions(project, limit);
        if (error || !data) throw error || new Error("No data received from server");
        return data;
      },
      (session) => session.directory,
      end + 1,
      hasProjectFolderFilter() ? (directory) => !isProjectFolderAllowed(directory) : undefined,
    );
    sessions = loaded.map(toSessionListItem);
  }
  const pagedSessions = sessions.slice(start, end);
  const hasNext = sessions.length > end;
  logger.debug(
    `[Sessions] Loaded page=${page + 1}, startIndex=${start}, endExclusive=${end}, pageSize=${pageSize}, items=${pagedSessions.length}, hasNext=${hasNext}`,
  );
  return { sessions: pagedSessions, hasNext, page };
}

export async function searchSessions(
  project: ProjectInfo,
  query: string,
  isCurrent: () => boolean,
): Promise<SessionListItem[]> {
  const needle = query.trim().toLowerCase();
  const matches = (session: Session) =>
    formatSessionTitle(session.title).toLowerCase().includes(needle) ||
    session.id.toLowerCase().includes(needle);
  if (isFilteredGlobalProjectGroup(project)) {
    return (await loadEligibleGlobalSessions(Infinity, isCurrent))
      .filter(matches)
      .map(toSessionListItem);
  }

  const { data, error } = await listProjectSessions(project);
  if (!isCurrent()) return [];
  if (error || !data) throw error || new Error("No data received from server");
  const candidates = data.filter(
    (session) => isProjectFolderAllowed(session.directory) && matches(session),
  );
  const missing = await findMissingFolders(candidates.map((session) => session.directory));
  return candidates.filter((session) => !missing.has(session.directory)).map(toSessionListItem);
}
