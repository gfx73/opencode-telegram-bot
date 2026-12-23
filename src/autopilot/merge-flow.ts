/**
 * Telegram-facing merge messaging and progress orchestration.
 *
 * Confirmation, progress, success, and failure text are plain text (never
 * Markdown/HTML parse mode), pass through the shared sanitizer, and are capped
 * at Telegram's 4096-character limit. Progress messages/edits are silent; the
 * final result is the single normal (notifying) message.
 */
import type { Context } from "grammy";
import { t } from "../i18n/index.js";
import type { I18nKey } from "../i18n/en.js";
import { logger } from "../utils/logger.js";
import { formatElapsed, sanitizeText } from "./sanitize.js";
import {
  MAX_MERGE_MESSAGE_LENGTH,
  MAX_MERGE_TARGET_LENGTH,
  resolveMergeTimeoutMinutes,
  type MergePendingConfirmation,
  type MergeRunResult,
  type MergeService,
  type ParsedMergeArgs,
} from "./merge-service.js";

export interface MergeMessageOptions {
  disable_notification?: boolean | undefined;
  reply_markup?: unknown;
}

export interface MergeTelegram {
  send(
    text: string,
    options?: MergeMessageOptions,
  ): Promise<{ message_id?: number | undefined } | undefined>;
  edit(messageId: number, text: string, options?: MergeMessageOptions): Promise<unknown>;
  deleteMessage?: ((messageId: number) => Promise<unknown>) | undefined;
}

interface GramyApiLike {
  sendMessage?: (
    chatId: number,
    text: string,
    options?: MergeMessageOptions,
  ) => Promise<{ message_id?: number }>;
  editMessageText?: (
    chatId: number,
    messageId: number,
    text: string,
    options?: MergeMessageOptions,
  ) => Promise<unknown>;
  deleteMessage?: (chatId: number, messageId: number) => Promise<unknown>;
}

/** Adapt a grammY command/callback context to the small merge Telegram surface. */
export function createMergeTelegram(ctx: Context): MergeTelegram {
  const chatId = ctx.chat?.id;
  if (typeof chatId !== "number") {
    throw new Error("Telegram chat context is missing");
  }
  const api = ctx.api as unknown as GramyApiLike | undefined;
  return {
    send: async (text, options) => {
      if (typeof ctx.reply === "function") {
        const sent = options === undefined ? await ctx.reply(text) : await ctx.reply(text, options as never);
        const messageId =
          sent && typeof sent === "object" && "message_id" in sent
            ? (sent as { message_id?: number }).message_id
            : undefined;
        return { message_id: messageId };
      }
      if (api && typeof api.sendMessage === "function") {
        return options === undefined
          ? api.sendMessage(chatId, text)
          : api.sendMessage(chatId, text, options);
      }
      throw new Error("Telegram send is unavailable");
    },
    edit: async (messageId, text, options) => {
      if (api && typeof api.editMessageText === "function") {
        return options === undefined
          ? api.editMessageText(chatId, messageId, text)
          : api.editMessageText(chatId, messageId, text, options);
      }
      const ctxWithEdit = ctx as unknown as {
        editMessageText?: (text: string, options?: MergeMessageOptions) => Promise<unknown>;
      };
      if (typeof ctxWithEdit.editMessageText === "function") {
        return options === undefined
          ? ctxWithEdit.editMessageText(text)
          : ctxWithEdit.editMessageText(text, options);
      }
      return undefined;
    },
    deleteMessage:
      api && typeof api.deleteMessage === "function"
        ? (messageId) => api.deleteMessage?.(chatId, messageId) ?? Promise.resolve()
        : typeof ctx.deleteMessage === "function"
          ? () => ctx.deleteMessage()
          : undefined,
  };
}

export function truncateMergeText(text: string): string {
  const sanitized = sanitizeText(text, {
    maxLength: MAX_MERGE_MESSAGE_LENGTH,
    preserveWhitespace: true,
  });
  return sanitized.length > MAX_MERGE_MESSAGE_LENGTH
    ? sanitized.slice(0, MAX_MERGE_MESSAGE_LENGTH)
    : sanitized;
}

function safeField(value: unknown, maxLength: number): string {
  return sanitizeText(value, { maxLength });
}

