/**
 * Per-job Telegram renderer for Autopilot job journal events.
 *
 * Reuses upstream Telegram delivery primitives (`sendRenderedBotPart`,
 * `editRenderedBotPart`, markdown/entity handling, progressive throttle and
 * rate-limit retry) while implementing the job presets:
 * full, compact, slim, and off.
 */
import { createHash } from "node:crypto";
import type { Api, RawApi } from "grammy";
import type { MessageEntity } from "grammy/types";
import { editRenderedBotPart, sendRenderedBotPart } from "../bot/messages/telegram-text.js";
import {
  isTelegramBadRequestError,
  isTelegramEntityUrlError,
  isTelegramMarkdownParseError,
} from "../bot/messages/send-with-markdown-fallback.js";
import { PLAIN_MAX_PART_CHARS } from "../bot/render/limits.js";
import type { TelegramRenderedPart } from "../bot/render/types.js";
import { resolveProgressiveThrottleMs } from "../bot/streaming/stream-throttle.js";
import { logger } from "../utils/logger.js";
import { withTelegramRateLimitRetry } from "../utils/telegram-rate-limit-retry.js";
import {
  FINAL_ANSWER_MAX_LENGTH,
  MAX_FINAL_ERROR_LENGTH,
  MAX_FINAL_SUMMARY_LENGTH,
  MAX_FINAL_URL_LENGTH,
  MAX_HEADER_LINE_LENGTH,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  MAX_TOOL_GROUP_CHARS,
  TEXT_EVENT_MAX_LENGTH,
  type JobDeliveryState,
  type JobFinalData,
  type JobJournalEvent,
  type JobRecord,
  type NotifyMode,
  type PersistedBlockState,
  type PersistedJobRenderState,
  type PersistedSubagentState,
  type PersistedToolGroupState,
} from "./types.js";
import {
  formatElapsed,
  formatToolGroup,
  phaseEmoji,
  phaseLabel,
  sanitizeLogTail,
  sanitizeText,
  sanitizeToolLine,
  shortTitle,
} from "./sanitize.js";

export interface JobRendererApiOptions {
  disable_notification?: boolean | undefined;
  entities?: MessageEntity[] | undefined;
  [key: string]: unknown;
}

export interface JobRendererApi {
  sendMessage(
    chatId: number,
    text: string,
    options?: JobRendererApiOptions,
  ): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    options?: JobRendererApiOptions,
  ): Promise<unknown>;
}

type UpstreamSendApi = Pick<Api<RawApi>, "sendMessage" | "sendRichMessage">;
type UpstreamEditApi = Pick<Api<RawApi>, "editMessageText">;
type UpstreamSendOptions = NonNullable<
  Parameters<typeof sendRenderedBotPart>[0]["options"]
>;
type UpstreamEditOptions = NonNullable<
  Parameters<typeof editRenderedBotPart>[0]["options"]
>;

const REASONING_KEEP_CHARS = MAX_TEXT_CHARS * 2;
const TEXT_KEEP_CHARS = TEXT_EVENT_MAX_LENGTH + 512;

interface MessageRuntime {
  lastEditAt: number | undefined;
  dirty: boolean;
}

function emptyRenderState(nowMs: number, startedAtMs: number | undefined): PersistedJobRenderState {
  return {
    blocks: {},
    activeBlockByStream: {},
    toolGroups: {},
    activeToolStreamKey: null,
    subagents: {},
    lastRootText: "",
    lastActivityTs: nowMs,
    startedAtMs,
  };
}

function cloneRenderState(
  raw: PersistedJobRenderState | undefined,
  nowMs: number,
  fallbackStartedAtMs: number | undefined,
): PersistedJobRenderState {
  if (!raw || typeof raw !== "object") {
    return emptyRenderState(nowMs, fallbackStartedAtMs);
  }
  const blocks: Record<string, PersistedBlockState> = {};
  if (raw.blocks && typeof raw.blocks === "object") {
    for (const [key, value] of Object.entries(raw.blocks)) {
      if (!value || typeof value !== "object") continue;
      if (value.kind !== "text" && value.kind !== "reasoning") continue;
      if (typeof value.blockId !== "string" || typeof value.streamKey !== "string") continue;
      blocks[key] = {
        kind: value.kind,
        blockId: value.blockId,
        streamKey: value.streamKey,
        text: typeof value.text === "string" ? value.text : "",
        messageKey:
          typeof value.messageKey === "string"
            ? value.messageKey
            : `${value.kind}:${value.blockId}`,
        ended: value.ended === true,
        plainFallback: value.plainFallback === true ? true : undefined,
      };
    }
  }
  const toolGroups: Record<string, PersistedToolGroupState> = {};
  if (raw.toolGroups && typeof raw.toolGroups === "object") {
    for (const [key, value] of Object.entries(raw.toolGroups)) {
      if (!value || typeof value !== "object" || typeof value.streamKey !== "string") continue;
      if (!Array.isArray(value.entries)) continue;
      toolGroups[key] = {
        streamKey: value.streamKey,
        messageKey: typeof value.messageKey === "string" ? value.messageKey : key,
        entries: value.entries
          .filter(
            (entry): entry is { key: string; line: string } =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { key?: unknown }).key === "string" &&
              typeof (entry as { line?: unknown }).line === "string",
          )
          .map((entry) => ({ key: entry.key, line: entry.line })),
        state: typeof value.state === "string" ? value.state : "completed",
        open: value.open === true,
      };
    }
  }
  const subagents: Record<string, PersistedSubagentState> = {};
  if (raw.subagents && typeof raw.subagents === "object") {
    for (const [key, value] of Object.entries(raw.subagents)) {
      if (!value || typeof value !== "object" || typeof value.subagentId !== "string") continue;
      subagents[key] = {
        subagentId: value.subagentId,
        label: typeof value.label === "string" ? value.label : value.subagentId,
        description: typeof value.description === "string" ? value.description : "",
        agent: typeof value.agent === "string" ? value.agent : undefined,
        model: typeof value.model === "string" ? value.model : undefined,
        parentSessionId:
          typeof value.parentSessionId === "string" ? value.parentSessionId : undefined,
        rootSessionId: typeof value.rootSessionId === "string" ? value.rootSessionId : undefined,
        depth: typeof value.depth === "number" && Number.isFinite(value.depth) ? value.depth : undefined,
        status:
          value.status === "completed" ||
          value.status === "error" ||
          value.status === "interrupted"
            ? value.status
            : "running",
        error: typeof value.error === "string" ? value.error : undefined,
        elapsedSeconds:
          typeof value.elapsedSeconds === "number" && Number.isFinite(value.elapsedSeconds)
            ? value.elapsedSeconds
            : undefined,
      };
    }
  }
  return {
    blocks,
    activeBlockByStream:
      raw.activeBlockByStream && typeof raw.activeBlockByStream === "object"
        ? { ...raw.activeBlockByStream }
        : {},
    toolGroups,
    activeToolStreamKey:
      typeof raw.activeToolStreamKey === "string" ? raw.activeToolStreamKey : null,
    subagents,
    lastRootText: typeof raw.lastRootText === "string" ? raw.lastRootText : "",
    lastActivityTs:
      typeof raw.lastActivityTs === "number" && Number.isFinite(raw.lastActivityTs)
        ? raw.lastActivityTs
        : nowMs,
    startedAtMs:
      typeof raw.startedAtMs === "number" && Number.isFinite(raw.startedAtMs)
        ? raw.startedAtMs
        : fallbackStartedAtMs,
    lastError: typeof raw.lastError === "string" ? raw.lastError : undefined,
  };
}

