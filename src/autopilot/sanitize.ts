/**
 * Defense-in-depth sanitization and compact formatting for job journal content.
 *
 * The Python runner already sanitizes journal files; the bot re-applies the
 * same rules so a corrupted, legacy, or hand-crafted job file can never leak
 * secrets, control characters, or oversized text into Telegram or logs.
 */
import {
  DEFAULT_NOTIFY_MODE,
  MAX_HEADER_LINE_LENGTH,
  MAX_LOG_LINES,
  MAX_LOG_LINE_LENGTH,
  MAX_TEXT_CHARS,
  MAX_TOOL_LINE_LENGTH,
  NOTIFY_MODES,
  type NotifyMode,
} from "./types.js";

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const TOKEN_PATTERNS: readonly RegExp[] = [
  // Telegram BotFather tokens.
  /\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g,
  // GitHub tokens.
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // OpenAI-style API keys.
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
];

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const SECRET_KV_PATTERN =
  /(["']?)([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|CHAT[_-]?ID)|authorization)(["']?\s*[=:]\s*)(["']?)([^\s,;"']+)/gi;

const PHASE_LABELS: Record<string, string> = {
  queued: "Queued",
  worktree_created: "Worktree ready",
  agent_running: "Agent working",
  agent_finished: "Agent finished",
  pr_opened: "Draft PR opened",
  noop: "No changes",
  blocked: "Blocked",
  failed: "Failed",
  timeout: "Timed out",
  dry_run: "Dry run",
  issue_created: "Issue created",
};

const PHASE_EMOJI: Record<string, string> = {
  queued: "⏳",
  worktree_created: "🌿",
  agent_running: "🤖",
  agent_finished: "✅",
  pr_opened: "✅",
  noop: "⚪",
  blocked: "⛔",
  failed: "❌",
  timeout: "⏰",
  dry_run: "🧪",
  issue_created: "📝",
};

const registeredSecrets = new Set<string>();
const MIN_REGISTERED_SECRET_LENGTH = 4;

export class NotifyModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotifyModeError";
  }
}

export interface SanitizeOptions {
  /** Maximum Unicode code point length; `null`/`undefined` keeps the default cap. */
  maxLength?: number | null | undefined;
  secrets?: Iterable<string> | undefined;
  /** Keep spacing/newlines for streamed block text and deltas. */
  preserveWhitespace?: boolean | undefined;
}

/** Register a runtime secret (bot token, chat id, server password) for redaction. */
export function registerAutopilotSecret(secret: unknown): void {
  if (typeof secret !== "string") {
    return;
  }
  const value = secret.trim();
  if (value.length >= MIN_REGISTERED_SECRET_LENGTH) {
    registeredSecrets.add(value);
  }
}

export function registerAutopilotSecrets(secrets: Iterable<unknown>): void {
  for (const secret of secrets) {
    registerAutopilotSecret(secret);
  }
}

export function getRegisteredAutopilotSecrets(): string[] {
  return [...registeredSecrets];
}

export function clearRegisteredAutopilotSecretsForTests(): void {
  registeredSecrets.clear();
}

function collectSecrets(extra?: Iterable<string>): string[] {
  const result: string[] = [];
  for (const secret of registeredSecrets) {
    if (secret) result.push(secret);
  }
  if (extra) {
    for (const secret of extra) {
      if (typeof secret === "string" && secret) result.push(secret);
    }
  }
  return result;
}

