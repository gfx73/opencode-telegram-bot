import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { getCurrentProject } from "../stores/settings-store.js";
import type { ProjectInfo } from "../types/project.js";
import { checkFolderPresence } from "./folder-presence-service.js";
import { isProjectFolderAllowed } from "./project-folder-filter.js";
import { loadRecentSessions } from "./recent-sessions-service.js";
import {
  type SessionRunStatus,
  loadSessionStatuses,
} from "./session-status-service.js";
import { loadProjectRootSessions } from "./session-list-service.js";
import { type SessionUiMetadata, parseSessionUiMetadata } from "./session-ui-metadata.js";

export type SessionBrowserScope = "project" | "all";
export type SessionBrowserRowKind = "chat" | "task" | "root_task";
export type SessionBrowserStatus = SessionRunStatus;

export const SESSION_BROWSER_ORPHAN_TAG = "orphan";

export interface SessionBrowserSession {
  id: string;
  title: string;
  directory: string;
  time?: { created?: number; updated?: number } | undefined;
  metadata?: unknown;
  sessionUi: SessionUiMetadata | null;
  parentID?: string | undefined;
  projectID?: string | undefined;
}

export interface SessionBrowserRow {
  session: SessionBrowserSession;
  kind: SessionBrowserRowKind;
  /** 0 for root rows, 1 for tasks grouped directly under their origin chat. */
  depth: number;
  status: SessionBrowserStatus;
  tags: string[];
  readOnly: boolean;
}

export interface SessionBrowserPage {
  scope: SessionBrowserScope;
  page: number;
  pageSize: number;
  hasNext: boolean;
  rows: SessionBrowserRow[];
}

export interface LoadSessionBrowserOptions {
  scope: SessionBrowserScope;
  /** Required for project scope; falls back to the currently selected project. */
  project?: ProjectInfo | null | undefined;
  page: number;
  pageSize: number;
}

type RawRecord = Record<string, unknown>;

interface LoadedItem {
  session: SessionBrowserSession;
  order: number;
}

interface RootEntry {
  kind: "chat" | "root_task";
  item: LoadedItem;
  orphan?: boolean | undefined;
}

function normalizeSession(raw: unknown, order: number): LoadedItem {
  const record = raw as RawRecord;
  const sessionUi =
    record.sessionUi === undefined
      ? parseSessionUiMetadata(record.metadata)
      : ((record.sessionUi as SessionUiMetadata | null | undefined) ?? null);
  return {
    order,
    session: {
      ...(record as unknown as SessionBrowserSession),
      sessionUi,
    },
  };
}

function isRootSession(session: unknown): boolean {
  const parentID = (session as { parentID?: unknown }).parentID;
  return parentID === null || parentID === undefined;
}

function updatedOf(item: LoadedItem): number | null {
  const updated = item.session.time?.updated;
  return typeof updated === "number" ? updated : null;
}

function compareByUpdated(left: LoadedItem, right: LoadedItem): number {
  const leftUpdated = updatedOf(left);
  const rightUpdated = updatedOf(right);
  if (leftUpdated !== null && rightUpdated !== null && leftUpdated !== rightUpdated) {
    return rightUpdated - leftUpdated;
  }
  if (leftUpdated !== null && rightUpdated === null) return -1;
  if (leftUpdated === null && rightUpdated !== null) return 1;
  return left.order - right.order;
}

function tagsOf(session: SessionBrowserSession, orphan = false): string[] {
  const tags = [...(session.sessionUi?.tags ?? [])];
  if (orphan && !tags.includes(SESSION_BROWSER_ORPHAN_TAG)) {
    tags.push(SESSION_BROWSER_ORPHAN_TAG);
  }
  return tags;
}

async function isFolderPresent(
  directory: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cached = cache.get(directory);
  if (cached !== undefined) return cached;
  let present = true;
  try {
    present = (await checkFolderPresence(directory)) !== "missing";
  } catch (error) {
    logger.debug(`[Sessions] Could not check folder presence for ${directory}:`, error);
  }
  cache.set(directory, present);
  return present;
}

async function loadOriginChat(
  originId: string,
  directory: string,
  presenceCache: Map<string, boolean>,
): Promise<SessionBrowserSession | null> {
  try {
    const { data, error } = await opencodeClient.session.get({
      sessionID: originId,
      directory,
    });
    if (error || !data || data.id !== originId || !isRootSession(data)) {
      return null;
    }
    const { session } = normalizeSession(data, 0);
    if (session.sessionUi !== null) {
      return null;
    }
    if (!session.directory?.trim() || !isProjectFolderAllowed(session.directory)) {
      return null;
    }
    if (!(await isFolderPresent(session.directory, presenceCache))) {
      return null;
    }
    return session;
  } catch (error) {
    logger.debug(`[Sessions] Could not load origin chat ${originId}:`, error);
    return null;
  }
}

