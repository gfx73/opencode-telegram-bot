import type { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { loadSessionBrowserPage } from "../../app/services/session-browser-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { buildSessionBrowserMenuView } from "../menus/session-browser-menu.js";
import { bindSessionDirectories } from "../menus/session-selection-menu.js";
import { replyWithInlineMenu } from "../menus/inline-menu.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";

export async function recentCommand(
  ctx: CommandContext<Context>,
  deps: Pick<
    AppContainer,
    "interactionManager" | "attachManager" | "foregroundSessionState"
  >,
): Promise<void> {
  try {
    if (isForegroundBusy(deps)) {
      await replyBusyBlocked(ctx);
      return;
    }
    const page = await loadSessionBrowserPage({
      scope: "all",
      page: 0,
      pageSize: config.bot.sessionsListLimit,
    });
    const rows = page.rows;
    if (!rows.length) {
      await ctx.reply(t("recent.empty"));
      return;
    }
    const { text, keyboard, deleteRevision } = buildSessionBrowserMenuView(page);
    await replyWithInlineMenu(
      ctx,
      {
        menuKind: "recent",
        text,
        keyboard,
        metadata: {
          scope: "all",
          sessionIds: rows.map(({ session }) => session.id),
          directories: rows.map(({ session }) => session.directory),
          sessionDirectories: bindSessionDirectories(rows.map(({ session }) => session)),
          // autopilot hook: bind rendered delete rows to the active menu state (M4).
          sessionDeleteRevision: deleteRevision,
        },
      },
      deps,
    );
  } catch (error) {
    logger.error("[Recent] Failed to load sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}
