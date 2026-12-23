import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import {
  MERGE_CALLBACK_PREFIX,
  isMergeTaskModeEnv,
  parseMergeCallbackData,
  type MergeConfirmationConsumeResult,
} from "../../autopilot/merge-service.js";
import { createMergeTelegram, runMergeFlow } from "../../autopilot/merge-flow.js";
import { sanitizeText } from "../../autopilot/sanitize.js";
import { t } from "../../i18n/index.js";
import type { I18nKey } from "../../i18n/en.js";
import { logger } from "../../utils/logger.js";

export type MergeCallbackDeps = Pick<AppContainer, "autopilotMergeService">;

export interface MergeCallbackOptions {
  env?: NodeJS.ProcessEnv | undefined;
  progressIntervalMs?: number | undefined;
}

function callbackErrorKey(reason: MergeConfirmationConsumeResult & { ok: false }): I18nKey {
  switch (reason.reason) {
    case "expired":
      return "autopilot.merge.callback.expired";
    case "used":
      return "autopilot.merge.callback.used";
    case "foreign":
      return "autopilot.merge.callback.foreign";
    case "unknown":
    default:
      return "autopilot.merge.callback.unknown";
  }
}

async function answerFailure(
  ctx: Context,
  reason: MergeConfirmationConsumeResult & { ok: false },
): Promise<void> {
  await ctx
    .answerCallbackQuery({ text: t(callbackErrorKey(reason)), show_alert: true })
    .catch(() => {});
}

async function clearInlineKeyboard(ctx: Context, text: string): Promise<void> {
  try {
    await ctx.editMessageText(text, { reply_markup: { inline_keyboard: [] } });
  } catch (error) {
    logger.debug("[AutopilotMerge] Could not edit merge confirmation message", error);
  }
}

export async function handleMergeCallback(
  ctx: Context,
  deps: MergeCallbackDeps,
  options: MergeCallbackOptions = {},
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data || !data.startsWith(MERGE_CALLBACK_PREFIX)) {
    return false;
  }

  const service = deps.autopilotMergeService;
  const parsedCallback = parseMergeCallbackData(data);
  if (!parsedCallback) {
    await ctx
      .answerCallbackQuery({
        text: t("autopilot.merge.callback.unknown"),
        show_alert: true,
      })
      .catch(() => {});
    return true;
  }

  const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
  const userId = ctx.from?.id ?? ctx.callbackQuery?.from?.id;
  if (typeof chatId !== "number" || typeof userId !== "number") {
    await ctx
      .answerCallbackQuery({
        text: t("autopilot.merge.callback.unknown"),
        show_alert: true,
      })
      .catch(() => {});
    return true;
  }

  try {
    const consumed = service.confirmations.consume(parsedCallback.token, parsedCallback.action, {
      chatId,
      userId,
    });
    if (!consumed.ok) {
      await answerFailure(ctx, consumed);
      return true;
    }
    const pending = consumed.pending;

    if (parsedCallback.action === "cancel") {
      await ctx.answerCallbackQuery().catch(() => {});
      await clearInlineKeyboard(
        ctx,
        t("autopilot.merge.cancelled", {
          target: sanitizeText(pending.target, { maxLength: 200 }),
          project: sanitizeText(pending.projectName, { maxLength: 120 }),
        }),
      );
      return true;
    }

    await ctx.answerCallbackQuery().catch(() => {});
    const env = options.env ?? process.env;
    if (isMergeTaskModeEnv(env)) {
      await clearInlineKeyboard(ctx, t("autopilot.merge.task_mode"));
      return true;
    }

    await clearInlineKeyboard(
      ctx,
      t("autopilot.merge.started", {
        target: sanitizeText(pending.target, { maxLength: 200 }),
        project: sanitizeText(pending.projectName, { maxLength: 120 }),
      }),
    );

    try {
      const telegram = createMergeTelegram(ctx);
      await runMergeFlow({
        telegram,
        service,
        project: { root: pending.projectRoot, name: pending.projectName },
        parsed: pending.parsed,
        progressIntervalMs: options.progressIntervalMs,
      });
    } catch (error) {
      logger.error("[AutopilotMerge] Confirmed merge flow failed", error);
    }
    return true;
  } catch (error) {
    logger.error("[AutopilotMerge] Failed to handle merge callback", error);
    await ctx.answerCallbackQuery({ text: t("callback.processing_error") }).catch(() => {});
    return true;
  }
}
