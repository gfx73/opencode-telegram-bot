import { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { fetchSessionTitle, getCurrentSession } from "../../app/services/session-service.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { leaveSessionOnSwitch } from "../../app/services/session-leave-service.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";

export type DetachCommandDeps = Pick<
  AppContainer,
  | "assistantRunState"
  | "attachManager"
  | "foregroundSessionState"
  | "goalManager"
  | "keyboardManager"
  | "manualCompaction"
  | "resetAggregator"
  | "resetInteractions"
  | "sessionMetricsManager"
>;

export async function detachCommand(
  ctx: CommandContext<Context>,
  deps: DetachCommandDeps,
): Promise<void> {
  try {
    const currentProject = getCurrentProject();
    if (!currentProject) {
      await ctx.reply(t("detach.project_not_selected"));
      return;
    }

    const currentSession = getCurrentSession();
    if (!currentSession) {
      await ctx.reply(t("detach.no_active_session"));
      return;
    }

    const title = await fetchSessionTitle(currentSession);

    // What waits for the running turn stays with the session: clearing it below then
    // finds nothing to withdraw.
    await leaveSessionOnSwitch(currentSession, deps, "detach_command");

    if (ctx.chat) {
      deps.keyboardManager.initialize(ctx.api, ctx.chat.id);
    }

    await deps.sessionMetricsManager.refreshContextLimit();
    const contextLimit = deps.sessionMetricsManager.getContextLimit();
    deps.keyboardManager.updateContext(0, contextLimit);

    const keyboard = deps.keyboardManager.getKeyboard();

    logger.info(
      `[Detach] Detached from session: id=${currentSession.id}, title="${currentSession.title}", project=${currentProject.worktree}`,
    );

    await ctx.reply(t("detach.success", { title: formatSessionTitle(title) }), {
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  } catch (error) {
    logger.error("[Detach] Failed to detach from current session:", error);
    await ctx.reply(t("detach.error"));
  }
}