export function formatMergeConfirmation(
  pending: MergePendingConfirmation,
  options: { seconds?: number | undefined } = {},
): string {
  const project = safeField(pending.projectName, 120);
  const ttlSeconds =
    options.seconds ??
    Math.max(0, Math.round((pending.expiresAt - pending.createdAt) / 1000));
  const lines = [
    t("autopilot.merge.confirm.header", { project }),
    "",
    t("autopilot.merge.line.project", { project }),
    t("autopilot.merge.line.path", { path: safeField(pending.projectRoot, 300) }),
    t("autopilot.merge.line.target", {
      target: safeField(pending.target, MAX_MERGE_TARGET_LENGTH),
    }),
    t("autopilot.merge.confirm.flags", {
      flags: safeField(pending.flags.join(" "), 400) || "—",
    }),
    "",
    t("autopilot.merge.confirm.warning"),
    t("autopilot.merge.confirm.expiry", { seconds: ttlSeconds }),
  ];
  return truncateMergeText(lines.join("\n"));
}

export function formatMergeProgressText(input: {
  target: string;
  project: string;
  elapsedSeconds: number;
}): string {
  return truncateMergeText(
    t("autopilot.merge.progress", {
      target: safeField(input.target, MAX_MERGE_TARGET_LENGTH),
      project: safeField(input.project, 120),
      elapsed: formatElapsed(input.elapsedSeconds),
    }),
  );
}

function summarizeRunnerOutput(stdout: string, output: string): string | undefined {
  const source = stdout.trim() ? stdout : output;
  const usefulLines: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = sanitizeText(rawLine, { maxLength: 240 });
    if (!line) continue;
    if (/^(result|commit|branch|merged PR|checks passed|no checks reported)/i.test(line)) {
      if (!usefulLines.includes(line)) usefulLines.push(line);
    }
    if (usefulLines.length >= 4) break;
  }
  if (usefulLines.length > 0) {
    return usefulLines.join("\n");
  }
  const fallback = sanitizeText(output || stdout, { maxLength: 600 });
  return fallback || undefined;
}

export function selectMergeFailureHint(result: MergeRunResult): I18nKey {
  if (result.status === "timeout") return "autopilot.merge.hint.timeout";
  if (result.status === "spawn_error") return "autopilot.merge.hint.spawn";
  const text = `${result.errorMessage ?? ""}\n${result.stderr}\n${result.stdout}`.toLowerCase();
  if (
    /(gh auth|auth login|not logged in|not authenticated|bad credentials|authentication|http 401|http 403|permission denied)/.test(
      text,
    )
  ) {
    return "autopilot.merge.hint.gh_auth";
  }
  if (/checks failed|required checks failed/.test(text)) {
    return "autopilot.merge.hint.checks_failed";
  }
  if (/checks are still pending|pending:/.test(text)) {
    return "autopilot.merge.hint.checks_pending";
  }
  if (/fork|cross-repository|not this repository/.test(text)) {
    return "autopilot.merge.hint.fork";
  }
  if (/only the default branch|targets base|--base/.test(text)) {
    return "autopilot.merge.hint.base";
  }
  if (/already merged|closed without being merged|is closed/.test(text)) {
    return "autopilot.merge.hint.closed";
  }
  if (/task mode|task run is active/.test(text)) {
    return "autopilot.merge.hint.task_mode";
  }
  if (/draft/.test(text)) {
    return "autopilot.merge.hint.draft";
  }
  return "autopilot.merge.hint.generic";
}

function formatTimeoutMinutes(minutes: number): string {
  return Number.isFinite(minutes) ? String(minutes) : "0";
}

export function formatMergeFinalMessage(
  result: MergeRunResult,
  meta: { project: string; target: string; timeoutMinutes: number },
): string {
  const project = safeField(meta.project, 120);
  const target = safeField(meta.target, MAX_MERGE_TARGET_LENGTH);

  if (result.status === "busy") {
    return truncateMergeText(t("autopilot.merge.busy", { project }));
  }
  if (result.status === "aborted") {
    return truncateMergeText(t("autopilot.merge.aborted", { project }));
  }
  if (result.status === "success") {
    const lines = [t("autopilot.merge.success.header", { target, project })];
    if (result.prUrl) {
      lines.push(t("autopilot.merge.success.pr", { url: safeField(result.prUrl, 500) }));
    }
    if (result.mergeCommit) {
      lines.push(
        t("autopilot.merge.success.commit", { commit: safeField(result.mergeCommit, 80) }),
      );
    }
    const summary = summarizeRunnerOutput(result.stdout, result.output);
    if (summary) {
      lines.push(t("autopilot.merge.success.result", { result: summary }));
    }
    return truncateMergeText(lines.join("\n"));
  }
  if (result.status === "timeout") {
    const lines = [
      t("autopilot.merge.timeout", {
        project,
        minutes: formatTimeoutMinutes(meta.timeoutMinutes),
      }),
      t("autopilot.merge.line.target", { target }),
      t("autopilot.merge.failed.hint", { hint: t("autopilot.merge.hint.timeout") }),
    ];
    return truncateMergeText(lines.join("\n"));
  }
  if (result.status === "spawn_error") {
    const error = safeField(result.errorMessage ?? "unknown error", 300);
    const lines = [
      t("autopilot.merge.spawn_error", { project, error }),
      t("autopilot.merge.line.target", { target }),
      t("autopilot.merge.failed.hint", { hint: t("autopilot.merge.hint.spawn") }),
    ];
    return truncateMergeText(lines.join("\n"));
  }

  const detail =
    (result.errorMessage && safeField(result.errorMessage, 1000)) ||
    t("autopilot.merge.failed.exit_code", { code: result.exitCode ?? "unknown" });
  const hint = t(selectMergeFailureHint(result));
  const lines = [
    t("autopilot.merge.failed.header", { project }),
    t("autopilot.merge.line.target", { target }),
    t("autopilot.merge.failed.message", { message: detail }),
    t("autopilot.merge.failed.hint", { hint }),
  ];
  return truncateMergeText(lines.join("\n"));
}

