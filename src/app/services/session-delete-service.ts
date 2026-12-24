/**
 * Owner-confirmed session deletion: callback data and pending confirmation
 * tokens.
 *
 * `callback_data` stays within Telegram's 64-byte limit: the browser delete
 * entry carries only the short menu revision, the picker's row buttons carry a
 * revision and row index, and confirmation buttons carry a single-use UUID token.
 */
import { randomUUID } from "node:crypto";
import { isOpencodeNotFoundError } from "../../utils/opencode-error.js";

export const SESSION_DELETE_CALLBACK_PREFIX = "sdel:";
const SESSION_DELETE_PICK_PREFIX = `${SESSION_DELETE_CALLBACK_PREFIX}pick:`;
const SESSION_DELETE_CLOSE_PREFIX = `${SESSION_DELETE_CALLBACK_PREFIX}close:`;
const SESSION_DELETE_ASK_PREFIX = `${SESSION_DELETE_CALLBACK_PREFIX}ask:`;
const SESSION_DELETE_CONFIRM_PREFIX = `${SESSION_DELETE_CALLBACK_PREFIX}ok:`;
const SESSION_DELETE_CANCEL_PREFIX = `${SESSION_DELETE_CALLBACK_PREFIX}no:`;

export const SESSION_DELETE_CONFIRMATION_TTL_MS = 120_000;
export const SESSION_DELETE_REVISION_PATTERN = /^[0-9a-f]{12}$/;
const SESSION_DELETE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_DELETE_INDEX_PATTERN = /^\d{1,6}$/;

export type SessionDeleteMenuKind = "session" | "session-search" | "recent";

export type ParsedSessionDeleteCallback =
  | { action: "pick"; revision: string }
  | { action: "close"; revision: string }
  | { action: "ask"; revision: string; index: number }
  | { action: "confirm"; token: string }
  | { action: "cancel"; token: string };

export function sessionDeletePickCallbackData(revision: string): string {
  return `${SESSION_DELETE_PICK_PREFIX}${revision}`;
}

export function sessionDeleteCloseCallbackData(revision: string): string {
  return `${SESSION_DELETE_CLOSE_PREFIX}${revision}`;
}

export function sessionDeleteAskCallbackData(revision: string, index: number): string {
  return `${SESSION_DELETE_ASK_PREFIX}${revision}:${index}`;
}

export function sessionDeleteConfirmCallbackData(token: string): string {
  return `${SESSION_DELETE_CONFIRM_PREFIX}${token}`;
}

export function sessionDeleteCancelCallbackData(token: string): string {
  return `${SESSION_DELETE_CANCEL_PREFIX}${token}`;
}

export function parseSessionDeleteCallback(
  data: string | undefined,
): ParsedSessionDeleteCallback | null {
  if (!data || !data.startsWith(SESSION_DELETE_CALLBACK_PREFIX)) {
    return null;
  }
  if (data.startsWith(SESSION_DELETE_PICK_PREFIX)) {
    const revision = data.slice(SESSION_DELETE_PICK_PREFIX.length);
    return SESSION_DELETE_REVISION_PATTERN.test(revision) ? { action: "pick", revision } : null;
  }
  if (data.startsWith(SESSION_DELETE_CLOSE_PREFIX)) {
    const revision = data.slice(SESSION_DELETE_CLOSE_PREFIX.length);
    return SESSION_DELETE_REVISION_PATTERN.test(revision) ? { action: "close", revision } : null;
  }
  if (data.startsWith(SESSION_DELETE_ASK_PREFIX)) {
    const payload = data.slice(SESSION_DELETE_ASK_PREFIX.length);
    const separator = payload.indexOf(":");
    if (separator <= 0) return null;
    const revision = payload.slice(0, separator);
    const rawIndex = payload.slice(separator + 1);
    if (
      !SESSION_DELETE_REVISION_PATTERN.test(revision) ||
      !SESSION_DELETE_INDEX_PATTERN.test(rawIndex)
    ) {
      return null;
    }
    const index = Number.parseInt(rawIndex, 10);
    return Number.isSafeInteger(index) && index >= 0
      ? { action: "ask", revision, index }
      : null;
  }
  if (data.startsWith(SESSION_DELETE_CONFIRM_PREFIX)) {
    const token = data.slice(SESSION_DELETE_CONFIRM_PREFIX.length);
    return SESSION_DELETE_TOKEN_PATTERN.test(token) ? { action: "confirm", token } : null;
  }
  if (data.startsWith(SESSION_DELETE_CANCEL_PREFIX)) {
    const token = data.slice(SESSION_DELETE_CANCEL_PREFIX.length);
    return SESSION_DELETE_TOKEN_PATTERN.test(token) ? { action: "cancel", token } : null;
  }
  return null;
}

export type SessionDeleteConfirmationState =
  | "pending"
  | "processing"
  | "confirmed"
  | "cancelled"
  | "expired"
  | "superseded";

