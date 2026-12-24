import type { Context } from "grammy";
import { t } from "../../i18n/index.js";
import {
  isReadOnlyDirectory,
  isSessionReadOnly,
  type FolderPresenceCache,
} from "../../app/services/folder-presence-service.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";

export async function isCurrentSessionReadOnly(cache?: FolderPresenceCache): Promise<boolean> {
  const session = getCurrentSession();
  return session ? isSessionReadOnly(session, cache) : false;
}

/** Whether the current session directory, or the selected project without a session, is gone. */
export async function isActiveDirectoryReadOnly(cache?: FolderPresenceCache): Promise<boolean> {
  const directory = getCurrentSession()?.directory ?? getCurrentProject()?.worktree;
  return directory ? isReadOnlyDirectory(directory, cache) : false;
}

export async function replyReadOnlyBlocked(ctx: Context): Promise<void> {
  const text = t("readonly.session_blocked");
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text, show_alert: true }).catch(() => {});
    return;
  }
  await ctx.reply(text).catch(() => {});
}

export async function replyIfReadOnlySession(
  ctx: Context,
  session?: { directory: string } | null,
  cache?: FolderPresenceCache,
): Promise<boolean> {
  const target = session === undefined ? getCurrentSession() : session;
  if (!target || !(await isSessionReadOnly(target, cache))) {
    return false;
  }
  await replyReadOnlyBlocked(ctx);
  return true;
}
