import { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { replyWithInlineMenu } from "../menus/inline-menu.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { logger } from "../../utils/logger.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { bindSessionDirectories } from "../menus/session-selection-menu.js";
import { buildSessionBrowserMenuView } from "../menus/session-browser-menu.js";
import { loadSessionBrowserPage } from "../../app/services/session-browser-service.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";

export type SessionsCommandDeps = Pick<
  AppContainer,
  "attachManager" | "foregroundSessionState" | "interactionManager"
>;

export async function sessionsCommand(
  ctx: CommandContext<Context>,
  deps: SessionsCommandDeps,
) {
  try {
    if (isForegroundBusy(deps)) {
      await replyBusyBlocked(ctx);
      return;
    }

    const pageSize = config.bot.sessionsListLimit;
    const currentProject = getCurrentProject();

    if (!currentProject) {
      await ctx.reply(t("sessions.project_not_selected"));
      return;
    }

    logger.debug(`[Sessions] Fetching sessions for directory: ${currentProject.worktree}`);

    const firstPage = await loadSessionBrowserPage({
      scope: "project",
      project: currentProject,
      page: 0,
      pageSize,
    });
    const rows = firstPage.rows;

    logger.debug(`[Sessions] Found ${rows.length} sessions on page 1`);
    rows.forEach(({ session }) => {
      logger.debug(`[Sessions] Session: ${session.title} | ${session.directory}`);
    });

    if (rows.length === 0) {
      await ctx.reply(
        t(isProjectFolderAllowed(currentProject.worktree) ? "sessions.empty" : "sessions.empty_filtered"),
      );
      return;
    }

    const { text, keyboard, deleteRevision } = buildSessionBrowserMenuView(firstPage);

    await replyWithInlineMenu(ctx, {
      menuKind: "session",
      text,
      keyboard,
      metadata: {
        scope: "project",
        sessionIds: rows.map(({ session }) => session.id),
        directories: rows.map(({ session }) => session.directory),
        sessionDirectories: bindSessionDirectories(rows.map(({ session }) => session)),
        // autopilot hook: bind rendered delete rows to the active menu state (M4).
        sessionDeleteRevision: deleteRevision,
      },
    }, deps);
  } catch (error) {
    logger.error("[Sessions] Error fetching sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}