function truncate(value: string, maxLength: number | null | undefined): string {
  if (maxLength === null || maxLength === undefined || maxLength < 0) {
    return value;
  }
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 1) {
    return value.slice(0, Math.max(0, maxLength));
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Strip control characters/ANSI, redact likely secrets, normalize whitespace,
 * and optionally truncate.
 */
export function sanitizeText(text: unknown, options: SanitizeOptions = {}): string {
  let value = text === null || text === undefined ? "" : String(text);
  value = value.replace(ANSI_PATTERN, "");
  value = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  value = value.replace(CONTROL_PATTERN, "").replace(/\t/g, " ");
  for (const secret of collectSecrets(options.secrets)) {
    if (secret) {
      value = value.split(secret).join("[redacted]");
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    value = value.replace(pattern, "[redacted]");
  }
  value = value.replace(BEARER_PATTERN, "Bearer [redacted]");
  value = value.replace(
    SECRET_KV_PATTERN,
    (_match, quote1: string, key: string, sep: string, quote2: string) =>
      `${quote1}${key}${sep}${quote2}[redacted]`,
  );

  const maxLength = options.maxLength === undefined ? MAX_TEXT_CHARS : options.maxLength;
  if (options.preserveWhitespace) {
    return truncate(value, maxLength);
  }

  value = value.replace(/[ \u00a0]+/g, " ");
  value = value.replace(/ *\n */g, "\n");
  value = value.replace(/\n{3,}/g, "\n\n").trim();
  return truncate(value, maxLength);
}

export function sanitizeTextWithSecrets(
  text: unknown,
  secrets: readonly string[],
  maxLength: number | null = MAX_TEXT_CHARS,
): string {
  return sanitizeText(text, { maxLength, secrets });
}

export function shortTitle(text: unknown, maxLength = 60): string {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cleaned = sanitizeText(line, { maxLength });
    if (cleaned) {
      return cleaned;
    }
  }
  return "Autopilot task";
}

export function formatElapsed(seconds: unknown): string {
  let total = 0;
  if (typeof seconds === "number" && Number.isFinite(seconds)) {
    total = Math.max(0, Math.round(seconds));
  } else if (typeof seconds === "string" && seconds.trim()) {
    const parsed = Number(seconds);
    if (Number.isFinite(parsed)) {
      total = Math.max(0, Math.round(parsed));
    }
  }
  if (total < 60) {
    return `${total}s`;
  }
  const minutes = Math.floor(total / 60);
  const sec = total % 60;
  if (minutes < 60) {
    return `${minutes}m ${String(sec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${String(remainingMinutes).padStart(2, "0")}m`;
}

export function phaseLabel(phase: unknown): string {
  const value = String(phase ?? "working");
  const known = PHASE_LABELS[value];
  if (known) {
    return known;
  }
  const words = value.replace(/_/g, " ").trim();
  if (!words) {
    return "Working";
  }
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function phaseEmoji(phase: unknown): string {
  return PHASE_EMOJI[String(phase ?? "")] ?? "•";
}

export function normalizeNotifyMode(
  value: unknown,
  fallback: NotifyMode = DEFAULT_NOTIFY_MODE,
): NotifyMode {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new NotifyModeError(
      `invalid notify mode ${String(value)}; use one of ${NOTIFY_MODES.join(", ")}`,
    );
  }
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return fallback;
  }
  if ((NOTIFY_MODES as readonly string[]).includes(trimmed)) {
    return trimmed as NotifyMode;
  }
  throw new NotifyModeError(
    `unknown notify mode "${value}"; use one of ${NOTIFY_MODES.join(", ")}`,
  );
}

/** Job files fall back to the configured default on missing/invalid presets. */
export function resolveJobNotifyMode(value: unknown, fallback: NotifyMode): NotifyMode {
  try {
    return normalizeNotifyMode(value, fallback);
  } catch {
    return fallback;
  }
}

export function isNotifyMode(value: unknown): value is NotifyMode {
  return typeof value === "string" && (NOTIFY_MODES as readonly string[]).includes(value);
}

export function sanitizeLogTail(
  lines: Iterable<unknown>,
  options: {
    limit?: number | undefined;
    maxLength?: number | undefined;
    secrets?: Iterable<string> | undefined;
  } = {},
): string[] {
  const limit = Math.max(0, Math.floor(options.limit ?? MAX_LOG_LINES));
  const maxLength = Math.max(1, Math.floor(options.maxLength ?? MAX_LOG_LINE_LENGTH));
  const result: string[] = [];
  for (const line of lines) {
    const cleaned = sanitizeText(line, { maxLength, secrets: options.secrets });
    if (cleaned && !result.includes(cleaned)) {
      result.push(cleaned);
    }
  }
  return result.slice(-limit);
}

export function formatToolGroup(
  lines: Iterable<string>,
  options: {
    maxLength?: number | undefined;
    secrets?: Iterable<string> | undefined;
  } = {},
): string {
  const maxLength = Math.max(1, Math.floor(options.maxLength ?? MAX_TEXT_CHARS));
  const cleaned: string[] = [];
  for (const raw of lines) {
    const line = sanitizeText(raw, {
      maxLength: MAX_TOOL_LINE_LENGTH,
      secrets: options.secrets,
    });
    if (line) {
      cleaned.push(line);
    }
  }
  if (cleaned.length === 0) {
    return "";
  }
  const joined = cleaned.join("\n");
  if (joined.length <= maxLength) {
    return joined;
  }
  const budget = Math.max(0, maxLength - 2); // room for leading "…\n"
  const kept: string[] = [];
  let total = 0;
  for (let index = cleaned.length - 1; index >= 0; index -= 1) {
    const line = cleaned[index];
    if (line === undefined) continue;
    const addition = line.length + (kept.length > 0 ? 1 : 0);
    if (total + addition > budget) {
      break;
    }
    kept.push(line);
    total += addition;
  }
  if (kept.length === 0) {
    const last = cleaned[cleaned.length - 1] ?? "";
    return sanitizeText(last, { maxLength, secrets: options.secrets });
  }
  kept.reverse();
  return `…\n${kept.join("\n")}`;
}

export function sanitizeToolLine(raw: unknown, secrets?: Iterable<string>): string {
  return sanitizeText(raw, { maxLength: MAX_TOOL_LINE_LENGTH, secrets });
}

export function sanitizeHeaderLine(raw: unknown, secrets?: Iterable<string>): string {
  return sanitizeText(raw, { maxLength: MAX_HEADER_LINE_LENGTH, secrets });
}
