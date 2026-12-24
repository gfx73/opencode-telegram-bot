/**
 * Explicit, owner-confirmed deletion of OpenCode sessions from the session and
 * recent menus. Confirmation is a separate message; the original menu and
 * current selection stay untouched until the owner confirms.
 */
import { InlineKeyboard, type Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import type { InteractionState } from "../../app/types/interaction.js";
import type { SessionInfo } from "../../app/types/session.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { getCurrentProject, getCurrentSession } from "../../app/stores/settings-store.js";
import { clearSession } from "../../app/services/session-service.js";
import { detachAttachedSession } from "../../app/services/attach-service.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";
import { searchSessions } from "../../app/services/session-list-service.js";
import { loadSessionBrowserPage } from "../../app/services/session-browser-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { clearPromptResponseMode } from "../handlers/prompt.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { alert, cancelMenu, notify } from "./feedback.js";
import { appendInlineMenuCancelButton } from "../menus/inline-menu.js";
import {
  bindSessionDirectories,
  buildSessionSearchView,
} from "../menus/session-selection-menu.js";
import { buildSessionBrowserMenuView } from "../menus/session-browser-menu.js";
import { opencodeClient } from "../../opencode/client.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import type { I18nKey } from "../../i18n/en.js";
import { logger } from "../../utils/logger.js";
import {
  isSessionNotFoundError,
  parseSessionDeleteCallback,
  sessionDeleteAskCallbackData,
  sessionDeleteCancelCallbackData,
  sessionDeleteCloseCallbackData,
  sessionDeleteConfirmCallbackData,
  sessionDeleteConfirmations,
  SESSION_DELETE_CALLBACK_PREFIX,
  type SessionDeleteClaimFailureReason,
  type SessionDeletePendingConfirmation,
} from "../../app/services/session-delete-service.js";
import {
  clearSessionDeletePicker,
  getSessionDeleteMenu,
  setSessionDeletePicker,
  type SessionDeleteMenuEntry,
} from "../menus/session-delete-menu.js";

export type SessionDeleteCallbackDeps = Pick<
  AppContainer,
  | "assistantRunState"
  | "attachManager"
  | "foregroundSessionState"
  | "goalManager"
  | "interactionManager"
  | "keyboardManager"
  | "manualCompaction"
  | "resetAggregator"
  | "resetInteractions"
  | "sessionMetricsManager"
>;

function getCallbackMessageId(ctx: Context): number | null {
  const message = ctx.callbackQuery?.message;
  if (!message || !("message_id" in message)) return null;
  return typeof message.message_id === "number" ? message.message_id : null;
}

function getCallbackChatId(ctx: Context): number | null {
  const id = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
  return typeof id === "number" ? id : null;
}

function getCallbackUserId(ctx: Context): number | null {
  const id = ctx.from?.id ?? ctx.callbackQuery?.from?.id;
  return typeof id === "number" ? id : null;
}

function claimErrorKey(reason: SessionDeleteClaimFailureReason): I18nKey {
  switch (reason) {
    case "expired":
      return "sessions.delete.callback.expired";
    case "used":
      return "sessions.delete.callback.used";
    case "foreign":
      return "sessions.delete.callback.foreign";
    case "inactive":
      return "inline.inactive_callback";
    case "unknown":
    default:
      return "sessions.delete.callback.unknown";
  }
}

function isMenuActiveForRevision(
  state: InteractionState | null,
  menu: SessionDeleteMenuEntry,
  messageId: number | null,
): boolean {
  if (!state || messageId === null) return false;
  if (menu.kind === "session-search") {
    return (
      state.kind === "custom" &&
      state.metadata.flow === "session-search" &&
      state.metadata.stage === "results" &&
      state.metadata.messageId === messageId &&
      state.metadata.sessionDeleteRevision === menu.revision
    );
  }
  return (
    state.kind === "inline" &&
    state.metadata.menuKind === menu.kind &&
    state.metadata.messageId === messageId &&
    state.metadata.sessionDeleteRevision === menu.revision
  );
}

const DISPLAY_ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const DISPLAY_CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function displayTitle(title: string, maxLength: number): string {
  const cleaned = formatSessionTitle(title)
    .replace(DISPLAY_ANSI_PATTERN, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(DISPLAY_CONTROL_PATTERN, "")
    .replace(/\t/g, " ")
    .replace(/[ \u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, Math.max(0, maxLength));
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function confirmationText(title: string): string {
  return t("sessions.delete.confirm.text", { title: displayTitle(title, 200) });
}

function pickerRowLabel(index: number, title: string): string {
  const prefix = `🗑 ${index + 1}. `;
  const maxTitleLength = 64 - [...prefix].length;
  return `${prefix}${displayTitle(title || t("pinned.default_session_title"), maxTitleLength)}`;
}

function activeMenuMessageId(state: InteractionState | null): number | null {
  const messageId = state?.metadata.messageId;
  return typeof messageId === "number" ? messageId : null;
}

async function deletePickerMessage(ctx: Context, menu: SessionDeleteMenuEntry): Promise<void> {
  if (menu.pickerMessageId === undefined || menu.pickerChatId === undefined) {
    return;
  }
  const chatId = menu.pickerChatId;
  const messageId = menu.pickerMessageId;
  clearSessionDeletePicker(menu);
  await ctx.api.deleteMessage(chatId, messageId).catch((error) => {
    logger.debug("[SessionDelete] Could not delete the delete picker message:", error);
  });
}

async function deleteConfirmationMessage(ctx: Context): Promise<void> {
  await ctx.deleteMessage().catch((error) => {
    logger.debug("[SessionDelete] Could not delete confirmation message:", error);
  });
}

type SessionLookupResult =
  | {
      kind: "found";
      session: NonNullable<Awaited<ReturnType<typeof opencodeClient.session.get>>["data"]>;
    }
  | { kind: "not_found" }
  | { kind: "error"; error: unknown };

async function lookupSession(
  pending: SessionDeletePendingConfirmation,
): Promise<SessionLookupResult> {
  try {
    const { data, error } = await opencodeClient.session.get({
      sessionID: pending.sessionId,
      directory: pending.directory,
    });
    if (isSessionNotFoundError(error)) return { kind: "not_found" };
    if (error) return { kind: "error", error };
    if (!data || data.id !== pending.sessionId) return { kind: "not_found" };
    return { kind: "found", session: data };
  } catch (error) {
    if (isSessionNotFoundError(error)) return { kind: "not_found" };
    return { kind: "error", error };
  }
}

async function cleanupCurrentSession(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
  currentSession: SessionInfo,
): Promise<void> {
  detachAttachedSession("session_delete", deps);
  clearPromptResponseMode(currentSession.id);
  deps.foregroundSessionState.markIdle(currentSession.id);
  deps.assistantRunState.clearRun(currentSession.id, "session_delete");
  deps.resetInteractions("session_delete");
  clearSession();

  if (ctx.chat) {
    deps.keyboardManager.initialize(ctx.api, ctx.chat.id);
  }
  await deps.sessionMetricsManager.refreshContextLimit();
  const contextLimit = deps.sessionMetricsManager.getContextLimit();
  deps.keyboardManager.updateContext(0, contextLimit);
  if (ctx.chat && typeof deps.keyboardManager.sendKeyboardUpdate === "function") {
    await deps.keyboardManager.sendKeyboardUpdate(ctx.chat.id).catch((error) => {
      logger.debug("[SessionDelete] Could not update the main keyboard:", error);
    });
  }
}

function restoreInteractionSnapshot(
  deps: SessionDeleteCallbackDeps,
  snapshot: InteractionState | null,
): void {
  if (
    !snapshot ||
    deps.interactionManager.getSnapshot() ||
    (snapshot.kind !== "inline" && snapshot.kind !== "custom")
  ) {
    return;
  }
  deps.interactionManager.start({
    kind: snapshot.kind,
    expectedInput: snapshot.expectedInput,
    allowedCommands: snapshot.allowedCommands,
    metadata: { ...snapshot.metadata },
  });
}

function clearMatchingInteraction(
  deps: SessionDeleteCallbackDeps,
  pending: SessionDeletePendingConfirmation,
  menu: SessionDeleteMenuEntry,
): void {
  const current = deps.interactionManager.getSnapshot();
  if (current && isMenuActiveForRevision(current, menu, pending.menuMessageId)) {
    deps.interactionManager.clear(`${pending.menuKind}_delete_empty`);
  }
}

function applyMenuInteraction(
  deps: SessionDeleteCallbackDeps,
  pending: SessionDeletePendingConfirmation,
  wasCurrent: boolean,
  baseInteraction: InteractionState,
  metadata: Record<string, unknown>,
): void {
  const kind = pending.menuKind === "session-search" ? "custom" : "inline";
  if (wasCurrent || !deps.interactionManager.getSnapshot()) {
    deps.interactionManager.start({
      kind,
      expectedInput: "callback",
      allowedCommands: pending.menuKind === "session-search" ? [] : baseInteraction.allowedCommands,
      metadata,
    });
    return;
  }
  const current = deps.interactionManager.getSnapshot();
  if (current && current.kind === kind) {
    deps.interactionManager.transition({ metadata });
  }
}

async function refreshMenuAfterDelete(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
  pending: SessionDeletePendingConfirmation,
  menu: SessionDeleteMenuEntry,
  wasCurrent: boolean,
  baseInteraction: InteractionState | null,
): Promise<void> {
  if (!baseInteraction) return;
  if (!wasCurrent) {
    const current = deps.interactionManager.getSnapshot();
    if (!current || !isMenuActiveForRevision(current, menu, pending.menuMessageId)) {
      return;
    }
  }

  const { chatId } = pending;
  const messageId = pending.menuMessageId;
  try {
    if (menu.kind === "session") {
      const project = getCurrentProject();
      if (!project) return;
      const pageSize = menu.refresh.pageSize || config.bot.sessionsListLimit;
      let page = menu.refresh.page;
      let browserPage = await loadSessionBrowserPage({
        scope: "project",
        project,
        page,
        pageSize,
      });
      while (page > 0 && browserPage.rows.length === 0) {
        page -= 1;
        browserPage = await loadSessionBrowserPage({
          scope: "project",
          project,
          page,
          pageSize,
        });
      }
      if (browserPage.rows.length === 0) {
        const emptyText = t(
          isProjectFolderAllowed(project.worktree) ? "sessions.empty" : "sessions.empty_filtered",
        );
        await ctx.api.editMessageText(chatId, messageId, emptyText, {
          reply_markup: { inline_keyboard: [] },
        });
        clearMatchingInteraction(deps, pending, menu);
        return;
      }
      const rows = browserPage.rows;
      const view = buildSessionBrowserMenuView(browserPage);
      appendInlineMenuCancelButton(view.keyboard, "session");
      await ctx.api.editMessageText(chatId, messageId, view.text, {
        reply_markup: view.keyboard,
      });
      applyMenuInteraction(deps, pending, wasCurrent, baseInteraction, {
        ...baseInteraction.metadata,
        menuKind: "session",
        messageId,
        scope: "project",
        sessionIds: rows.map(({ session }) => session.id),
        directories: rows.map(({ session }) => session.directory),
        sessionDirectories: bindSessionDirectories(rows.map(({ session }) => session)),
        sessionDeleteRevision: view.deleteRevision,
      });
      return;
    }

    if (menu.kind === "recent") {
      const pageSize = menu.refresh.pageSize || config.bot.sessionsListLimit;
      let page = menu.refresh.page;
      let browserPage = await loadSessionBrowserPage({ scope: "all", page, pageSize });
      while (page > 0 && browserPage.rows.length === 0) {
        page -= 1;
        browserPage = await loadSessionBrowserPage({ scope: "all", page, pageSize });
      }
      if (browserPage.rows.length === 0) {
        await ctx.api.editMessageText(chatId, messageId, t("recent.empty"), {
          reply_markup: { inline_keyboard: [] },
        });
        clearMatchingInteraction(deps, pending, menu);
        return;
      }
      const rows = browserPage.rows;
      const view = buildSessionBrowserMenuView(browserPage);
      appendInlineMenuCancelButton(view.keyboard, "recent");
      await ctx.api.editMessageText(chatId, messageId, view.text, {
        reply_markup: view.keyboard,
      });
      applyMenuInteraction(deps, pending, wasCurrent, baseInteraction, {
        ...baseInteraction.metadata,
        menuKind: "recent",
        messageId,
        scope: "all",
        sessionIds: rows.map(({ session }) => session.id),
        directories: rows.map(({ session }) => session.directory),
        sessionDirectories: bindSessionDirectories(rows.map(({ session }) => session)),
        sessionDeleteRevision: view.deleteRevision,
      });
      return;
    }

    const project = getCurrentProject();
    if (!project) return;
    const query = menu.refresh.query ?? "";
    const pageSize = menu.refresh.pageSize || config.bot.sessionsListLimit;
    const sessions = await searchSessions(project, query, () => true);
    const maxPage = sessions.length === 0 ? 0 : Math.floor((sessions.length - 1) / pageSize);
    const page = Math.min(menu.refresh.page, maxPage);
    const view = buildSessionSearchView(sessions, query, page, pageSize);
    await ctx.api.editMessageText(chatId, messageId, view.text, {
      reply_markup: view.keyboard,
    });
    applyMenuInteraction(deps, pending, wasCurrent, baseInteraction, {
      ...baseInteraction.metadata,
      flow: "session-search",
      stage: "results",
      query,
      messageId,
      chatId,
      ids: sessions.map((session) => session.id),
      sessionDirectories: bindSessionDirectories(sessions),
      rowRevision: view.rowRevision,
      sessionDeleteRevision: view.deleteRevision,
    });
  } catch (error) {
    logger.warn("[SessionDelete] Failed to refresh the session menu after deletion:", error);
  }
}

async function handleDeletePick(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
  revision: string,
): Promise<boolean> {
  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const menu = getSessionDeleteMenu(revision);
  const messageId = getCallbackMessageId(ctx);
  const chatId = getCallbackChatId(ctx);
  const state = deps.interactionManager.getSnapshot();
  if (
    !menu ||
    messageId === null ||
    chatId === null ||
    !isMenuActiveForRevision(state, menu, messageId)
  ) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  const keyboard = new InlineKeyboard();
  menu.rows.forEach((row, index) => {
    keyboard
      .text(pickerRowLabel(index, row.title), sessionDeleteAskCallbackData(revision, index))
      .row();
  });
  keyboard.text(t("inline.button.cancel"), sessionDeleteCloseCallbackData(revision));

  await deletePickerMessage(ctx, menu);
  await ctx.answerCallbackQuery().catch(() => {});
  try {
    const sent = await ctx.reply(t("sessions.delete.picker_title"), { reply_markup: keyboard });
    setSessionDeletePicker(menu, chatId, sent.message_id);
  } catch (error) {
    logger.error("[SessionDelete] Failed to send delete picker:", error);
    await ctx.reply(t("sessions.delete.error")).catch(() => {});
  }
  return true;
}

async function handleDeleteClose(ctx: Context, revision: string): Promise<boolean> {
  const menu = getSessionDeleteMenu(revision);
  const messageId = getCallbackMessageId(ctx);
  const chatId = getCallbackChatId(ctx);
  if (
    !menu ||
    messageId === null ||
    chatId === null ||
    menu.pickerMessageId !== messageId ||
    menu.pickerChatId !== chatId
  ) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  await ctx.answerCallbackQuery().catch(() => {});
  await deletePickerMessage(ctx, menu);
  return true;
}

async function handleDeleteAsk(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
  revision: string,
  index: number,
): Promise<boolean> {
  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const menu = getSessionDeleteMenu(revision);
  const callbackMessageId = getCallbackMessageId(ctx);
  const chatId = getCallbackChatId(ctx);
  const userId = getCallbackUserId(ctx);
  const state = deps.interactionManager.getSnapshot();
  const menuMessageId = activeMenuMessageId(state);
  const fromPicker =
    menu !== undefined &&
    callbackMessageId !== null &&
    chatId !== null &&
    menu.pickerMessageId === callbackMessageId &&
    menu.pickerChatId === chatId;
  const fromMenu = callbackMessageId !== null && callbackMessageId === menuMessageId;
  const row = menu?.rows[index];
  if (
    !menu ||
    !row ||
    menuMessageId === null ||
    chatId === null ||
    userId === null ||
    !isMenuActiveForRevision(state, menu, menuMessageId) ||
    (!fromMenu && !fromPicker)
  ) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  const pending = sessionDeleteConfirmations.create({
    chatId,
    userId,
    menuKind: menu.kind,
    menuMessageId,
    revision: menu.revision,
    sessionId: row.sessionId,
    directory: row.directory,
    title: row.title,
  });
  const keyboard = new InlineKeyboard()
    .text(
      t("sessions.delete.confirm.button"),
      sessionDeleteConfirmCallbackData(pending.token),
    )
    .text(t("inline.button.cancel"), sessionDeleteCancelCallbackData(pending.token));

  await ctx.answerCallbackQuery().catch(() => {});
  try {
    const sent = await ctx.reply(confirmationText(row.title), { reply_markup: keyboard });
    pending.confirmMessageId = sent.message_id;
  } catch (error) {
    logger.error("[SessionDelete] Failed to send delete confirmation:", error);
    sessionDeleteConfirmations.complete(pending.token, "superseded");
    await ctx.reply(t("sessions.delete.error")).catch(() => {});
  }
  return true;
}

async function handleDeleteCancel(ctx: Context, token: string): Promise<boolean> {
  const chatId = getCallbackChatId(ctx);
  const userId = getCallbackUserId(ctx);
  const messageId = getCallbackMessageId(ctx);
  if (chatId === null || userId === null || messageId === null) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }
  const claim = sessionDeleteConfirmations.claim(token, "cancel", {
    chatId,
    userId,
    messageId,
  });
  if (!claim.ok) {
    await alert(ctx, claimErrorKey(claim.reason));
    return true;
  }
  await cancelMenu(ctx);
  return true;
}

async function handleDeleteConfirm(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
  token: string,
): Promise<boolean> {
  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const chatId = getCallbackChatId(ctx);
  const userId = getCallbackUserId(ctx);
  const messageId = getCallbackMessageId(ctx);
  if (chatId === null || userId === null || messageId === null) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  const claim = sessionDeleteConfirmations.claim(token, "confirm", {
    chatId,
    userId,
    messageId,
  });
  if (!claim.ok) {
    await alert(ctx, claimErrorKey(claim.reason));
    return true;
  }
  const pending = claim.pending;
  const menu = getSessionDeleteMenu(pending.revision);
  if (
    !menu ||
    menu.kind !== pending.menuKind ||
    !isMenuActiveForRevision(
      deps.interactionManager.getSnapshot(),
      menu,
      pending.menuMessageId,
    )
  ) {
    sessionDeleteConfirmations.complete(token, "cancelled");
    await alert(ctx, "inline.inactive_callback");
    return true;
  }
  const baseInteraction = deps.interactionManager.getSnapshot();

  const lookup = await lookupSession(pending);
  if (lookup.kind === "not_found") {
    sessionDeleteConfirmations.complete(token, "confirmed");
    const currentSession = getCurrentSession();
    const wasCurrent = currentSession?.id === pending.sessionId;
    if (wasCurrent && currentSession) {
      await cleanupCurrentSession(ctx, deps, currentSession);
    }
    await refreshMenuAfterDelete(ctx, deps, pending, menu, wasCurrent, baseInteraction);
    await deletePickerMessage(ctx, menu);
    await deleteConfirmationMessage(ctx);
    await notify(ctx, "sessions.delete.already_deleted");
    return true;
  }
  if (lookup.kind === "error") {
    sessionDeleteConfirmations.release(token);
    logger.error(
      `[SessionDelete] Failed to load session ${pending.sessionId} before deletion:`,
      lookup.error,
    );
    await alert(ctx, "sessions.delete.error");
    return true;
  }
  const session = lookup.session;
  if (!isMenuActiveForRevision(deps.interactionManager.getSnapshot(), menu, pending.menuMessageId)) {
    sessionDeleteConfirmations.complete(token, "cancelled");
    await alert(ctx, "inline.inactive_callback");
    return true;
  }
  if (isForegroundBusy(deps)) {
    sessionDeleteConfirmations.release(token);
    await replyBusyBlocked(ctx);
    return true;
  }

  if (!isMenuActiveForRevision(deps.interactionManager.getSnapshot(), menu, pending.menuMessageId)) {
    sessionDeleteConfirmations.complete(token, "cancelled");
    await alert(ctx, "inline.inactive_callback");
    return true;
  }
  if (isForegroundBusy(deps)) {
    sessionDeleteConfirmations.release(token);
    await replyBusyBlocked(ctx);
    return true;
  }

  const currentSession = getCurrentSession();
  const isCurrent = currentSession?.id === session.id;
  if (isCurrent && currentSession) {
    await cleanupCurrentSession(ctx, deps, currentSession);
  }

  let deleteError: unknown;
  try {
    const result = (await opencodeClient.session.delete({
      sessionID: session.id,
      directory: session.directory,
    })) as { error?: unknown } | undefined;
    deleteError = result?.error;
  } catch (error) {
    deleteError = error;
  }

  if (deleteError) {
    if (isSessionNotFoundError(deleteError)) {
      sessionDeleteConfirmations.complete(token, "confirmed");
      await refreshMenuAfterDelete(ctx, deps, pending, menu, isCurrent, baseInteraction);
      await deletePickerMessage(ctx, menu);
      await deleteConfirmationMessage(ctx);
      await notify(ctx, "sessions.delete.already_deleted");
      return true;
    }
    logger.error(`[SessionDelete] Failed to delete session ${session.id}:`, deleteError);
    sessionDeleteConfirmations.release(token);
    if (isCurrent) restoreInteractionSnapshot(deps, baseInteraction);
    await alert(ctx, "sessions.delete.error");
    return true;
  }

  sessionDeleteConfirmations.complete(token, "confirmed");
  await refreshMenuAfterDelete(ctx, deps, pending, menu, isCurrent, baseInteraction);
  await deletePickerMessage(ctx, menu);
  await deleteConfirmationMessage(ctx);
  await notify(ctx, "sessions.delete.success", {
    title: displayTitle(session.title || pending.title, 120),
  });
  return true;
}

export async function handleSessionDeleteCallback(
  ctx: Context,
  deps: SessionDeleteCallbackDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data || !data.startsWith(SESSION_DELETE_CALLBACK_PREFIX)) {
    return false;
  }
  const parsed = parseSessionDeleteCallback(data);
  if (!parsed) {
    await alert(ctx, "sessions.delete.callback.unknown");
    return true;
  }
  if (parsed.action === "pick") {
    return handleDeletePick(ctx, deps, parsed.revision);
  }
  if (parsed.action === "close") {
    return handleDeleteClose(ctx, parsed.revision);
  }
  if (parsed.action === "ask") {
    return handleDeleteAsk(ctx, deps, parsed.revision, parsed.index);
  }
  if (parsed.action === "cancel") {
    return handleDeleteCancel(ctx, parsed.token);
  }
  return handleDeleteConfirm(ctx, deps, parsed.token);
}
