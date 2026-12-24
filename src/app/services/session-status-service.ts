import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { loadUnreadReplySessionIds } from "./session-reply-read-service.js";
import { rememberSessionMetadata } from "./session-metadata-cache.js";

export type SessionRunStatus = "question" | "permission" | "running" | "unread" | "idle";

interface SessionLocation {
  id: string;
  directory: string;
  readOnly?: boolean | undefined;
}

type LookupResult<T> = { data?: T | undefined; error?: unknown };

async function safeLookup<T>(request: () => Promise<LookupResult<T>>): Promise<LookupResult<T>> {
  try {
    const result = await request();
    if (!result) {
      return { data: undefined, error: new Error("No response received") };
    }
    return result;
  } catch (error) {
    return { data: undefined, error };
  }
}

export async function resolveSessionParentChain(
  sessionId: string,
  directory: string,
  roots: Set<string>,
): Promise<{ root: string; links: Array<{ child: string; parent: string }> } | null> {
  const seen = new Set<string>();
  const links: Array<{ child: string; parent: string }> = [];
  let id = sessionId;
  while (!roots.has(id) && !seen.has(id)) {
    seen.add(id);
    const { data, error } = await opencodeClient.session.get({ sessionID: id, directory });
    if (error || !data) return null;
    rememberSessionMetadata(data);
    if (!data.parentID) return null;
    links.push({ child: id, parent: data.parentID });
    id = data.parentID;
  }
  return roots.has(id) ? { root: id, links } : null;
}

/**
 * Resolves the run/question/permission/unread state of the given root sessions.
 * A failed lookup counts as "nothing found" for its own part only, so one bad
 * folder never fails the whole list.
 */
export async function loadSessionStatuses(
  sessions: SessionLocation[],
): Promise<Map<string, SessionRunStatus>> {
  const statuses = new Map<string, SessionRunStatus>();
  const readableSessions: SessionLocation[] = [];
  for (const session of sessions) {
    if (session.readOnly) {
      statuses.set(session.id, "idle");
    } else {
      readableSessions.push(session);
    }
  }
  if (readableSessions.length === 0) {
    return statuses;
  }

  const byDirectory = new Map<string, SessionLocation[]>();
  for (const session of readableSessions) {
    const group = byDirectory.get(session.directory) ?? [];
    group.push(session);
    byDirectory.set(session.directory, group);
  }

  // Reply checks run alongside the per-folder lookups: one round trip either way.
  const unreadPass = loadUnreadReplySessionIds(
    readableSessions.map((session) => ({ id: session.id, directory: session.directory })),
  );
  await Promise.all(
    [...byDirectory].map(async ([directory, group]) => {
      const [statusResult, questionResult, permissionResult] = await Promise.all([
        safeLookup(() => opencodeClient.session.status({ directory })),
        safeLookup(() => opencodeClient.question.list({ directory })),
        safeLookup(() => opencodeClient.permission.list({ directory })),
      ]);
      if (statusResult.error || !statusResult.data) {
        logger.warn(
          `[SessionStatus] Failed to load run statuses for ${directory}; showing it without them:`,
          statusResult.error,
        );
      }
      if (questionResult.error || !questionResult.data) {
        logger.warn(
          `[SessionStatus] Failed to load pending questions for ${directory}; showing it without them:`,
          questionResult.error,
        );
      }
      if (permissionResult.error || !permissionResult.data) {
        logger.warn(
          `[SessionStatus] Failed to load pending permissions for ${directory}; showing it without them:`,
          permissionResult.error,
        );
      }

      const roots = new Set(group.map((session) => session.id));
      // A subagent's pending request marks the root it runs under.
      const questions = new Set<string>();
      for (const request of questionResult.data ?? []) {
        const chain = await resolveSessionParentChain(request.sessionID, directory, roots);
        if (chain) questions.add(chain.root);
      }
      const permissions = new Set<string>();
      for (const request of permissionResult.data ?? []) {
        const chain = await resolveSessionParentChain(request.sessionID, directory, roots);
        if (chain) permissions.add(chain.root);
      }
      for (const session of group) {
        const run = statusResult.data?.[session.id]?.type;
        statuses.set(
          session.id,
          questions.has(session.id)
            ? "question"
            : permissions.has(session.id)
              ? "permission"
              : run === "busy" || run === "retry"
                ? "running"
                : "idle",
        );
      }
    }),
  );
  // A session that is busy, waiting on an answer or a permission keeps its own symbol; the unread
  // mark only takes the place of ordinary idle.
  const unread = await unreadPass;
  for (const sessionId of unread) {
    if (statuses.get(sessionId) === "idle") {
      statuses.set(sessionId, "unread");
    }
  }
  return statuses;
}