export function hashMessageText(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function hashRenderedPart(part: TelegramRenderedPart): string {
  const entities = part.entities?.length
    ? `|${part.entities.map((entity) => `${entity.type}:${entity.offset}:${entity.length}`).join(",")}`
    : "";
  return hashMessageText(`${part.fallbackText}${entities}`);
}

function plainPart(text: string): TelegramRenderedPart {
  return { blocks: [], fallbackText: text, source: "plain" };
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function sliceTailSafe(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let start = text.length - maxLength;
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return text.slice(start);
}

/** Build an expandable reasoning quote with a tail window under Telegram limits. */
export function buildReasoningPart(
  rawHeader: string,
  rawText: string,
  secrets?: readonly string[],
): TelegramRenderedPart | null {
  const header = sanitizeText(rawHeader, { maxLength: 120, secrets }) || "Thinking";
  const cleaned = sanitizeText(rawText, {
    maxLength: null,
    preserveWhitespace: true,
    secrets,
  }).trim();
  if (!cleaned) return null;

  const maxTotal = Math.min(PLAIN_MAX_PART_CHARS, MAX_TEXT_CHARS);
  const budget = Math.max(1, maxTotal - header.length - 1);
  let windowed = cleaned;
  if (windowed.length > budget) {
    if (budget <= 1) {
      windowed = sliceTailSafe(cleaned, budget);
    } else {
      windowed = `…${sliceTailSafe(cleaned, budget - 1)}`;
    }
  }

  const entity: MessageEntity = {
    type: "expandable_blockquote",
    offset: header.length + 1,
    length: windowed.length,
  };
  return {
    blocks: [],
    fallbackText: `${header}\n${windowed}`,
    source: "plain",
    entities: [entity],
  };
}

function stripEntities(part: TelegramRenderedPart): TelegramRenderedPart {
  return {
    blocks: [],
    fallbackText: part.fallbackText,
    source: "plain",
  };
}

export function renderReasoningText(
  header: string,
  rawText: string,
  secrets?: readonly string[],
): string {
  const part = buildReasoningPart(header, rawText, secrets);
  return part?.fallbackText ?? "";
}

export function renderTextBlockContent(
  prefix: string,
  rawText: string,
  secrets?: readonly string[],
): string {
  const cleanPrefix = prefix ? `${sanitizeText(prefix, { maxLength: 80, secrets })} ` : "";
  const budget = Math.max(1, TEXT_EVENT_MAX_LENGTH - cleanPrefix.length);
  const cleaned = sanitizeText(rawText, {
    maxLength: budget,
    preserveWhitespace: true,
    secrets,
  }).trim();
  if (!cleaned) return "";
  return `${cleanPrefix}${cleaned}`;
}

export interface FinalMessageParams {
  jobId: string;
  projectName?: string | undefined;
  phase?: string | undefined;
  status?: string | undefined;
  elapsedSeconds?: number | undefined;
  summary?: string | undefined;
  answer?: string | undefined;
  url?: string | undefined;
  error?: string | undefined;
  logLines?: readonly string[] | undefined;
  branch?: string | undefined;
  worktree?: string | undefined;
  report?: string | undefined;
  issueNumber?: number | string | undefined;
  includeAnswer?: boolean | undefined;
  subagentSummary?: string | undefined;
  secrets?: readonly string[] | undefined;
  maxLength?: number | undefined;
}

/** Build the single final result message, never exceeding Telegram's limit. */
export function formatFinalMessage(params: FinalMessageParams): string {
  const secrets = params.secrets;
  const maxLength = Math.max(256, Math.min(MAX_TEXT_CHARS, params.maxLength ?? MAX_TEXT_CHARS));
  const lines: string[] = [];
  let totalLength = 0;

  const append = (text: string, fieldMax: number): void => {
    if (!text) return;
    const cleaned = sanitizeText(text, { maxLength: fieldMax, secrets });
    if (!cleaned) return;
    const separator = lines.length > 0 ? 1 : 0;
    const remaining = maxLength - totalLength - separator;
    if (remaining <= 0) return;
    const fitted =
      cleaned.length <= remaining
        ? cleaned
        : sanitizeText(cleaned, { maxLength: remaining, secrets });
    if (!fitted) return;
    lines.push(fitted);
    totalLength += separator + fitted.length;
  };

  const phase = params.phase ?? params.status ?? "working";
  append(`${phaseEmoji(phase)} ${phaseLabel(phase)}`, MAX_HEADER_LINE_LENGTH + 40);
  append(`⏱ ${formatElapsed(params.elapsedSeconds)}`, 40);
  append(
    `🆔 ${sanitizeText(params.jobId, { maxLength: 100, secrets })}`,
    MAX_HEADER_LINE_LENGTH + 20,
  );
  if (params.projectName) {
    append(
      `📁 ${sanitizeText(params.projectName, { maxLength: 100, secrets })}`,
      MAX_HEADER_LINE_LENGTH + 20,
    );
  }

  const summary = params.summary ? sanitizeText(params.summary, { maxLength: MAX_FINAL_SUMMARY_LENGTH, secrets }) : "";
  const error = params.error ? sanitizeText(params.error, { maxLength: MAX_FINAL_ERROR_LENGTH, secrets }) : "";
  const answer =
    params.includeAnswer && params.answer
      ? sanitizeText(params.answer, { maxLength: FINAL_ANSWER_MAX_LENGTH, secrets })
      : "";

  if (answer && answer !== summary) {
    append(`💬 ${answer}`, Math.max(64, maxLength - totalLength - 8));
  }
  if (summary && summary !== error) {
    append(`📝 ${summary}`, MAX_FINAL_SUMMARY_LENGTH + 8);
  }
  if (params.url) {
    append(
      `🔗 ${sanitizeText(params.url, { maxLength: MAX_FINAL_URL_LENGTH, secrets })}`,
      MAX_FINAL_URL_LENGTH + 8,
    );
  }
  if (error) {
    append(`⚠️ ${error}`, MAX_FINAL_ERROR_LENGTH + 8);
  }
  if (params.subagentSummary) {
    append(
      `🧩 ${sanitizeText(params.subagentSummary, { maxLength: 200, secrets })}`,
      208,
    );
  }
  if (params.logLines && params.logLines.length > 0) {
    const tail = sanitizeLogTail(params.logLines, { limit: MAX_LOG_LINES, secrets });
    if (tail.length > 0) {
      append("Log tail:", 32);
      for (const line of tail) {
        append(`  ${line}`, 164);
      }
    }
  }

  return sanitizeText(lines.join("\n"), {
    maxLength,
    preserveWhitespace: true,
    secrets,
  });
}

export function formatHeartbeatMessage(elapsedSeconds: number): string {
  return `⏳ still working… ${formatElapsed(elapsedSeconds)}`;
}

function extractFinalData(data: Record<string, unknown>): JobFinalData {
  const result: JobFinalData = {};
  if (typeof data.status === "string") result.status = data.status;
  if (typeof data.phase === "string") result.phase = data.phase;
  if (typeof data.elapsed_seconds === "number" && Number.isFinite(data.elapsed_seconds)) {
    result.elapsed_seconds = data.elapsed_seconds;
  }
  if (typeof data.summary === "string") result.summary = data.summary;
  if (typeof data.answer === "string") result.answer = data.answer;
  if (typeof data.url === "string") result.url = data.url;
  if (typeof data.error === "string") result.error = data.error;
  if (Array.isArray(data.log_lines)) {
    result.log_lines = data.log_lines
      .filter((line): line is string => typeof line === "string")
      .slice(-MAX_LOG_LINES);
  }
  if (typeof data.branch === "string") result.branch = data.branch;
  if (typeof data.worktree === "string") result.worktree = data.worktree;
  if (typeof data.report === "string") result.report = data.report;
  if (typeof data.issue_number === "number" || typeof data.issue_number === "string") {
    result.issue_number = data.issue_number;
  }
  if (typeof data.session_id === "string") result.session_id = data.session_id;
  return result;
}

function isReasoningPresentationError(error: unknown): boolean {
  return (
    isTelegramBadRequestError(error) ||
    isTelegramMarkdownParseError(error) ||
    isTelegramEntityUrlError(error)
  );
}

function getErrorDescription(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (typeof error === "object" && error !== null) {
    const description = Reflect.get(error, "description");
    if (typeof description === "string") parts.push(description);
    const message = Reflect.get(error, "message");
    if (typeof message === "string") parts.push(message);
  }
  if (typeof error === "string") parts.push(error);
  return parts.join(" ").toLowerCase();
}

function isMessageNotModifiedError(error: unknown): boolean {
  return getErrorDescription(error).includes("message is not modified");
}

function isMessageNotFoundError(error: unknown): boolean {
  const text = getErrorDescription(error);
  return text.includes("message to edit not found") || text.includes("message not found");
}

function errorLabel(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return "Error";
}

export interface JobRendererOptions {
  api: JobRendererApi;
  chatId: number;
  projectRoot: string;
  projectName: string;
  jobId: string;
  mode: NotifyMode;
  state: JobDeliveryState;
  finalAnswer?: string | undefined;
  secrets?: readonly string[] | undefined;
  now?: (() => number) | undefined;
  heartbeatSeconds?: number | undefined;
  startedAtMs?: number | undefined;
  onStateChange?: (() => void) | undefined;
  silentReplay?: boolean | undefined;
  retryFallbackDelayMs?: number | undefined;
  maxRetries?: number | undefined;
}

export class JobRenderer {
  readonly jobId: string;
  readonly projectName: string;
  readonly projectRoot: string;
  readonly mode: NotifyMode;
  readonly chatId: number;

  private readonly api: JobRendererApi;
  private readonly state: JobDeliveryState;
  private readonly finalAnswer: string | undefined;
  private readonly secrets: readonly string[] | undefined;
  private readonly now: () => number;
  private readonly heartbeatSeconds: number;
  private readonly onStateChange: (() => void) | undefined;
  private readonly retryFallbackDelayMs: number;
  private readonly maxRetries: number;
  private readonly renderState: PersistedJobRenderState;
  private readonly messageRuntime = new Map<string, MessageRuntime>();
  private readonly slimBlocks = new Map<string, string>();
  private silentReplay: boolean;
  private finalQueued: boolean;
  private pendingFinal: { data: JobFinalData; synthesized: boolean } | null = null;
  private lastHeartbeatAttemptAt: number | undefined = undefined;
  private generatedBlockSeq = 0;

  constructor(options: JobRendererOptions) {
    this.api = options.api;
    this.chatId = options.chatId;
    this.projectRoot = options.projectRoot;
    this.projectName = options.projectName;
    this.jobId = options.jobId;
    this.mode = options.mode;
    this.state = options.state;
    this.finalAnswer = options.finalAnswer;
    this.secrets = options.secrets;
    this.now = options.now ?? (() => Date.now());
    this.heartbeatSeconds = Math.max(0.001, options.heartbeatSeconds ?? 45);
    this.onStateChange = options.onStateChange;
    this.silentReplay = options.silentReplay === true;
    this.retryFallbackDelayMs = Math.max(1, options.retryFallbackDelayMs ?? 1000);
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    const nowMs = this.now();
    const fallbackStarted =
      options.startedAtMs ??
      (typeof this.state.createdTs === "number" && this.state.createdTs > 0
        ? this.state.createdTs * 1000
        : undefined);
    this.renderState = cloneRenderState(this.state.renderState, nowMs, fallbackStarted);
    this.state.renderState = this.renderState;
    this.state.notify = this.mode;

    const alreadyPending = this.state.finalPending === true;
    if (this.state.finalDelivered || this.state.ignored) {
      this.finalQueued = true;
      this.state.finalPending = false;
    } else if (alreadyPending && this.state.pendingFinalData) {
      this.finalQueued = true;
      this.pendingFinal = {
        data: this.state.pendingFinalData,
        synthesized: this.state.pendingFinalSynthesized === true,
      };
    } else if (alreadyPending && !this.state.pendingFinalData) {
      // A legacy state with a pending flag but no payload: clear so the
      // monitor can re-derive or synthesize the final from the journal.
      this.state.finalPending = false;
      this.finalQueued = false;
    } else {
      this.finalQueued = false;
    }
  }

  getState(): JobDeliveryState {
    return this.state;
  }

  getRenderState(): PersistedJobRenderState {
    return this.renderState;
  }

  isFinished(): boolean {
    return (
      this.finalQueued ||
      this.state.finalDelivered ||
      this.state.ignored === true ||
      this.state.finalPending === true ||
      this.pendingFinal !== null
    );
  }

  setSilentReplay(enabled: boolean): void {
    this.silentReplay = enabled;
  }

  hasPendingFinal(): boolean {
    return this.pendingFinal !== null || this.state.finalPending === true;
  }

  /** Drop a queued final (for catch-up jobs outside the delivery window). */
  ignorePendingFinal(): void {
    this.pendingFinal = null;
    this.finalQueued = true;
    this.state.ignored = true;
    this.state.finalPending = false;
    delete this.state.pendingFinalData;
    delete this.state.pendingFinalSynthesized;
    this.notifyStateChange();
  }

  private notifyStateChange(): void {
    this.onStateChange?.();
  }

  private runtimeFor(key: string): MessageRuntime {
    let runtime = this.messageRuntime.get(key);
    if (!runtime) {
      runtime = { lastEditAt: undefined, dirty: false };
      this.messageRuntime.set(key, runtime);
    }
    return runtime;
  }

  private async runWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    return withTelegramRateLimitRetry(operation, {
      maxRetries: this.maxRetries,
      fallbackDelayMs: this.retryFallbackDelayMs,
      retryTransientServerErrors: true,
      retryTransientNetworkErrors: true,
    });
  }

  private async sendPart(
    part: TelegramRenderedPart,
    notify: boolean,
  ): Promise<{ messageId: number; deliveredSignature: string; degradedToPlain?: boolean }> {
    const options = {
      disable_notification: !notify,
    } as unknown as UpstreamSendOptions;
    return sendRenderedBotPart({
      api: this.api as unknown as UpstreamSendApi,
      chatId: this.chatId,
      part,
      options,
      allowPlainFallback: true,
    });
  }

  private async editPart(messageId: number, part: TelegramRenderedPart): Promise<void> {
    const options = {
      disable_notification: true,
    } as unknown as UpstreamEditOptions;
    await editRenderedBotPart({
      api: this.api as unknown as UpstreamEditApi,
      chatId: this.chatId,
      messageId,
      part,
      options,
      allowPlainFallback: true,
    });
  }

  private logTelegramError(action: string, error: unknown): void {
    logger.warn(
      `[AutopilotJobRenderer] Telegram ${action} failed job=${this.jobId} error=${errorLabel(error)}`,
    );
  }

  private async attemptSendOrEdit(
    messageKey: string,
    part: TelegramRenderedPart,
    notify: boolean,
    runtime: MessageRuntime,
    nowMs: number,
  ): Promise<void> {
    const hash = hashRenderedPart(part);
    const existingMessageId = this.state.messageIds[messageKey];
    if (existingMessageId === undefined) {
      const sent = await this.runWithRetry(() => this.sendPart(part, notify));
      this.state.messageIds[messageKey] = sent.messageId;
    } else {
      await this.runWithRetry(() => this.editPart(existingMessageId, part));
    }
    this.state.sentHashes[messageKey] = hash;
    runtime.dirty = false;
    this.renderState.lastActivityTs = nowMs;
  }

  private async sendOrEditPart(
    messageKey: string,
    part: TelegramRenderedPart,
    options: {
      notify: boolean;
      runtimeKey?: string;
      fallbackPart?: TelegramRenderedPart | undefined;
      onFallback?: (() => void) | undefined;
      throttle?: boolean | undefined;
    },
    nowMs: number,
    force: boolean,
  ): Promise<boolean> {
    if (!part.fallbackText) return false;
    const runtime = this.runtimeFor(options.runtimeKey ?? messageKey);
    const hash = hashRenderedPart(part);
    const existingMessageId = this.state.messageIds[messageKey];
    if (existingMessageId !== undefined && this.state.sentHashes[messageKey] === hash) {
      runtime.dirty = false;
      return false;
    }

    const throttleEnabled = options.throttle !== false;
    if (!force && throttleEnabled && runtime.lastEditAt !== undefined) {
      const elapsedMs = Math.max(0, nowMs - (this.renderState.startedAtMs ?? nowMs));
      const interval = resolveProgressiveThrottleMs(elapsedMs);
      if (nowMs - runtime.lastEditAt < interval) {
        runtime.dirty = true;
        return false;
      }
    }
    runtime.lastEditAt = nowMs;

    try {
      await this.attemptSendOrEdit(messageKey, part, options.notify, runtime, nowMs);
      this.notifyStateChange();
      return true;
    } catch (error) {
      if (isMessageNotModifiedError(error)) {
        this.state.sentHashes[messageKey] = hash;
        runtime.dirty = false;
        return false;
      }
      if (existingMessageId !== undefined && isMessageNotFoundError(error)) {
        delete this.state.messageIds[messageKey];
        delete this.state.sentHashes[messageKey];
        try {
          await this.attemptSendOrEdit(messageKey, part, options.notify, runtime, nowMs);
          this.notifyStateChange();
          return true;
        } catch (resendError) {
          runtime.dirty = true;
          this.logTelegramError("resend", resendError);
          this.notifyStateChange();
          return false;
        }
      }
      if (options.fallbackPart && isReasoningPresentationError(error)) {
        try {
          await this.attemptSendOrEdit(
            messageKey,
            options.fallbackPart,
            options.notify,
            runtime,
            nowMs,
          );
          options.onFallback?.();
          this.notifyStateChange();
          return true;
        } catch (fallbackError) {
          runtime.dirty = true;
          this.logTelegramError("plain fallback", fallbackError);
          this.notifyStateChange();
          return false;
        }
      }
      runtime.dirty = true;
      this.logTelegramError(existingMessageId === undefined ? "send" : "edit", error);
      this.notifyStateChange();
      return false;
    }
  }

  private async sendTransientText(text: string, nowMs: number): Promise<boolean> {
    if (!text) return false;
    try {
      await this.runWithRetry(() => this.sendPart(plainPart(text), false));
      this.renderState.lastActivityTs = nowMs;
      this.notifyStateChange();
      return true;
    } catch (error) {
      this.logTelegramError("heartbeat", error);
      return false;
    }
  }

  private subagentIdFromStreamKey(streamKey: string): string | undefined {
    if (!streamKey.startsWith("subagent:")) return undefined;
    return streamKey.slice("subagent:".length);
  }

  private subagentLabel(subagentId: string): string {
    const subagent = this.renderState.subagents[subagentId];
    if (subagent?.label) return subagent.label;
    return shortTitle(subagentId, 40);
  }

  private streamKeyForSubagent(subagentId: string | undefined): string {
    return subagentId ? `subagent:${subagentId}` : "root";
  }

  private resolveSubagentId(event: JobJournalEvent): string | undefined {
    const dataSubagent =
      typeof event.data.subagent_id === "string" ? event.data.subagent_id : undefined;
    const candidate = event.subagent_id ?? dataSubagent;
    if (candidate) return candidate;
    const sessionId = event.session_id;
    if (sessionId && this.renderState.subagents[sessionId]) {
      return sessionId;
    }
    return undefined;
  }

  private blockKey(streamKey: string, blockId: string): string {
    return `${streamKey}::${blockId}`;
  }

  private blockMessageKey(streamKey: string, kind: "text" | "reasoning", blockId: string): string {
    const prefix = streamKey === "root" ? "" : `${streamKey}:`;
    return `${prefix}${kind}:${blockId}`;
  }

  private nextGeneratedBlockId(kind: string): string {
    this.generatedBlockSeq += 1;
    return `${kind}-${this.generatedBlockSeq}`;
  }

  private buildBlockPrefix(block: PersistedBlockState): string {
    const subagentId = this.subagentIdFromStreamKey(block.streamKey);
    if (!subagentId) return "";
    return `🧩 ${this.subagentLabel(subagentId)} · `;
  }

  private buildBlockPart(
    block: PersistedBlockState,
  ): { part: TelegramRenderedPart; fallbackPart?: TelegramRenderedPart | undefined } | null {
    if (block.kind === "reasoning") {
      const subagentId = this.subagentIdFromStreamKey(block.streamKey);
      const header = subagentId ? `Thinking — ${this.subagentLabel(subagentId)}` : "Thinking";
      const part = buildReasoningPart(header, block.text, this.secrets);
      if (!part) return null;
      if (block.plainFallback) {
        return { part: stripEntities(part) };
      }
      return { part, fallbackPart: stripEntities(part) };
    }
    const prefix = this.buildBlockPrefix(block);
    const text = renderTextBlockContent(prefix, block.text, this.secrets);
    if (!text) return null;
    return { part: plainPart(text) };
  }

  private async flushBlock(blockKey: string, nowMs: number, force: boolean): Promise<boolean> {
    const block = this.renderState.blocks[blockKey];
    if (!block) return false;
    if (this.silentReplay) return false;
    if (this.mode !== "full" && this.mode !== "compact") return false;
    if (block.kind === "reasoning" && this.mode !== "full") return false;
    const built = this.buildBlockPart(block);
    if (!built) return false;
    return this.sendOrEditPart(
      block.messageKey,
      built.part,
      {
        notify: false,
        runtimeKey: `block:${blockKey}`,
        fallbackPart: built.fallbackPart,
        onFallback: () => {
          block.plainFallback = true;
        },
        throttle: true,
      },
      nowMs,
      force,
    );
  }

  private appendBlockText(block: PersistedBlockState, delta: string): void {
    if (block.kind === "reasoning") {
      block.text = `${block.text}${delta}`;
      if (block.text.length > REASONING_KEEP_CHARS) {
        block.text = sliceTailSafe(block.text, REASONING_KEEP_CHARS);
      }
      return;
    }
    if (block.text.length >= TEXT_KEEP_CHARS) {
      return;
    }
    const remaining = TEXT_KEEP_CHARS - block.text.length;
    block.text = `${block.text}${delta.slice(0, remaining)}`;
  }

  private replaceBlockText(block: PersistedBlockState, text: string): void {
    if (block.kind === "reasoning") {
      block.text = text.length > REASONING_KEEP_CHARS ? sliceTailSafe(text, REASONING_KEEP_CHARS) : text;
      return;
    }
    block.text = text.length > TEXT_KEEP_CHARS ? text.slice(0, TEXT_KEEP_CHARS) : text;
  }

  private rememberRootText(block: PersistedBlockState): void {
    if (block.kind !== "text" || block.streamKey !== "root") return;
    const cleaned = sanitizeText(block.text, {
      maxLength: FINAL_ANSWER_MAX_LENGTH,
      preserveWhitespace: true,
      secrets: this.secrets,
    }).trim();
    if (cleaned) {
      this.renderState.lastRootText = cleaned;
    }
  }

  private async startBlock(
    streamKey: string,
    kind: "text" | "reasoning",
    blockId: string,
    nowMs: number,
  ): Promise<PersistedBlockState | null> {
    const key = this.blockKey(streamKey, blockId);
    const existing = this.renderState.blocks[key];
    if (existing) {
      if (existing.kind !== kind) return null;
      if (existing.ended) return null;
      const previousActive = this.renderState.activeBlockByStream[streamKey];
      if (previousActive && previousActive !== key) {
        const previous = this.renderState.blocks[previousActive];
        if (previous && !previous.ended) {
          await this.flushBlock(previousActive, nowMs, true);
        }
      }
      this.renderState.activeBlockByStream[streamKey] = key;
      return existing;
    }

    const previousActive = this.renderState.activeBlockByStream[streamKey];
    if (previousActive && previousActive !== key) {
      const previous = this.renderState.blocks[previousActive];
      if (previous && !previous.ended) {
        await this.flushBlock(previousActive, nowMs, true);
      }
    }
    const block: PersistedBlockState = {
      kind,
      blockId,
      streamKey,
      text: "",
      messageKey: this.blockMessageKey(streamKey, kind, blockId),
      ended: false,
    };
    this.renderState.blocks[key] = block;
    this.renderState.activeBlockByStream[streamKey] = key;
    return block;
  }

  private async closeToolGroups(nowMs: number, force: boolean): Promise<void> {
    const groups = Object.values(this.renderState.toolGroups);
    for (const group of groups) {
      if (!group.open) continue;
      group.open = false;
    }
    this.renderState.activeToolStreamKey = null;
    for (const [groupKey, group] of Object.entries(this.renderState.toolGroups)) {
      if (group.state === undefined) continue;
      const runtime = this.messageRuntime.get(`tool:${groupKey}`);
      if (force || runtime?.dirty || group.open) {
        await this.flushToolGroup(groupKey, nowMs, force);
      }
    }
  }

  private buildToolGroupText(group: PersistedToolGroupState): string {
    const subagentId = this.subagentIdFromStreamKey(group.streamKey);
    const label = subagentId ? this.subagentLabel(subagentId) : "";
    const lines = group.entries.map((entry) => {
      if (!label) return entry.line;
      return sanitizeToolLine(`🧩 ${label} · ${entry.line}`, this.secrets);
    });
    return formatToolGroup(lines, {
      maxLength: MAX_TOOL_GROUP_CHARS,
      secrets: this.secrets,
    });
  }

  private async flushToolGroup(
    groupKey: string,
    nowMs: number,
    force: boolean,
  ): Promise<boolean> {
    if (this.silentReplay) return false;
    if (this.mode !== "full") return false;
    const group = this.renderState.toolGroups[groupKey];
    if (!group) return false;
    const text = this.buildToolGroupText(group);
    if (!text) return false;
    return this.sendOrEditPart(
      group.messageKey,
      plainPart(text),
      {
        notify: false,
        runtimeKey: `tool:${groupKey}`,
        throttle: true,
      },
      nowMs,
      force,
    );
  }

  private toolGroupBaseKey(streamKey: string): string {
    return streamKey === "root" ? "tools" : `${streamKey}:tools`;
  }

  private async handleToolEvent(event: JobJournalEvent, nowMs: number): Promise<void> {
    if (this.mode !== "full") return;
    const data = event.data;
    const subagentId = this.resolveSubagentId(event);
    const streamKey = this.streamKeyForSubagent(subagentId);
    const rawLine =
      typeof data.line === "string" && data.line.trim()
        ? data.line
        : typeof data.action === "string" && data.action.trim()
          ? data.action
          : "tool";
    const line = sanitizeToolLine(rawLine, this.secrets);

    const activeBlockKey = this.renderState.activeBlockByStream[streamKey];
    if (activeBlockKey) {
      const activeBlock = this.renderState.blocks[activeBlockKey];
      if (activeBlock && !activeBlock.ended) {
        await this.flushBlock(activeBlockKey, nowMs, true);
      }
      delete this.renderState.activeBlockByStream[streamKey];
    }

    let currentGroupKey = this.renderState.activeToolStreamKey;
    let group = currentGroupKey ? this.renderState.toolGroups[currentGroupKey] : undefined;
    if (!group || !group.open || group.streamKey !== streamKey) {
      if (currentGroupKey) {
        const previous = this.renderState.toolGroups[currentGroupKey];
        if (previous && previous.open) {
          previous.open = false;
          await this.flushToolGroup(currentGroupKey, nowMs, true);
        }
      }
      const baseKey = this.toolGroupBaseKey(streamKey);
      let nextKey = baseKey;
      let suffix = 2;
      while (this.renderState.toolGroups[nextKey] || this.state.messageIds[nextKey]) {
        nextKey = `${baseKey}:${suffix}`;
        suffix += 1;
      }
      group = {
        streamKey,
        messageKey: nextKey,
        entries: [],
        state: typeof data.state === "string" ? data.state : "completed",
        open: true,
      };
      this.renderState.toolGroups[nextKey] = group;
      this.renderState.activeToolStreamKey = nextKey;
      currentGroupKey = nextKey;
    }
    if (!currentGroupKey || !group) return;
    const stateValue = typeof data.state === "string" ? data.state : "completed";
    group.state = stateValue;
    const rawCallId = typeof data.call_id === "string" && data.call_id.trim() ? data.call_id : undefined;
    const entryKey = rawCallId ?? `_${group.entries.length}`;
    const existingEntry = group.entries.find((entry) => entry.key === entryKey);
    if (existingEntry) {
      existingEntry.line = line;
    } else {
      group.entries.push({ key: entryKey, line });
    }
    await this.flushToolGroup(currentGroupKey, nowMs, false);
  }

  private subagentStatusLine(subagent: PersistedSubagentState): string {
    switch (subagent.status) {
      case "completed":
        return subagent.elapsedSeconds !== undefined
          ? `✅ completed · ${formatElapsed(subagent.elapsedSeconds)}`
          : "✅ completed";
      case "interrupted":
        return "⏹ interrupted";
      case "error":
        return `❌ ${sanitizeText(subagent.error ?? "error", { maxLength: 200, secrets: this.secrets })}`;
      default:
        return "⏳ running";
    }
  }

  private buildSubagentCardText(subagent: PersistedSubagentState): string {
    const lines = [`🧩 ${sanitizeText(subagent.label, { maxLength: 80, secrets: this.secrets }) || "subagent"}`];
    const meta = [subagent.agent, subagent.model]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => sanitizeText(value, { maxLength: 80, secrets: this.secrets }));
    if (meta.length > 0) {
      lines.push(meta.join(" · "));
    }
    lines.push(this.subagentStatusLine(subagent));
    return sanitizeText(lines.join("\n"), {
      maxLength: TEXT_EVENT_MAX_LENGTH,
      preserveWhitespace: true,
      secrets: this.secrets,
    });
  }

  private async flushSubagentCard(
    subagentId: string,
    nowMs: number,
    force: boolean,
  ): Promise<boolean> {
    if (this.silentReplay) return false;
    if (this.mode !== "full") return false;
    const subagent = this.renderState.subagents[subagentId];
    if (!subagent) return false;
    const text = this.buildSubagentCardText(subagent);
    if (!text) return false;
    const messageKey = `subagent:${subagentId}:card`;
    return this.sendOrEditPart(
      messageKey,
      plainPart(text),
      {
        notify: false,
        runtimeKey: `card:${subagentId}`,
        throttle: false,
      },
      nowMs,
      force,
    );
  }

  private applySubagentStart(event: JobJournalEvent, data: Record<string, unknown>): void {
    const idRaw =
      (typeof data.subagent_id === "string" && data.subagent_id) ||
      event.subagent_id ||
      event.session_id;
    if (!idRaw) return;
    const subagentId = idRaw;
    const description =
      typeof data.description === "string"
        ? sanitizeText(data.description, { maxLength: 120, secrets: this.secrets })
        : "";
    const agent =
      typeof data.agent === "string"
        ? sanitizeText(data.agent, { maxLength: 80, secrets: this.secrets })
        : undefined;
    const model =
      typeof data.model === "string"
        ? sanitizeText(data.model, { maxLength: 120, secrets: this.secrets })
        : undefined;
    const label = description || agent || shortTitle(subagentId, 40);
    this.renderState.subagents[subagentId] = {
      subagentId,
      label: shortTitle(label, 60),
      description,
      agent,
      model,
      parentSessionId:
        typeof data.parent_session_id === "string" ? data.parent_session_id : undefined,
      rootSessionId:
        typeof data.root_session_id === "string" ? data.root_session_id : undefined,
      depth:
        typeof data.depth === "number" && Number.isFinite(data.depth) ? data.depth : undefined,
      status: "running",
      error: undefined,
      elapsedSeconds: undefined,
    };
  }

  private applySubagentEnd(event: JobJournalEvent, data: Record<string, unknown>): void {
    const idRaw =
      (typeof data.subagent_id === "string" && data.subagent_id) ||
      event.subagent_id ||
      event.session_id;
    if (!idRaw) return;
    const subagentId = idRaw;
    let subagent = this.renderState.subagents[subagentId];
    if (!subagent) {
      subagent = {
        subagentId,
        label: shortTitle(subagentId, 40),
        description: "",
        agent: undefined,
        model: undefined,
        parentSessionId: undefined,
        rootSessionId: undefined,
        depth: undefined,
        status: "running",
        error: undefined,
        elapsedSeconds: undefined,
      };
      this.renderState.subagents[subagentId] = subagent;
    }
    const statusRaw = typeof data.status === "string" ? data.status.toLowerCase() : "completed";
    subagent.status =
      statusRaw === "error"
        ? "error"
        : statusRaw === "interrupted"
          ? "interrupted"
          : "completed";
    subagent.error =
      typeof data.error === "string"
        ? sanitizeText(data.error, { maxLength: 200, secrets: this.secrets })
        : undefined;
    subagent.elapsedSeconds =
      typeof data.elapsed_seconds === "number" && Number.isFinite(data.elapsed_seconds)
        ? data.elapsed_seconds
        : undefined;
  }

  private buildSubagentSummary(): string | undefined {
    const subagents = Object.values(this.renderState.subagents);
    if (subagents.length === 0) return undefined;
    const failed = subagents.filter((subagent) => subagent.status === "error").length;
    if (failed === 0) return undefined;
    const completed = subagents.filter((subagent) => subagent.status === "completed").length;
    return `subagents: ${completed} completed, ${failed} failed`;
  }

  private async flushIntermediateBeforeFinal(nowMs: number): Promise<void> {
    for (const [blockKey, block] of Object.entries(this.renderState.blocks)) {
      if (!block.ended) {
        await this.flushBlock(blockKey, nowMs, true);
      }
    }
    for (const groupKey of Object.keys(this.renderState.toolGroups)) {
      const group = this.renderState.toolGroups[groupKey];
      if (group?.open) {
        await this.flushToolGroup(groupKey, nowMs, true);
      }
    }
    for (const subagent of Object.values(this.renderState.subagents)) {
      if (subagent.status === "running" || subagent.status === "error") {
        await this.flushSubagentCard(subagent.subagentId, nowMs, true);
      }
    }
  }

  private async queueFinal(
    data: JobFinalData,
    synthesized: boolean,
    nowMs: number,
  ): Promise<void> {
    if (
      this.finalQueued ||
      this.state.finalDelivered ||
      this.state.ignored === true ||
      this.pendingFinal !== null ||
      this.state.finalPending === true
    ) {
      return;
    }
    this.finalQueued = true;
    if (this.mode === "off") {
      this.state.ignored = true;
      this.state.finalPending = false;
      delete this.state.pendingFinalData;
      delete this.state.pendingFinalSynthesized;
      this.notifyStateChange();
      return;
    }
    this.pendingFinal = { data, synthesized };
    this.state.finalPending = true;
    this.state.pendingFinalData = data;
    this.state.pendingFinalSynthesized = synthesized;
    this.notifyStateChange();
    if (this.silentReplay) return;

    await this.flushIntermediateBeforeFinal(nowMs);
    await this.deliverPendingFinal(nowMs);
  }

  /** Queue/send the synthesized final for a terminal job without a final event. */
  async queueSynthesizedFinal(job: JobRecord, nowMs = this.now()): Promise<boolean> {
    if (
      this.finalQueued ||
      this.state.finalDelivered ||
      this.state.finalPending === true ||
      this.state.ignored === true ||
      this.pendingFinal !== null
    ) {
      return false;
    }
    if (this.mode === "off") {
      this.finalQueued = true;
      this.state.ignored = true;
      this.state.finalPending = false;
      this.notifyStateChange();
      return false;
    }
    const statusLower = job.status.toLowerCase();
    const rawSummary =
      typeof job.data.summary === "string" ? job.data.summary : undefined;
    const rawError = typeof job.data.error === "string" ? job.data.error : undefined;
    const data: JobFinalData = {
      status: job.status,
      phase: job.phase,
      elapsed_seconds: job.elapsedSeconds,
      url: job.url,
      branch: job.branch,
      worktree: job.worktree,
      report: job.report,
      answer: job.finalAnswer,
      session_id: job.sessionId,
    };
    if (["failed", "timeout", "timed_out", "blocked"].includes(statusLower)) {
      data.error =
        rawError ?? job.message ?? this.renderState.lastError ?? undefined;
      if (rawSummary) data.summary = rawSummary;
    } else {
      data.summary = rawSummary ?? job.message;
      if (rawError) data.error = rawError;
    }
    if (Array.isArray(job.data.log_lines)) {
      data.log_lines = job.data.log_lines
        .filter((line): line is string => typeof line === "string")
        .slice(-MAX_LOG_LINES);
    }
    await this.queueFinal(data, true, nowMs);
    return this.state.finalDelivered;
  }

  /** Attempt to deliver a queued/pending final message (safe to call repeatedly). */
  async deliverPendingFinal(nowMs = this.now()): Promise<boolean> {
    if (this.silentReplay) return false;
    if (this.state.finalDelivered) {
      this.pendingFinal = null;
      this.state.finalPending = false;
      delete this.state.pendingFinalData;
      delete this.state.pendingFinalSynthesized;
      return true;
    }
    if (this.mode === "off" || this.state.notify === "off") {
      this.state.ignored = true;
      this.state.finalPending = false;
      delete this.state.pendingFinalData;
      delete this.state.pendingFinalSynthesized;
      this.pendingFinal = null;
      this.finalQueued = true;
      this.notifyStateChange();
      return false;
    }
    const pending =
      this.pendingFinal ??
      (this.state.finalPending && this.state.pendingFinalData
        ? {
            data: this.state.pendingFinalData,
            synthesized: this.state.pendingFinalSynthesized === true,
          }
        : null);
    if (!pending) return false;
    this.pendingFinal = pending;
    this.finalQueued = true;

    const data = pending.data;
    const answer =
      data.answer ??
      this.finalAnswer ??
      this.state.renderState?.lastRootText ??
      this.renderState.lastRootText;
    const text = formatFinalMessage({
      jobId: this.jobId,
      projectName: this.projectName,
      phase: data.phase ?? data.status,
      status: data.status,
      elapsedSeconds: data.elapsed_seconds,
      summary: data.summary,
      answer,
      url: data.url,
      error: data.error,
      logLines: data.log_lines,
      branch: data.branch,
      worktree: data.worktree,
      report: data.report,
      issueNumber: data.issue_number,
      includeAnswer: this.mode === "slim",
      subagentSummary: this.buildSubagentSummary(),
      secrets: this.secrets,
      maxLength: MAX_TEXT_CHARS,
    });
    try {
      const sent = await this.runWithRetry(() => this.sendPart(plainPart(text), true));
      this.state.finalMessageId = sent.messageId;
      this.state.messageIds.final = sent.messageId;
      this.state.sentHashes.final = hashRenderedPart(plainPart(text));
      this.state.finalDelivered = true;
      this.state.finalPending = false;
      this.state.synthesizedFinal = pending.synthesized || this.state.synthesizedFinal;
      delete this.state.pendingFinalData;
      delete this.state.pendingFinalSynthesized;
      this.pendingFinal = null;
      this.finalQueued = true;
      this.renderState.lastActivityTs = nowMs;
      this.notifyStateChange();
      return true;
    } catch (error) {
      this.state.finalPending = true;
      this.state.pendingFinalData = pending.data;
      this.state.pendingFinalSynthesized = pending.synthesized;
      this.logTelegramError("final", error);
      this.notifyStateChange();
      return false;
    }
  }

  private applyPhase(data: Record<string, unknown>, nowMs: number): void {
    const elapsed = data.elapsed_seconds;
    if (typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0) {
      this.renderState.startedAtMs = nowMs - elapsed * 1000;
    }
  }

  private applySlimEvent(event: JobJournalEvent, data: Record<string, unknown>, nowMs: number): void {
    const subagentId = this.resolveSubagentId(event);
    const streamKey = this.streamKeyForSubagent(subagentId);
    if (
      event.kind === "block_start" ||
      event.kind === "block_delta" ||
      event.kind === "block_snapshot" ||
      event.kind === "block_end"
    ) {
      const blockKind = data.block_kind;
      if (blockKind !== "text" && blockKind !== "reasoning") return;
      const blockIdRaw =
        typeof data.block_id === "string" && data.block_id
          ? data.block_id
          : this.nextGeneratedBlockId(blockKind);
      const key = this.blockKey(streamKey, blockIdRaw);
      if (event.kind === "block_start") {
        if (!this.slimBlocks.has(key)) this.slimBlocks.set(key, "");
        return;
      }
      if (event.kind === "block_delta") {
        if (blockKind !== "text") return;
        const delta = typeof data.delta === "string" ? data.delta : "";
        const existing = this.slimBlocks.get(key) ?? "";
        this.slimBlocks.set(key, `${existing}${delta}`.slice(-REASONING_KEEP_CHARS));
        if (streamKey === "root") {
          const cleaned = sanitizeText(`${existing}${delta}`, {
            maxLength: FINAL_ANSWER_MAX_LENGTH,
            preserveWhitespace: true,
            secrets: this.secrets,
          }).trim();
          if (cleaned) this.renderState.lastRootText = cleaned;
        }
        return;
      }
      if (event.kind === "block_snapshot" || event.kind === "block_end") {
        if (blockKind !== "text") return;
        const text = typeof data.text === "string" ? data.text : (this.slimBlocks.get(key) ?? "");
        this.slimBlocks.set(key, text.slice(-REASONING_KEEP_CHARS));
        if (streamKey === "root") {
          const cleaned = sanitizeText(text, {
            maxLength: FINAL_ANSWER_MAX_LENGTH,
            preserveWhitespace: true,
            secrets: this.secrets,
          }).trim();
          if (cleaned) this.renderState.lastRootText = cleaned;
        }
      }
    }
    void nowMs;
  }

  private async handleBlockEvent(
    event: JobJournalEvent,
    data: Record<string, unknown>,
    nowMs: number,
  ): Promise<void> {
    const blockKindRaw = data.block_kind;
    if (blockKindRaw !== "text" && blockKindRaw !== "reasoning") return;
    const kind: "text" | "reasoning" = blockKindRaw;
    if (this.mode === "compact" && kind === "reasoning") return;
    if (this.mode !== "full" && this.mode !== "compact") return;

    const subagentId = this.resolveSubagentId(event);
    const streamKey = this.streamKeyForSubagent(subagentId);
    const blockIdRaw =
      typeof data.block_id === "string" && data.block_id
        ? data.block_id
        : this.nextGeneratedBlockId(kind);
    const key = this.blockKey(streamKey, blockIdRaw);

    if (event.kind === "block_start") {
      await this.closeToolGroups(nowMs, true);
      const existing = this.renderState.blocks[key];
      if (existing) {
        if (existing.kind !== kind || existing.ended) return;
        this.renderState.activeBlockByStream[streamKey] = key;
        return;
      }
      await this.startBlock(streamKey, kind, blockIdRaw, nowMs);
      return;
    }

    const existing = this.renderState.blocks[key];
    if (event.kind === "block_delta") {
      if (existing?.ended) return;
      let block = existing;
      if (!block) {
        await this.closeToolGroups(nowMs, true);
        block = (await this.startBlock(streamKey, kind, blockIdRaw, nowMs)) ?? undefined;
        if (!block) return;
      }
      const rawDelta = typeof data.delta === "string" ? data.delta : "";
      if (!rawDelta) return;
      const delta = sanitizeText(rawDelta, {
        maxLength: null,
        preserveWhitespace: true,
        secrets: this.secrets,
      });
      if (!delta) return;
      this.appendBlockText(block, delta);
      if (!this.renderState.activeBlockByStream[streamKey]) {
        this.renderState.activeBlockByStream[streamKey] = key;
      }
      await this.flushBlock(key, nowMs, false);
      return;
    }

    if (event.kind === "block_snapshot") {
      if (existing?.ended) return;
      let block = existing;
      if (!block) {
        block = (await this.startBlock(streamKey, kind, blockIdRaw, nowMs)) ?? undefined;
        if (!block) return;
      }
      if (typeof data.text === "string") {
        const text = sanitizeText(data.text, {
          maxLength: null,
          preserveWhitespace: true,
          secrets: this.secrets,
        });
        this.replaceBlockText(block, text);
      }
      await this.flushBlock(key, nowMs, false);
      return;
    }

    if (event.kind === "block_end") {
      if (existing?.ended) return;
      let block = existing;
      if (!block) {
        block = (await this.startBlock(streamKey, kind, blockIdRaw, nowMs)) ?? undefined;
        if (!block) return;
      }
      if (typeof data.text === "string") {
        const text = sanitizeText(data.text, {
          maxLength: null,
          preserveWhitespace: true,
          secrets: this.secrets,
        });
        this.replaceBlockText(block, text);
      }
      await this.flushBlock(key, nowMs, true);
      block.ended = true;
      this.rememberRootText(block);
      if (this.renderState.activeBlockByStream[streamKey] === key) {
        delete this.renderState.activeBlockByStream[streamKey];
      }
      this.notifyStateChange();
    }
  }

  private async handleSubagentStartEvent(
    event: JobJournalEvent,
    data: Record<string, unknown>,
    nowMs: number,
  ): Promise<void> {
    this.applySubagentStart(event, data);
    if (this.mode === "full") {
      await this.closeToolGroups(nowMs, true);
      const id = this.resolveSubagentId(event) ?? (typeof data.subagent_id === "string" ? data.subagent_id : undefined);
      if (id) {
        await this.flushSubagentCard(id, nowMs, true);
      }
    }
  }

  private async handleSubagentEndEvent(
    event: JobJournalEvent,
    data: Record<string, unknown>,
    nowMs: number,
  ): Promise<void> {
    this.applySubagentEnd(event, data);
    const id =
      (typeof data.subagent_id === "string" && data.subagent_id) ||
      this.resolveSubagentId(event);
    if (!id) return;
    const subagent = this.renderState.subagents[id];
    if (!subagent) return;
    if (this.mode === "full") {
      await this.flushSubagentCard(id, nowMs, true);
    } else if (this.mode === "compact") {
      const line = `🧩 ${sanitizeText(subagent.label, { maxLength: 60, secrets: this.secrets })} ${this.subagentStatusLine(subagent)}`;
      await this.sendTransientText(
        sanitizeText(line, { maxLength: TEXT_EVENT_MAX_LENGTH, secrets: this.secrets }),
        nowMs,
      );
    }
  }

  async applyEvent(event: JobJournalEvent, nowMs: number = this.now()): Promise<void> {
    this.renderState.lastActivityTs = nowMs;
    const data = event.data ?? {};
    const kind = event.kind;

    if (kind === "phase") {
      this.applyPhase(data, nowMs);
      return;
    }
    if (kind === "final") {
      if (this.finalQueued) return;
      await this.queueFinal(extractFinalData(data), false, nowMs);
      return;
    }
    if (this.finalQueued || this.state.finalDelivered || this.state.ignored === true) {
      return;
    }
    if (this.mode === "off") {
      return;
    }

    if (kind === "subagent_start") {
      await this.handleSubagentStartEvent(event, data, nowMs);
      return;
    }
    if (kind === "subagent_end") {
      await this.handleSubagentEndEvent(event, data, nowMs);
      return;
    }
    if (kind === "error") {
      const message =
        typeof data.message === "string"
          ? sanitizeText(data.message, { maxLength: 400, secrets: this.secrets })
          : "";
      if (message) {
        this.renderState.lastError = message;
      }
      return;
    }
    if (this.mode === "slim") {
      this.applySlimEvent(event, data, nowMs);
      return;
    }
    if (
      kind === "block_start" ||
      kind === "block_delta" ||
      kind === "block_snapshot" ||
      kind === "block_end"
    ) {
      await this.handleBlockEvent(event, data, nowMs);
      return;
    }
    if (kind === "tool") {
      await this.handleToolEvent(event, nowMs);
      return;
    }
    if (kind === "step") {
      return;
    }
  }

  /** Fold events without sending, then send one snapshot for active blocks/groups. */
  async sendActiveSnapshots(nowMs: number = this.now()): Promise<void> {
    this.silentReplay = false;
    for (const blockKey of Object.values(this.renderState.activeBlockByStream)) {
      const block = this.renderState.blocks[blockKey];
      if (block && !block.ended) {
        await this.flushBlock(blockKey, nowMs, true);
      }
    }
    for (const [groupKey, group] of Object.entries(this.renderState.toolGroups)) {
      if (group.open) {
        await this.flushToolGroup(groupKey, nowMs, true);
      }
    }
    if (this.mode === "full") {
      for (const subagent of Object.values(this.renderState.subagents)) {
        if (subagent.status === "running") {
          await this.flushSubagentCard(subagent.subagentId, nowMs, true);
        }
      }
    }
  }

  async flushDirty(nowMs: number = this.now(), force = false): Promise<void> {
    if (this.silentReplay) return;
    for (const [blockKey, block] of Object.entries(this.renderState.blocks)) {
      if (block.ended && !force) continue;
      const runtime = this.messageRuntime.get(`block:${blockKey}`);
      if (force || runtime?.dirty) {
        await this.flushBlock(blockKey, nowMs, force);
      }
    }
    for (const [groupKey, group] of Object.entries(this.renderState.toolGroups)) {
      const runtime = this.messageRuntime.get(`tool:${groupKey}`);
      if (force || runtime?.dirty || (group.open && force)) {
        await this.flushToolGroup(groupKey, nowMs, force);
      }
    }
    if (this.mode === "full") {
      for (const subagent of Object.values(this.renderState.subagents)) {
        const runtime = this.messageRuntime.get(`card:${subagent.subagentId}`);
        if (runtime?.dirty) {
          await this.flushSubagentCard(subagent.subagentId, nowMs, false);
        }
      }
    }
  }

  private async maybeSendHeartbeat(nowMs: number): Promise<void> {
    if (this.mode !== "compact") return;
    if (this.isFinished()) return;
    const startedAtMs = this.renderState.startedAtMs ?? nowMs;
    const lastActivity = Math.max(
      this.renderState.lastActivityTs,
      this.lastHeartbeatAttemptAt ?? 0,
    );
    if (nowMs - lastActivity < this.heartbeatSeconds * 1000) return;
    this.lastHeartbeatAttemptAt = nowMs;
    const elapsedSeconds = Math.max(0, (nowMs - startedAtMs) / 1000);
    await this.sendTransientText(formatHeartbeatMessage(elapsedSeconds), nowMs);
  }

  async tick(nowMs: number = this.now()): Promise<void> {
    if (this.silentReplay) return;
    if (this.state.finalDelivered || this.state.ignored === true) return;
    if (this.state.finalPending || this.pendingFinal) {
      await this.deliverPendingFinal(nowMs);
      return;
    }
    await this.flushDirty(nowMs, false);
    await this.maybeSendHeartbeat(nowMs);
  }
}
