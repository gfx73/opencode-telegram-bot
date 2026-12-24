import { parseSessionUiMetadata, type SessionUiMetadata } from "./session-ui-metadata.js";

export interface SessionMetadataInput {
  id?: unknown;
  metadata?: unknown;
  parentID?: unknown;
  sessionUi?: unknown;
}

interface SessionMetadataEntry {
  sessionUi: SessionUiMetadata | null;
  parentID: string | null;
}

const metadataBySessionId = new Map<string, SessionMetadataEntry>();

function normalizeSessionId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const id = value.trim();
  return id.length > 0 ? id : null;
}

function normalizeParentId(value: unknown): string | null {
  const id = normalizeSessionId(value);
  return id;
}

function parseInputMetadata(input: SessionMetadataInput): SessionUiMetadata | null {
  if ("metadata" in input && input.metadata !== undefined) {
    return parseSessionUiMetadata(input.metadata);
  }
  if ("sessionUi" in input && input.sessionUi !== undefined) {
    return parseSessionUiMetadata({ sessionUi: input.sessionUi });
  }
  return null;
}

/**
 * Remembers a session's parsed `sessionUi` metadata and optional parent link.
 * Missing metadata overwrites the previous entry as an ordinary interactive
 * session. An omitted/undefined `parentID` keeps a previously known parent;
 * `null` or an empty value clears it.
 */
export function rememberSessionMetadata(session: SessionMetadataInput | null | undefined): void {
  if (!session) {
    return;
  }
  const id = normalizeSessionId(session.id);
  if (!id) {
    return;
  }

  const existingParentId = metadataBySessionId.get(id)?.parentID ?? null;
  const hasParentId = "parentID" in session && session.parentID !== undefined;
  const parentID = hasParentId ? normalizeParentId(session.parentID) : undefined;
  metadataBySessionId.set(id, {
    sessionUi: parseInputMetadata(session),
    parentID: parentID === undefined ? existingParentId : parentID,
  });
}

/** Remembers metadata for a session id directly, preserving an omitted parent link. */
export function rememberSessionMetadataById(
  sessionId: unknown,
  metadata: unknown,
  parentID?: unknown,
): void {
  rememberSessionMetadata({
    id: sessionId,
    metadata,
    ...(parentID === undefined ? {} : { parentID }),
  });
}

/**
 * Whether events and notifications for this session should be suppressed.
 *
 * A session is non-interactive when its own `sessionUi.interactive === false`
 * or any cached ancestor in its parent chain is non-interactive. Missing,
 * invalid or untrusted metadata defaults to interactive. For safety, an
 * explicit `interactive: true` on a child never overrides a non-interactive
 * ancestor. Unknown sessions are interactive.
 */
export function isSessionNonInteractive(sessionId: unknown): boolean {
  let current = normalizeSessionId(sessionId);
  if (!current) {
    return false;
  }

  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const entry = metadataBySessionId.get(current);
    if (!entry) {
      return false;
    }
    if (entry.sessionUi?.interactive === false) {
      return true;
    }
    current = entry.parentID;
  }

  return false;
}

/** Forgets one cached session, for example after session.deleted. */
export function forgetSessionMetadata(sessionId: unknown): void {
  const id = normalizeSessionId(sessionId);
  if (id) {
    metadataBySessionId.delete(id);
  }
}

/** Clears the whole cache (tests and resets). */
export function clearSessionMetadataCache(): void {
  metadataBySessionId.clear();
}

export const __resetSessionMetadataCacheForTests = clearSessionMetadataCache;
