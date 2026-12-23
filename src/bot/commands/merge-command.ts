import type { CommandContext, Context } from "grammy";
import { InlineKeyboard } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { parseCommandArguments } from "../../autopilot/job-command-helpers.js";
import {
  buildMergeRunnerFlags,
  isMergeTaskModeEnv,
  mergeCallbackData,
  parseMergeArgs,
  type MergeProjectErrorReason,
} from "../../autopilot/merge-service.js";
import {
  createMergeTelegram,
  formatMergeConfirmation,
  runMergeFlow,
} from "../../autopilot/merge-flow.js";
import { sanitizeText } from "../../autopilot/sanitize.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";

export type MergeCommandDeps = Pick<AppContainer, "autopilotMergeService">;

export interface MergeCommandOptions {
  getProject?: () => { worktree?: string | undefined; name?: string | undefined } | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  progressIntervalMs?: number | undefined;
}

export function mergeProjectErrorText(reason: MergeProjectErrorReason): string {
  switch (reason) {
    case "disabled":
      return t("autopilot.merge.disabled");
    case "no_project":
      return t("autopilot.merge.no_project");
    case "missing_folder":
      return t("autopilot.merge.project_missing");
    case "not_git":
      return t("autopilot.merge.not_git");
    case "not_allowed":
      return t("autopilot.merge.project_not_allowed");
  }
}

export async function mergeCommand(
  ctx: CommandContext<Context>,
  deps: MergeCommandDeps,
  options: MergeCommandOptions = {},
): Promise<void> {
  const service = deps.autopilotMergeService;
  const env = options.env ?? process.env;
  if (isMergeTaskModeEnv(env)) {
    await ctx.reply(t("autopilot.merge.task_mode"));
    return;
  }

  const rawArgs = parseCommandArguments(ctx.message?.text, "merge");
  if (!rawArgs) {
    await ctx.reply(t("autopilot.merge.usage"));
    return;
  }
  const parsedResult = parseMergeArgs(rawArgs);
  if (!parsedResult.ok) {
    if (parsedResult.error === "invalid_target") {
      await ctx.reply(`${t("autopilot.merge.invalid_target")}\n${t("autopilot.merge.usage")}`);
    } else {
      await ctx.reply(t("autopilot.merge.usage"));
    }
    return;
  }
  const parsed = parsedResult.value;

  let resolution;
  try {
    resolution = await service.resolveProject((options.getProject ?? getCurrentProject)());
  } catch (error) {
    logger.error("[AutopilotMerge] Failed to resolve project for /merge", error);
    await ctx.reply(t("autopilot.merge.project_missing"));
    return;
  }
  if (!resolution.ok) {
    await ctx.reply(mergeProjectErrorText(resolution.reason));
    return;
  }
  const project = resolution.project;
  if (!ctx.chat || !ctx.from) {
    await ctx.reply(t("autopilot.merge.no_project"));
    return;
  }

  if (service.isRunning(project.root)) {
    await ctx.reply(
      t("autopilot.merge.busy", {
        project: sanitizeText(project.name, { maxLength: 120 }),
      }),
    );
    return;
  }

  if (!service.config.confirmation) {
    try {
      const telegram = createMergeTelegram(ctx);
      await runMergeFlow({
        telegram,
        service,
        project: { root: project.root, name: project.name },
        parsed,
        progressIntervalMs: options.progressIntervalMs,
      });
    } catch (error) {
      logger.error("[AutopilotMerge] Direct merge execution failed", error);
      await ctx.reply(t("autopilot.merge.project_missing"));
    }
    return;
  }

  const flags = buildMergeRunnerFlags(parsed, service.config);
  const pending = service.confirmations.create({
    chatId: ctx.chat.id,
    userId: ctx.from.id,
    projectRoot: project.root,
    projectName: project.name,
    activeWorktree: project.activeWorktree,
    target: parsed.target,
    parsed,
    flags,
  });
  const text = formatMergeConfirmation(pending);
  const keyboard = new InlineKeyboard()
    .text(t("autopilot.merge.button.confirm"), mergeCallbackData("confirm", pending.token))
    .text(t("autopilot.merge.button.cancel"), mergeCallbackData("cancel", pending.token));
  const sent = await ctx.reply(text, { reply_markup: keyboard });
  if (sent && typeof sent === "object" && "message_id" in sent) {
    const messageId = (sent as { message_id?: number }).message_id;
    if (typeof messageId === "number") pending.messageId = messageId;
  }
}