export interface RunMergeFlowParams {
  telegram: MergeTelegram;
  service: MergeService;
  project: { root: string; name: string };
  parsed: ParsedMergeArgs;
  progressIntervalMs?: number | undefined;
}

async function sendFinalMessage(telegram: MergeTelegram, text: string): Promise<void> {
  try {
    await telegram.send(text);
  } catch (error) {
    logger.warn("[AutopilotMerge] Failed to send final merge message", error);
  }
}

/**
 * Run a merge with a silent progress message (edited with elapsed time every
 * ~10s, serialized), then one normal final notification.
 */
export async function runMergeFlow(params: RunMergeFlowParams): Promise<MergeRunResult> {
  const { telegram, service, project, parsed } = params;
  const timeoutMinutes = resolveMergeTimeoutMinutes(parsed, service.config);

  if (service.isRunning(project.root)) {
    const busy: MergeRunResult = {
      status: "busy",
      projectRoot: project.root,
      projectName: project.name,
      target: parsed.target,
      exitCode: null,
      stdout: "",
      stderr: "",
      output: "",
      elapsedMs: 0,
      timedOut: false,
    };
    await sendFinalMessage(
      telegram,
      formatMergeFinalMessage(busy, { project: project.name, target: parsed.target, timeoutMinutes }),
    );
    return busy;
  }

  let progressMessageId: number | undefined;
  try {
    const sent = await telegram.send(
      formatMergeProgressText({
        target: parsed.target,
        project: project.name,
        elapsedSeconds: 0,
      }),
      { disable_notification: true },
    );
    progressMessageId = sent?.message_id;
  } catch (error) {
    logger.warn("[AutopilotMerge] Failed to send progress message", error);
  }

  let finished = false;
  let editChain: Promise<void> = Promise.resolve();
  const queueProgressEdit = (elapsedSeconds: number): Promise<void> => {
    editChain = editChain
      .then(async () => {
        if (finished || progressMessageId === undefined) return;
        try {
          await telegram.edit(
            progressMessageId,
            formatMergeProgressText({
              target: parsed.target,
              project: project.name,
              elapsedSeconds,
            }),
            { disable_notification: true },
          );
        } catch (error) {
          logger.debug("[AutopilotMerge] Progress edit failed", error);
        }
      })
      .catch(() => {});
    return editChain;
  };

  let result: MergeRunResult;
  try {
    result = await service.runMerge({
      projectRoot: project.root,
      projectName: project.name,
      parsed,
      hooks: {
        progressIntervalMs: params.progressIntervalMs,
        onProgress: queueProgressEdit,
      },
    });
  } catch (error) {
    logger.error("[AutopilotMerge] Merge execution threw unexpectedly", error);
    result = {
      status: "failure",
      projectRoot: project.root,
      projectName: project.name,
      target: parsed.target,
      exitCode: null,
      stdout: "",
      stderr: "",
      output: "",
      elapsedMs: 0,
      errorMessage: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }

  finished = true;
  await editChain;

  if (progressMessageId !== undefined) {
    if (telegram.deleteMessage) {
      try {
        await telegram.deleteMessage(progressMessageId);
      } catch (error) {
        logger.debug("[AutopilotMerge] Could not delete progress message", error);
        try {
          await telegram.edit(progressMessageId, t("autopilot.merge.progress_done"), {
            disable_notification: true,
          });
        } catch {
          // Progress message may already be gone.
        }
      }
    } else {
      try {
        await telegram.edit(progressMessageId, t("autopilot.merge.progress_done"), {
          disable_notification: true,
        });
      } catch (error) {
        logger.debug("[AutopilotMerge] Could not update finished progress message", error);
      }
    }
  }

  const finalText = formatMergeFinalMessage(result, {
    project: project.name,
    target: parsed.target,
    timeoutMinutes,
  });
  await sendFinalMessage(telegram, finalText);
  return result;
}
