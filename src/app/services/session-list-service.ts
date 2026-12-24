import type { Session } from "@opencode-ai/sdk/v2";
import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { formatSessionTitle } from "../formatters/session-title-formatter.js";
import type { ProjectInfo } from "../types/project.js";
import {
  collectFromFolders,
  isSessionReadOnly,
  type FolderPresenceCache,
} from "./folder-presence-service.js";
import {
  isFilteredGlobalProjectGroup,
  loadEligibleGlobalSessions,
} from "./global-project-sessions-service.js";
import { rememberSessionMetadata } from "./session-metadata-cache.js";
import { hasProjectFolderFilter, isProjectFolderAllowed } from "./project-folder-filter.js";
import { isVirtualProjectId } from "./session-project-id.js";
import { type SessionUiMetadata, withSessionUiMetadata } from "./session-ui-metadata.js";

export type SessionListItem = {
  id: string;
  title: string;
  directory: string;
  time: { created: number; updated?: number };
  metadata?: unknown;
  sessionUi?: SessionUiMetadata | null;
  readOnly: boolean;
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

async function toSessionListItems(
  sessions: Session[],
  cache: FolderPresenceCache,
): Promise<SessionListItem[]> {
  return Promise.all(
    sessions.map(async (session) => {
      rememberSessionMetadata(session);
      return {
        ...withSessionUiMetadata(session),
        readOnly: await isSessionReadOnly(session, cache),
      };
    }),
  );
}

export async function loadProjectRootSessions(
  project: ProjectInfo,
  wanted: number,
  cache: FolderPresenceCache = new Map(),
): Promise<SessionListItem[]> {
  if (isFilteredGlobalProjectGroup(project)) {
    return toSessionListItems(await loadEligibleGlobalSessions(wanted), cache);
  }
  const loaded = await collectFromFolders(
    async (limit) => {
      const { data, error } = await listProjectSessions(project, limit);
      if (error || !data) throw error || new Error("No data received from server");
      return data;
    },
    (session) => session.directory,
    wanted,
    hasProjectFolderFilter() ? (directory) => !isProjectFolderAllowed(directory) : undefined,
  );
  return toSessionListItems(loaded, cache);
}

export async function loadSessionPage(
  project: ProjectInfo,
  page: number,
  pageSize: number,
): Promise<SessionPage> {
  const start = page * pageSize;
  const end = start + pageSize;
  const sessions = await loadProjectRootSessions(project, end + 1);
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
  const cache: FolderPresenceCache = new Map();
  if (isFilteredGlobalProjectGroup(project)) {
    return toSessionListItems(
      (await loadEligibleGlobalSessions(Infinity, isCurrent)).filter(matches),
      cache,
    );
  }

  const { data, error } = await listProjectSessions(project);
  if (!isCurrent()) return [];
  if (error || !data) throw error || new Error("No data received from server");
  const candidates = data.filter(
    (session) => isProjectFolderAllowed(session.directory) && matches(session),
  );
  return toSessionListItems(candidates, cache);
}
