import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import type { SessionListItem } from "../../../src/app/services/session-list-service.js";
import type { RecentSession } from "../../../src/app/services/recent-sessions-service.js";
import type { SessionBrowserRow } from "../../../src/app/services/session-browser-service.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { t } from "../../../src/i18n/index.js";
import {
  buildSessionSearchView,
  buildSessionSelectionMenuView,
  bindSessionDirectories,
} from "../../../src/bot/menus/session-selection-menu.js";
import { buildRecentMenu } from "../../../src/bot/menus/recent-selection-menu.js";
import {
  SESSION_DELETE_CALLBACK_PREFIX,
  parseSessionDeleteCallback,
  resetSessionDeleteConfirmationsForTests,
  sessionDeleteAskCallbackData,
  sessionDeleteCancelCallbackData,
  sessionDeleteConfirmations,
  sessionDeleteConfirmCallbackData,
} from "../../../src/app/services/session-delete-service.js";
import { resetSessionDeleteMenusForTests } from "../../../src/bot/menus/session-delete-menu.js";
import { handleSessionDeleteCallback } from "../../../src/bot/callbacks/session-delete-callback-handler.js";

const mocked = vi.hoisted(() => ({
  sessionGet: vi.fn(),
  sessionDelete: vi.fn(),
  getCurrentProject: vi.fn(),
  getCurrentSession: vi.fn(),
  clearSession: vi.fn(),
  detachAttachedSession: vi.fn(),
  clearPromptResponseMode: vi.fn(),
  loadSessionBrowserPage: vi.fn(),
  searchSessions: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      get: mocked.sessionGet,
      delete: mocked.sessionDelete,
    },
  },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: mocked.getCurrentProject,
  getCurrentSession: mocked.getCurrentSession,
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  clearSession: mocked.clearSession,
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  detachAttachedSession: mocked.detachAttachedSession,
}));

vi.mock("../../../src/bot/handlers/prompt.js", () => ({
  clearPromptResponseMode: mocked.clearPromptResponseMode,
}));

vi.mock("../../../src/app/services/session-list-service.js", () => ({
  searchSessions: mocked.searchSessions,
}));

vi.mock("../../../src/app/services/session-browser-service.js", () => ({
  loadSessionBrowserPage: mocked.loadSessionBrowserPage,
}));

type SessionRow = SessionListItem;

function makeSession(index: number, overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: `session-${index}`,
    title: `Session ${index}`,
    directory: "/repo",
    time: { created: 1_700_000_000_000 + index },
    readOnly: false,
    ...overrides,
  };
}

function createContext(
  data: string,
  options: {
    chatId?: number;
    userId?: number;
    messageId?: number;
    replyMessageId?: number;
  } = {},
): {
  ctx: Context;
  answerCallbackQuery: ReturnType<typeof vi.fn>;
  editMessageText: ReturnType<typeof vi.fn>;
  apiEditMessageText: ReturnType<typeof vi.fn>;
  deleteMessage: ReturnType<typeof vi.fn>;
  apiDeleteMessage: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
} {
  const chatId = options.chatId ?? 42;
  const userId = options.userId ?? 7;
  const answerCallbackQuery = vi.fn(async () => undefined);
  const editMessageText = vi.fn(async () => true);
  const apiEditMessageText = vi.fn(async () => true);
  const deleteMessage = vi.fn(async () => true);
  const apiDeleteMessage = vi.fn(async () => true);
  const reply = vi.fn(async () => ({
    message_id: options.replyMessageId ?? 500,
    chat: { id: chatId },
  }));
  const ctx = {
    callbackQuery: {
      data,
      message: { message_id: options.messageId ?? 20, chat: { id: chatId } },
      from: { id: userId },
    },
    chat: { id: chatId, type: "private" },
    from: { id: userId },
    answerCallbackQuery,
    editMessageText,
    deleteMessage,
    reply,
    api: {
      editMessageText: apiEditMessageText,
      deleteMessage: apiDeleteMessage,
      sendMessage: vi.fn(async () => ({ message_id: 501 })),
    },
  } as unknown as Context;
  return {
    ctx,
    answerCallbackQuery,
    editMessageText,
    apiEditMessageText,
    deleteMessage,
    apiDeleteMessage,
    reply,
  };
}