export interface SessionDeletePendingConfirmation {
  token: string;
  chatId: number;
  userId: number;
  menuKind: SessionDeleteMenuKind;
  menuMessageId: number;
  confirmMessageId?: number | undefined;
  revision: string;
  sessionId: string;
  directory: string;
  title: string;
  createdAt: number;
  expiresAt: number;
  state: SessionDeleteConfirmationState;
}

export interface CreateSessionDeleteConfirmationInput {
  chatId: number;
  userId: number;
  menuKind: SessionDeleteMenuKind;
  menuMessageId: number;
  revision: string;
  sessionId: string;
  directory: string;
  title: string;
}

export type SessionDeleteClaimFailureReason =
  | "unknown"
  | "foreign"
  | "used"
  | "expired"
  | "inactive";

export type SessionDeleteClaimResult =
  | { ok: true; pending: SessionDeletePendingConfirmation }
  | { ok: false; reason: SessionDeleteClaimFailureReason };

export interface SessionDeleteConfirmationStoreOptions {
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  tokenFactory?: (() => string) | undefined;
}

/**
 * In-memory pending confirmation tokens scoped to chat + user + confirmation
 * message, single-use, with expiry. One pending confirmation exists per open
 * menu message; issuing a new one supersedes the previous token.
 */
export class SessionDeleteConfirmationStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly tokenFactory: () => string;
  private readonly pending = new Map<string, SessionDeletePendingConfirmation>();

  constructor(options: SessionDeleteConfirmationStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? SESSION_DELETE_CONFIRMATION_TTL_MS;
    this.tokenFactory = options.tokenFactory ?? randomUUID;
  }

  create(input: CreateSessionDeleteConfirmationInput): SessionDeletePendingConfirmation {
    const now = this.now();
    for (const existing of this.pending.values()) {
      if (
        (existing.state === "pending" || existing.state === "processing") &&
        existing.chatId === input.chatId &&
        existing.menuMessageId === input.menuMessageId
      ) {
        existing.state = "superseded";
      }
      if (existing.state === "pending" && now >= existing.expiresAt) {
        existing.state = "expired";
      }
    }
    let token = this.tokenFactory();
    for (let attempt = 0; attempt < 5 && this.pending.has(token); attempt += 1) {
      token = this.tokenFactory();
    }
    const pending: SessionDeletePendingConfirmation = {
      token,
      chatId: input.chatId,
      userId: input.userId,
      menuKind: input.menuKind,
      menuMessageId: input.menuMessageId,
      revision: input.revision,
      sessionId: input.sessionId,
      directory: input.directory,
      title: input.title,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      state: "pending",
    };
    this.pending.set(token, pending);
    this.prune(now);
    return pending;
  }

  get(token: string): SessionDeletePendingConfirmation | undefined {
    return this.pending.get(token);
  }

  claim(
    token: string,
    action: "confirm" | "cancel",
    context: { chatId: number; userId: number; messageId?: number | undefined },
  ): SessionDeleteClaimResult {
    const pending = this.pending.get(token);
    if (!pending) return { ok: false, reason: "unknown" };
    if (pending.chatId !== context.chatId || pending.userId !== context.userId) {
      return { ok: false, reason: "foreign" };
    }
    if (
      context.messageId !== undefined &&
      pending.confirmMessageId !== undefined &&
      context.messageId !== pending.confirmMessageId
    ) {
      return { ok: false, reason: "inactive" };
    }
    const now = this.now();
    if (pending.state === "pending" && now >= pending.expiresAt) {
      pending.state = "expired";
    }
    if (pending.state === "expired") return { ok: false, reason: "expired" };
    if (pending.state !== "pending") return { ok: false, reason: "used" };
    pending.state = action === "confirm" ? "processing" : "cancelled";
    return { ok: true, pending };
  }

  /** Return a processing confirmation to pending after a retryable refusal. */
  release(token: string): void {
    const pending = this.pending.get(token);
    if (pending?.state === "processing") {
      pending.state = "pending";
    }
  }

  complete(
    token: string,
    state: "confirmed" | "cancelled" | "expired" | "superseded",
  ): void {
    const pending = this.pending.get(token);
    if (pending) {
      pending.state = state;
    }
  }

  clear(): void {
    this.pending.clear();
  }

  size(): number {
    return this.pending.size;
  }

  private prune(now: number): void {
    if (this.pending.size <= 200) return;
    for (const [token, pending] of this.pending) {
      if (pending.state !== "pending" || now >= pending.expiresAt) {
        this.pending.delete(token);
      }
      if (this.pending.size <= 100) break;
    }
  }
}

export const sessionDeleteConfirmations = new SessionDeleteConfirmationStore();

export function resetSessionDeleteConfirmationsForTests(): void {
  sessionDeleteConfirmations.clear();
}

export function isSessionNotFoundError(error: unknown): boolean {
  if (!error) return false;
  if (isOpencodeNotFoundError(error)) return true;
  if (typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    status?: unknown;
    data?: { status?: unknown } | undefined;
    cause?: { status?: unknown } | undefined;
  };
  if (record.name === "NotFoundError" || record.name === "SessionNotFoundError") {
    return true;
  }
  return record.status === 404 || record.data?.status === 404 || record.cause?.status === 404;
}
