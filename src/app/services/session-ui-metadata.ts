/**
 * Optional generic session metadata contract the bot understands. It is
 * untrusted input: unknown fields and invalid values are ignored, and only
 * recognised fields that pass validation are kept.
 */
export interface SessionUiMetadata {
  /** Short OpenCode session id (`ses_...`) of the chat this session came from. */
  origin?: string;
  /** Whether the session is driven interactively by the bot (default behaviour). */
  interactive?: boolean;
  /** Short display tags; unique, non-empty and without control characters. */
  tags?: string[];
}

export const SESSION_UI_METADATA_KEY = "sessionUi";
export const SESSION_UI_MAX_TAGS = 8;
export const SESSION_UI_MAX_TAG_LENGTH = 32;
export const SESSION_UI_MAX_ORIGIN_LENGTH = 64;

const SESSION_ID_PATTERN = new RegExp(`^ses_[A-Za-z0-9_-]{1,${SESSION_UI_MAX_ORIGIN_LENGTH}}$`);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isValidOrigin(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

function isValidTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= SESSION_UI_MAX_TAG_LENGTH &&
    value.trim().length > 0 &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

function parseTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const tags: string[] = [];
  for (const tag of value) {
    if (tags.length >= SESSION_UI_MAX_TAGS) {
      break;
    }
    if (isValidTag(tag) && !tags.includes(tag)) {
      tags.push(tag);
    }
  }
  return tags.length > 0 ? tags : undefined;
}

/**
 * Reads `metadata.sessionUi`. A missing or non-object metadata/sessionUi is an
 * ordinary session (`null`); a plain object is a session carrying the contract,
 * even when all of its fields are invalid or absent (`{}`).
 */
export function parseSessionUiMetadata(metadata: unknown): SessionUiMetadata | null {
  if (!isPlainObject(metadata)) {
    return null;
  }
  const sessionUi = metadata[SESSION_UI_METADATA_KEY];
  if (!isPlainObject(sessionUi)) {
    return null;
  }

  const parsed: SessionUiMetadata = {};
  if (isValidOrigin(sessionUi.origin)) {
    parsed.origin = sessionUi.origin;
  }
  if (typeof sessionUi.interactive === "boolean") {
    parsed.interactive = sessionUi.interactive;
  }
  const tags = parseTags(sessionUi.tags);
  if (tags) {
    parsed.tags = tags;
  }
  return parsed;
}

/** Keeps the raw metadata and adds the parsed contract hint to a session view. */
export function withSessionUiMetadata<T extends object>(
  session: T,
): T & { sessionUi: SessionUiMetadata | null } {
  const metadata = "metadata" in session ? (session as { metadata?: unknown }).metadata : undefined;
  return { ...session, sessionUi: parseSessionUiMetadata(metadata) };
}