function createDeps(overrides: Partial<AppContainer> = {}): AppContainer {
  return createTestAppContainer({
    keyboardManager: {
      initialize: vi.fn(),
      updateContext: vi.fn(),
      getKeyboard: vi.fn(() => undefined),
      sendKeyboardUpdate: vi.fn(async () => undefined),
    } as never,
    sessionMetricsManager: {
      refreshContextLimit: vi.fn(async () => undefined),
      getContextLimit: vi.fn(() => 200_000),
    } as never,
    ...overrides,
  });
}

function openSessionMenu(
  container: AppContainer,
  sessions: SessionRow[],
  options: { page?: number; pageSize?: number; messageId?: number } = {},
) {
  const pageData = {
    sessions,
    page: options.page ?? 0,
    hasNext: false,
  };
  const view = buildSessionSelectionMenuView(pageData, options.pageSize ?? 2);
  container.interactionManager.start({
    kind: "inline",
    expectedInput: "callback",
    metadata: {
      menuKind: "session",
      messageId: options.messageId ?? 20,
      sessionDirectories: bindSessionDirectories(sessions),
      sessionDeleteRevision: view.deleteRevision,
    },
  });
  return view;
}

function makeBrowserRow(
  session: SessionRow,
  overrides: Partial<SessionBrowserRow> = {},
): SessionBrowserRow {
  return {
    session: { ...session, sessionUi: null },
    kind: "chat",
    depth: 0,
    status: "idle",
    tags: [],
    readOnly: false,
    ...overrides,
  };
}

function toRecentSession(session: SessionRow): RecentSession {
  return {
    session: {
      ...session,
      time: { ...session.time, updated: session.time.created },
    } as RecentSession["session"],
    status: "idle",
  };
}

function openRecentMenu(
  container: AppContainer,
  sessions: SessionRow[],
  options: { messageId?: number } = {},
) {
  const rows = sessions.map(toRecentSession);
  const view = buildRecentMenu(rows);
  container.interactionManager.start({
    kind: "inline",
    expectedInput: "callback",
    metadata: {
      menuKind: "recent",
      messageId: options.messageId ?? 20,
      sessionIds: sessions.map((session) => session.id),
      directories: sessions.map((session) => session.directory),
      sessionDeleteRevision: view.deleteRevision,
    },
  });
  return view;
}

function callbackDataOf(button: unknown): string | undefined {
  if (!button || typeof button !== "object") return undefined;
  const data = (button as { callback_data?: unknown }).callback_data;
  return typeof data === "string" ? data : undefined;
}

function findDeletePickData(view: {
  keyboard: { inline_keyboard: Array<Array<unknown>> };
}): string {
  const pickButtons = view.keyboard.inline_keyboard
    .flat()
    .map(callbackDataOf)
    .filter(
      (data): data is string => !!data && data.startsWith(`${SESSION_DELETE_CALLBACK_PREFIX}pick:`),
    );
  if (pickButtons.length !== 1) {
    throw new Error(`expected one delete entry, got ${pickButtons.length}`);
  }
  return pickButtons[0]!;
}

function findConfirmationButton(
  reply: ReturnType<typeof vi.fn>,
  action: "confirm" | "cancel",
): string {
  const options = reply.mock.calls[0]?.[1] as
    { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } } | undefined;
  const data = options?.reply_markup?.inline_keyboard
    ?.flat()
    .map((button) => button.callback_data)
    .find((value) => {
      const parsed = parseSessionDeleteCallback(value);
      return parsed?.action === action;
    });
  if (!data) throw new Error(`missing ${action} button`);
  return data;
}

async function openDeletePicker(
  container: AppContainer,
  view: { keyboard: { inline_keyboard: Array<Array<unknown>> } },
  pickerMessageId = 600,
) {
  const pickData = findDeletePickData(view);
  const pick = createContext(pickData, { messageId: 20, replyMessageId: pickerMessageId });
  expect(await handleSessionDeleteCallback(pick.ctx, container)).toBe(true);
  expect(pick.reply).toHaveBeenCalledTimes(1);
  const [text, options] = pick.reply.mock.calls[0] as [
    string,
    {
      reply_markup: {
        inline_keyboard: Array<Array<{ text?: string; callback_data?: string }>>;
      };
    },
  ];
  expect(text).toBe(t("sessions.delete.picker_title"));
  return {
    pick,
    pickerMessageId,
    pickerButtons: options.reply_markup.inline_keyboard.flat(),
  };
}

