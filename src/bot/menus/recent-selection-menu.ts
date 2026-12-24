import type { InlineKeyboard } from "grammy";
import type { RecentSession, RecentStatus } from "../../app/services/recent-sessions-service.js";
import type { SessionBrowserRow } from "../../app/services/session-browser-service.js";
import { parseSessionUiMetadata } from "../../app/services/session-ui-metadata.js";
import { RECENT_CALLBACK_PREFIX, buildSessionBrowserMenuView } from "./session-browser-menu.js";
export { RECENT_CALLBACK_PREFIX };

export type { RecentStatus };

export function buildRecentMenu(rows: RecentSession[]): {
  text: string;
  keyboard: InlineKeyboard;
  deleteRevision: string;
} {
  const browserRows: SessionBrowserRow[] = rows.map(({ session, status }) => {
    const sessionUi =
      session.sessionUi !== undefined
        ? session.sessionUi
        : parseSessionUiMetadata(session.metadata);
    return {
      session: { ...session, sessionUi },
      kind: sessionUi === null ? "chat" : "task",
      depth: 0,
      status,
      tags: sessionUi?.tags ?? [],
      readOnly: session.readOnly === true,
    };
  });
  return buildSessionBrowserMenuView({
    scope: "all",
    page: 0,
    pageSize: rows.length,
    hasNext: false,
    rows: browserRows,
  });
}