async function loadRootItems(
  options: LoadSessionBrowserOptions,
  wanted: number,
): Promise<{ items: LoadedItem[]; statusById: Map<string, SessionBrowserStatus> }> {
  const statusById = new Map<string, SessionBrowserStatus>();
  if (options.scope === "project") {
    const project = options.project ?? getCurrentProject();
    if (!project) {
      throw new Error("Project is not selected");
    }
    const sessions = await loadProjectRootSessions(project, wanted);
    return {
      items: sessions
        .filter((session) => isRootSession(session))
        .map((session, index) => normalizeSession(session, index)),
      statusById,
    };
  }

  const recent = await loadRecentSessions(wanted);
  const items: LoadedItem[] = [];
  recent.forEach(({ session, status }) => {
    statusById.set(session.id, status);
    if (!isRootSession(session)) return;
    items.push(normalizeSession(session, items.length));
  });
  return { items, statusById };
}

export async function loadSessionBrowserPage(
  options: LoadSessionBrowserOptions,
): Promise<SessionBrowserPage> {
  const page = Math.max(0, Math.floor(options.page));
  const pageSize = Math.max(1, Math.floor(options.pageSize));
  const start = page * pageSize;
  const end = start + pageSize;
  const wanted = end + 1;

  const { items, statusById } = await loadRootItems(options, wanted);
  const chats: LoadedItem[] = [];
  const tasks: LoadedItem[] = [];
  for (const item of items) {
    if (item.session.sessionUi === null) {
      chats.push(item);
    } else {
      tasks.push(item);
    }
  }

  const chatsById = new Map(chats.map((item) => [item.session.id, item]));
  const missingOrigins = new Map<string, string>();
  for (const task of tasks) {
    const origin = task.session.sessionUi?.origin;
    if (origin && !chatsById.has(origin) && !missingOrigins.has(origin)) {
      missingOrigins.set(origin, task.session.directory);
    }
  }

  const presenceCache = new Map<string, boolean>();
  const fetchedOrigins = new Map<string, LoadedItem>();
  const fetchedEntries = await Promise.all(
    [...missingOrigins].map(async ([origin, directory], index) => ({
      origin,
      session: await loadOriginChat(origin, directory, presenceCache),
      index,
    })),
  );
  let nextOrder = items.length;
  for (const entry of fetchedEntries) {
    if (!entry.session) continue;
    const item = { session: entry.session, order: nextOrder++ };
    chats.push(item);
    chatsById.set(entry.origin, item);
    fetchedOrigins.set(entry.origin, item);
  }

  const nestedByChat = new Map<string, LoadedItem[]>();
  const rootEntries: RootEntry[] = chats.map((item) => ({ kind: "chat", item }));
  for (const task of tasks) {
    const origin = task.session.sessionUi?.origin;
    const originChat = origin ? chatsById.get(origin) : undefined;
    if (originChat) {
      const group = nestedByChat.get(originChat.session.id) ?? [];
      group.push(task);
      nestedByChat.set(originChat.session.id, group);
    } else {
      rootEntries.push({ kind: "root_task", item: task, orphan: Boolean(origin) });
    }
  }
  rootEntries.sort((left, right) => compareByUpdated(left.item, right.item));

  const draftRows: Array<Omit<SessionBrowserRow, "status">> = [];
  for (const entry of rootEntries) {
    const session = entry.item.session;
    if (entry.kind === "chat") {
      draftRows.push({
        session,
        kind: "chat",
        depth: 0,
        tags: tagsOf(session),
        readOnly: false,
      });
      const nested = [...(nestedByChat.get(session.id) ?? [])].sort(compareByUpdated);
      for (const task of nested) {
        draftRows.push({
          session: task.session,
          kind: "task",
          depth: 1,
          tags: tagsOf(task.session),
          readOnly: false,
        });
      }
    } else {
      draftRows.push({
        session,
        kind: "root_task",
        depth: 0,
        tags: tagsOf(session, entry.orphan === true),
        readOnly: false,
      });
    }
  }

  const pageDrafts = draftRows.slice(start, end);
  const hasNext = draftRows.length > end;

  const missingStatuses = pageDrafts
    .filter((row) => !statusById.has(row.session.id))
    .map((row) => ({ id: row.session.id, directory: row.session.directory }));
  const computedStatuses: Map<string, SessionBrowserStatus> =
    missingStatuses.length > 0 ? await loadSessionStatuses(missingStatuses) : new Map();

  const rows: SessionBrowserRow[] = pageDrafts.map((row) => ({
    ...row,
    status:
      statusById.get(row.session.id) ?? computedStatuses.get(row.session.id) ?? "idle",
  }));

  logger.debug(
    `[Sessions] Browser loaded scope=${options.scope}, page=${page + 1}, rows=${rows.length}, hasNext=${hasNext}, fetchedOrigins=${fetchedOrigins.size}`,
  );
  return { scope: options.scope, page, pageSize, hasNext, rows };
}