async function askAndGetConfirmation(
  container: AppContainer,
  view: { keyboard: { inline_keyboard: Array<Array<unknown>> } },
  index = 0,
) {
  const picker = await openDeletePicker(container, view);
  const allAskButtons = picker.pickerButtons
    .map((button) => button.callback_data)
    .filter(
      (data): data is string =>
        !!data && data.startsWith(`${SESSION_DELETE_CALLBACK_PREFIX}ask:`),
    );
  const selectedAskData = allAskButtons[index];
  if (!selectedAskData) throw new Error(`missing delete button for row ${index}`);
  const ask = createContext(selectedAskData, { messageId: picker.pickerMessageId });
  expect(await handleSessionDeleteCallback(ask.ctx, container)).toBe(true);
  const confirmData = findConfirmationButton(ask.reply, "confirm");
  const cancelData = findConfirmationButton(ask.reply, "cancel");
  const parsed = parseSessionDeleteCallback(confirmData);
  if (!parsed || parsed.action !== "confirm") throw new Error("confirmation token missing");
  return {
    picker,
    ask,
    confirmData,
    cancelData,
    token: parsed.token,
    pending: sessionDeleteConfirmations.get(parsed.token),
  };
}

describe("Session delete callback data", () => {
  it("fits Telegram callback data within 64 bytes and round-trips", () => {
    const revision = "0123456789ab";
    const token = "123e4567-e89b-12d3-a456-426614174000";
    const pick = `sdel:pick:${revision}`;
    const close = `sdel:close:${revision}`;
    const ask = sessionDeleteAskCallbackData(revision, 987654);
    const confirm = sessionDeleteConfirmCallbackData(token);
    const cancel = sessionDeleteCancelCallbackData(token);

    for (const data of [pick, close, ask, confirm, cancel]) {
      expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(parseSessionDeleteCallback(pick)).toEqual({ action: "pick", revision });
    expect(parseSessionDeleteCallback(close)).toEqual({ action: "close", revision });
    expect(parseSessionDeleteCallback(ask)).toEqual({ action: "ask", revision, index: 987654 });
    expect(parseSessionDeleteCallback(confirm)).toEqual({ action: "confirm", token });
    expect(parseSessionDeleteCallback(cancel)).toEqual({ action: "cancel", token });

    expect(parseSessionDeleteCallback(`sdel:pick:${"x".repeat(20)}`)).toBeNull();
    expect(parseSessionDeleteCallback(`sdel:ask:${"x".repeat(20)}:0`)).toBeNull();
    expect(parseSessionDeleteCallback("sdel:ask:session-1:0")).toBeNull();
    expect(parseSessionDeleteCallback(`sdel:ok:${"a".repeat(36)}`)).toBeNull();
  });

  it("keeps one delete entry on session, search and recent browsers and bytes in bounds", () => {
    const sessions = Array.from({ length: 10 }, (_, index) => makeSession(index));
    const sessionView = buildSessionSelectionMenuView({ sessions, page: 0, hasNext: false }, 10);
    const searchView = buildSessionSearchView(sessions, "Session", 0, 10);
    const recentView = buildRecentMenu(sessions.map(toRecentSession));

    for (const view of [sessionView, searchView, recentView]) {
      const deleteData = view.keyboard.inline_keyboard
        .flat()
        .map(callbackDataOf)
        .filter((data): data is string => !!data && data.startsWith(SESSION_DELETE_CALLBACK_PREFIX));
      expect(deleteData).toHaveLength(1);
      expect(parseSessionDeleteCallback(deleteData[0])?.action).toBe("pick");
      expect(Buffer.byteLength(deleteData[0]!, "utf8")).toBeLessThanOrEqual(64);
      expect(findDeletePickData(view)).toBe(deleteData[0]);
    }
  });
});

describe("Session deletion flow", () => {
  beforeEach(() => {
    resetSessionDeleteConfirmationsForTests();
    resetSessionDeleteMenusForTests();
    mocked.sessionGet.mockReset();
    mocked.sessionDelete.mockReset();
    mocked.getCurrentProject.mockReset();
    mocked.getCurrentSession.mockReset();
    mocked.clearSession.mockReset();
    mocked.detachAttachedSession.mockReset();
    mocked.clearPromptResponseMode.mockReset();
    mocked.loadSessionBrowserPage.mockReset();
    mocked.searchSessions.mockReset();

    mocked.getCurrentProject.mockReturnValue({ id: "project-1", worktree: "/repo", name: "Repo" });
    mocked.getCurrentSession.mockReturnValue(null);
    mocked.sessionGet.mockImplementation(async ({ sessionID }: { sessionID: string }) => ({
      data: {
        id: sessionID,
        title: sessionID === "session-1" ? "First session" : "Next session",
        directory: "/repo",
      },
      error: undefined,
    }));
    mocked.sessionDelete.mockResolvedValue({ data: true, error: undefined });
  });

  it("asks for explicit confirmation and cancel leaves the session and menu untouched", async () => {
    const container = createDeps();
    const sessions = [makeSession(1), makeSession(2)];
    const view = openSessionMenu(container, sessions);
    const { ask, cancelData, pending } = await askAndGetConfirmation(container, view);

    expect(ask.answerCallbackQuery).toHaveBeenCalledWith();
    expect(ask.reply).toHaveBeenCalledTimes(1);
    const [text, options] = ask.reply.mock.calls[0] as [string, { reply_markup: unknown }];
    expect(text).toBe(t("sessions.delete.confirm.text", { title: "Session 1" }));
    expect(text).toContain("permanently");
    expect(options.reply_markup).toBeTruthy();
    expect(pending?.confirmMessageId).toBe(500);
    expect(mocked.sessionDelete).not.toHaveBeenCalled();

    const stateBefore = container.interactionManager.getSnapshot();
    const cancel = createContext(cancelData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(cancel.ctx, container)).toBe(true);

    expect(cancel.deleteMessage).toHaveBeenCalledTimes(1);
    expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(mocked.sessionDelete).not.toHaveBeenCalled();
    expect(mocked.clearSession).not.toHaveBeenCalled();
    expect(mocked.detachAttachedSession).not.toHaveBeenCalled();
    expect(cancel.apiEditMessageText).not.toHaveBeenCalled();
    expect(container.interactionManager.getSnapshot()).toEqual(stateBefore);
    expect(sessionDeleteConfirmations.get(pending!.token)).toMatchObject({ state: "cancelled" });
  });

  it("confirms deletion, calls the shared client and refreshes the menu without changing selection", async () => {
    const container = createDeps();
    const current = { id: "session-2", title: "Next session", directory: "/repo" };
    mocked.getCurrentSession.mockReturnValue(current);
    const sessions = [makeSession(1), makeSession(2)];
    const view = openSessionMenu(container, sessions);
    const { confirmData, token } = await askAndGetConfirmation(container, view);
    mocked.loadSessionBrowserPage.mockResolvedValue({
      scope: "project",
      page: 0,
      pageSize: 2,
      hasNext: false,
      rows: [makeBrowserRow(makeSession(2))],
    });

    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(mocked.sessionDelete).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(mocked.clearSession).not.toHaveBeenCalled();
    expect(mocked.detachAttachedSession).not.toHaveBeenCalled();
    expect(mocked.clearPromptResponseMode).not.toHaveBeenCalled();
    expect(confirm.apiEditMessageText).toHaveBeenCalledWith(
      42,
      20,
      expect.stringContaining(t("sessions.select")),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    const editOptions = confirm.apiEditMessageText.mock.calls[0]?.[3] as {
      reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string; text?: string }>> };
    };
    const labels = editOptions.reply_markup.inline_keyboard.flat().map((button) => button.text);
    expect(labels.some((label) => label?.includes("First session"))).toBe(false);
    expect(labels.some((label) => label?.includes("Session 2"))).toBe(true);
    expect(confirm.deleteMessage).toHaveBeenCalledTimes(1);
    expect(confirm.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete.success", { title: "First session" }),
    });
    expect(sessionDeleteConfirmations.get(token)).toMatchObject({ state: "confirmed" });

    const state = container.interactionManager.getSnapshot();
    expect(state?.kind).toBe("inline");
    expect(state?.metadata.messageId).toBe(20);
    expect(state?.metadata.sessionDeleteRevision).not.toBe(view.deleteRevision);
    expect(state?.metadata.sessionDirectories).toEqual(new Map([["session-2", "/repo"]]));

    const replay = createContext(confirmData, { messageId: 500 });
    await handleSessionDeleteCallback(replay.ctx, container);
    expect(replay.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete.callback.used"),
      show_alert: true,
    });
    expect(mocked.sessionDelete).toHaveBeenCalledTimes(1);
  });

  it("goes to the previous page when the deleted session empties the current page", async () => {
    const container = createDeps();
    const view = openSessionMenu(container, [makeSession(3)], { page: 1, pageSize: 2 });
    const { confirmData } = await askAndGetConfirmation(container, view);
    mocked.loadSessionBrowserPage
      .mockResolvedValueOnce({
        scope: "project",
        page: 1,
        pageSize: 2,
        hasNext: false,
        rows: [],
      })
      .mockResolvedValueOnce({
        scope: "project",
        page: 0,
        pageSize: 2,
        hasNext: true,
        rows: [makeBrowserRow(makeSession(1)), makeBrowserRow(makeSession(2))],
      });

    const confirm = createContext(confirmData, { messageId: 500 });
    await handleSessionDeleteCallback(confirm.ctx, container);

    expect(mocked.loadSessionBrowserPage).toHaveBeenNthCalledWith(1, {
      scope: "project",
      project: expect.anything(),
      page: 1,
      pageSize: 2,
    });
    expect(mocked.loadSessionBrowserPage).toHaveBeenNthCalledWith(2, {
      scope: "project",
      project: expect.anything(),
      page: 0,
      pageSize: 2,
    });
    expect(confirm.apiEditMessageText).toHaveBeenCalledWith(
      42,
      20,
      expect.stringContaining(t("sessions.select")),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    const labels = (
      confirm.apiEditMessageText.mock.calls[0]?.[3] as {
        reply_markup: { inline_keyboard: Array<Array<{ text?: string }>> };
      }
    ).reply_markup.inline_keyboard
      .flat()
      .map((button) => button.text);
    expect(labels.some((label) => label?.includes("Session 3"))).toBe(false);
    expect(labels.some((label) => label?.includes("Session 1"))).toBe(true);
  });

  it("deletes the attached session after the same cleanup as /detach", async () => {
    const container = createDeps();
    const current = { id: "session-1", title: "Session 1", directory: "/repo" };
    mocked.getCurrentSession.mockReturnValue(current);
    const resetSpy = vi.spyOn(container.interactionManager, "reset");
    const markIdleSpy = vi.spyOn(container.foregroundSessionState, "markIdle");
    const clearRunSpy = vi.spyOn(container.assistantRunState, "clearRun");
    const view = openSessionMenu(container, [makeSession(1), makeSession(2)]);
    const { confirmData } = await askAndGetConfirmation(container, view);
    mocked.loadSessionBrowserPage.mockResolvedValue({
      scope: "project",
      page: 0,
      pageSize: 2,
      hasNext: false,
      rows: [makeBrowserRow(makeSession(2))],
    });

    const confirm = createContext(confirmData, { messageId: 500 });
    await handleSessionDeleteCallback(confirm.ctx, container);

    expect(mocked.detachAttachedSession).toHaveBeenCalledWith("session_delete", expect.anything());
    expect(mocked.clearPromptResponseMode).toHaveBeenCalledWith("session-1");
    expect(markIdleSpy).toHaveBeenCalledWith("session-1");
    expect(clearRunSpy).toHaveBeenCalledWith("session-1", "session_delete");
    expect(resetSpy).toHaveBeenCalledWith("session_delete");
    expect(mocked.clearSession).toHaveBeenCalledTimes(1);
    expect(container.keyboardManager.initialize).toHaveBeenCalledWith(confirm.ctx.api, 42);
    expect(container.sessionMetricsManager.refreshContextLimit).toHaveBeenCalledTimes(1);
    expect(container.keyboardManager.updateContext).toHaveBeenCalledWith(0, 200_000);
    expect(container.keyboardManager.sendKeyboardUpdate).toHaveBeenCalledWith(42);
    expect(mocked.sessionDelete).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(confirm.deleteMessage).toHaveBeenCalledTimes(1);
    expect(confirm.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete.success", { title: "First session" }),
    });
    expect(container.interactionManager.getSnapshot()?.metadata.messageId).toBe(20);
  });

  it("refuses deletion while a foreground turn is running and keeps the pending token retryable", async () => {
    const container = createDeps();
    const view = openSessionMenu(container, [makeSession(1)]);
    const { confirmData, token } = await askAndGetConfirmation(container, view);
    container.foregroundSessionState.markBusy("session-1", "/repo");

    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(confirm.answerCallbackQuery).toHaveBeenCalledWith({ text: t("bot.session_busy") });
    expect(mocked.sessionDelete).not.toHaveBeenCalled();
    expect(mocked.clearSession).not.toHaveBeenCalled();
    expect(sessionDeleteConfirmations.get(token)).toMatchObject({ state: "pending" });
  });


  it("rejects stale menu revisions and stale confirmation tokens without deleting", async () => {
    const container = createDeps();
    const view = openSessionMenu(container, [makeSession(1), makeSession(2)]);
    const oldPicker = await openDeletePicker(container, view);
    const staleAskData = oldPicker.pickerButtons
      .map((button) => button.callback_data)
      .find(
        (data): data is string =>
          !!data && data.startsWith(`${SESSION_DELETE_CALLBACK_PREFIX}ask:`),
      );
    if (!staleAskData) throw new Error("missing old picker ask button");
    // Render a newer page update for the same menu message; the old revision is stale.
    const updatedView = buildSessionSelectionMenuView(
      { sessions: [makeSession(2)], page: 0, hasNext: false },
      2,
    );
    container.interactionManager.transition({
      metadata: {
        ...container.interactionManager.getSnapshot()!.metadata,
        sessionDirectories: new Map([["session-2", "/repo"]]),
        sessionDeleteRevision: updatedView.deleteRevision,
      },
    });
    const staleAsk = createContext(staleAskData, { messageId: oldPicker.pickerMessageId });
    await handleSessionDeleteCallback(staleAsk.ctx, container);
    expect(staleAsk.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("inline.inactive_callback"),
      show_alert: true,
    });
    expect(staleAsk.reply).not.toHaveBeenCalled();
    expect(mocked.sessionDelete).not.toHaveBeenCalled();

    const { confirmData } = await askAndGetConfirmation(container, updatedView);
    container.interactionManager.clear("menu_closed");
    const staleConfirm = createContext(confirmData, { messageId: 500 });
    await handleSessionDeleteCallback(staleConfirm.ctx, container);
    expect(staleConfirm.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("inline.inactive_callback"),
      show_alert: true,
    });
    expect(mocked.sessionDelete).not.toHaveBeenCalled();
  });

  it("shows a benign notice and refreshes the menu when the session is already gone", async () => {
    const container = createDeps();
    const view = openSessionMenu(container, [makeSession(1), makeSession(2)]);
    const { confirmData } = await askAndGetConfirmation(container, view);
    mocked.sessionGet.mockResolvedValue({
      data: null,
      error: { name: "NotFoundError", data: { message: "Session not found" } },
    });
    mocked.loadSessionBrowserPage.mockResolvedValue({
      scope: "project",
      page: 0,
      pageSize: 2,
      hasNext: false,
      rows: [makeBrowserRow(makeSession(2))],
    });

    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(mocked.sessionDelete).not.toHaveBeenCalled();
    expect(confirm.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete.already_deleted"),
    });
    expect(confirm.apiEditMessageText).toHaveBeenCalledTimes(1);
    expect(confirm.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it("surfaces localized delete errors and leaves the confirmation retryable", async () => {
    const container = createDeps();
    const view = openSessionMenu(container, [makeSession(1)]);
    const { confirmData, token } = await askAndGetConfirmation(container, view);
    mocked.sessionDelete.mockResolvedValue({ data: undefined, error: new Error("server error") });

    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(confirm.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete.error"),
      show_alert: true,
    });
    expect(confirm.apiEditMessageText).not.toHaveBeenCalled();
    expect(sessionDeleteConfirmations.get(token)).toMatchObject({ state: "pending" });
  });

  it("deletes from the recent menu and refreshes the remaining rows", async () => {
    const container = createDeps();
    const sessions = [makeSession(1), makeSession(2)];
    const view = openRecentMenu(container, sessions);
    const { confirmData } = await askAndGetConfirmation(container, view);
    mocked.loadSessionBrowserPage.mockResolvedValue({
      scope: "all",
      page: 0,
      pageSize: 2,
      hasNext: false,
      rows: [makeBrowserRow(makeSession(2))],
    });

    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(mocked.sessionDelete).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(confirm.apiEditMessageText).toHaveBeenCalledWith(
      42,
      20,
      expect.stringContaining(t("recent.heading")),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    const options = confirm.apiEditMessageText.mock.calls[0]?.[3] as {
      reply_markup: { inline_keyboard: Array<Array<{ text?: string }>> };
    };
    const labels = options.reply_markup.inline_keyboard.flat().map((button) => button.text);
    expect(labels.some((label) => label?.includes("Session 1"))).toBe(false);
    expect(labels.some((label) => label?.includes("Session 2"))).toBe(true);
    expect(container.interactionManager.getSnapshot()?.metadata.menuKind).toBe("recent");
  });

  it("deletes from search results and refreshes the search page state", async () => {
    const container = createDeps();
    const sessions = [makeSession(1), makeSession(2)];
    const view = buildSessionSearchView(sessions, "Session", 0, 2);
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "session-search",
        stage: "results",
        token: Symbol("session-search"),
        query: "Session",
        messageId: 20,
        chatId: 42,
        ids: sessions.map((session) => session.id),
        sessionDirectories: bindSessionDirectories(sessions),
        rowRevision: view.rowRevision,
        sessionDeleteRevision: view.deleteRevision,
      },
    });

    const { confirmData } = await askAndGetConfirmation(container, view);
    mocked.searchSessions.mockResolvedValue([makeSession(2)]);
    const confirm = createContext(confirmData, { messageId: 500 });
    expect(await handleSessionDeleteCallback(confirm.ctx, container)).toBe(true);

    expect(mocked.sessionDelete).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(confirm.apiEditMessageText).toHaveBeenCalledWith(
      42,
      20,
      expect.stringContaining(t("sessions.search.results", { query: "Session" })),
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
    const state = container.interactionManager.getSnapshot();
    expect(state?.kind).toBe("custom");
    expect(state?.metadata.flow).toBe("session-search");
    expect(state?.metadata.ids).toEqual(["session-2"]);
    expect(state?.metadata.sessionDirectories).toEqual(new Map([["session-2", "/repo"]]));
  });

  it("rejects expired and foreign-chat confirmation tokens", async () => {
    vi.useFakeTimers();
    try {
      const container = createDeps();
      const view = openSessionMenu(container, [makeSession(1), makeSession(2)]);
      const { confirmData } = await askAndGetConfirmation(container, view);

      const foreign = createContext(confirmData, { messageId: 500, chatId: 99 });
      await handleSessionDeleteCallback(foreign.ctx, container);
      expect(foreign.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("sessions.delete.callback.foreign"),
        show_alert: true,
      });
      expect(mocked.sessionDelete).not.toHaveBeenCalled();

      vi.advanceTimersByTime(120_001);
      const expired = createContext(confirmData, { messageId: 500 });
      await handleSessionDeleteCallback(expired.ctx, container);
      expect(expired.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("sessions.delete.callback.expired"),
        show_alert: true,
      });
      expect(mocked.sessionDelete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores non-delete callbacks so other routes can handle them", async () => {
    const container = createDeps();
    const ctx = createContext("session:session-1");
    expect(await handleSessionDeleteCallback(ctx.ctx, container)).toBe(false);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
  });
});
