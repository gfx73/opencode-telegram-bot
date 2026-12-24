import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import { newCommand } from "../../../src/bot/commands/new-command.js";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";
import {
  clearSessionMetadataCache,
  rememberSessionMetadataById,
} from "../../../src/app/services/session-metadata-cache.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

const mocked = vi.hoisted(() => ({
  sessionCreateMock: vi.fn(),
  getCurrentProjectMock: vi.fn(),
  currentSession: null as { id: string; title: string; directory: string } | null,
  attachToSessionMock: vi.fn(),
  ensureEventSubscriptionMock: vi.fn(),
  getMissingFolderNoticeMock: vi.fn(),
}));

vi.mock("../../../src/app/services/missing-folder-notice-service.js", () => ({
  getMissingFolderNotice: mocked.getMissingFolderNoticeMock,
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      create: mocked.sessionCreateMock,
    },
  },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: mocked.getCurrentProjectMock,
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  setCurrentSession: vi.fn(),
  getCurrentSession: vi.fn(() => mocked.currentSession),
  clearSession: vi.fn(),
}));

vi.mock("../../../src/app/services/session-cache-service.js", () => ({
  ingestSessionInfoForCache: vi.fn().mockResolvedValue(undefined),
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  getStoredAgent: vi.fn(() => "build"),
  resolveProjectAgent: vi.fn(async (agentName?: string) => agentName ?? "build"),
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: vi.fn(() => ({ providerID: "openai", modelID: "gpt-5", variant: "default" })),
}));

vi.mock("../../../src/app/services/variant-selection-service.js", () => ({
  formatVariantForButton: vi.fn(() => "Default"),
}));

vi.mock("../../../src/bot/keyboards/main-reply-keyboard.js", () => ({
  createMainKeyboard: vi.fn(() => ({ keyboard: true })),
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSessionMock,
  detachAttachedSession: vi.fn(),
}));

function createContext(): Context {
  return {
    chat: { id: 123 },
    api: {},
    reply: vi.fn().mockResolvedValue({ message_id: 1 }),
  } as unknown as Context;
}

function createDeps() {
  return {
    ...container,
    ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    resetInteractions: vi.fn(),
    keyboardManager: {
      initialize: vi.fn(),
      updateAgent: vi.fn(),
      getContextInfo: vi.fn(() => null),
    } as never,
    bot: { api: {} } as Bot<Context>,
  };
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/commands/new", () => {
  beforeEach(() => {
    config.projectFolders.exclude = [];
    clearSessionMetadataCache();
    mocked.sessionCreateMock.mockReset();
    mocked.getCurrentProjectMock.mockReset();
    mocked.currentSession = null;
    mocked.attachToSessionMock.mockReset();
    mocked.attachToSessionMock.mockResolvedValue({
      busy: false,
      alreadyAttached: false,
      restoredQuestion: false,
      restoredPermissions: 0,
    });
    mocked.ensureEventSubscriptionMock.mockReset();
    mocked.getCurrentProjectMock.mockReturnValue({ id: "project-1", worktree: "/repo" });
    mocked.getMissingFolderNoticeMock.mockReset().mockResolvedValue(null);
  });

  it("answers with the localized folder notice and creates nothing when the project folder is gone", async () => {
    config.projectFolders.exclude = ["/repo"];
    mocked.getMissingFolderNoticeMock.mockResolvedValue(
      t("bot.project_folder_missing", { path: "/repo" }),
    );

    const ctx = createContext();
    await newCommand(ctx as never, createDeps());

    expect(mocked.getMissingFolderNoticeMock).toHaveBeenCalledWith("/repo");
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.project_folder_missing", { path: "/repo" }));
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
    expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
  });

  it("points to projects instead of creating a session in a filtered existing folder", async () => {
    config.projectFolders.exclude = ["/repo"];
    const ctx = createContext();
    await newCommand(ctx as never, createDeps());
    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(t("projects.folder_filtered"));
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
    expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
  });

  it("creates a fresh interactive session from a busy noninteractive task session", async () => {
    const taskSession = { id: "task-1", title: "Task", directory: "/repo" };
    mocked.currentSession = taskSession;
    rememberSessionMetadataById(taskSession.id, { sessionUi: { interactive: false } });
    container.attachManager.attach(taskSession.id, taskSession.directory);
    container.attachManager.markBusy(taskSession.id);
    container.foregroundSessionState.markBusy(taskSession.id, taskSession.directory);
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-new", title: "New Session" },
      error: null,
    });

    const ctx = createContext();
    await newCommand(ctx as never, createDeps());

    expect(mocked.sessionCreateMock).toHaveBeenCalledWith({ directory: "/repo" });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-new", title: "New Session", directory: "/repo" },
      }),
    );
    expect(container.foregroundSessionState.isBusy()).toBe(false);
    expect(ctx.reply).toHaveBeenCalledWith(
      t("new.created", { title: "New Session" }),
      expect.anything(),
    );
  });

  it("creates a new session while the foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-2", title: "Session Two" },
      error: null,
    });

    const ctx = createContext();
    await newCommand(ctx as never, createDeps());

    expect(mocked.sessionCreateMock).toHaveBeenCalledOnce();
    expect(mocked.attachToSessionMock).toHaveBeenCalledOnce();
    expect(ctx.reply).toHaveBeenCalledWith(
      t("new.created", { title: "Session Two" }),
      expect.anything(),
    );
  });

  it("creates and immediately follows the new session", async () => {
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-2", title: "Session Two" },
      error: null,
    });

    const ctx = createContext();
    await newCommand(ctx as never, createDeps());

    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bot: expect.any(Object),
        chatId: 123,
        session: {
          id: "session-2",
          title: "Session Two",
          directory: "/repo",
        },
        ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(
      t("new.created", { title: "Session Two" }),
      expect.objectContaining({
        reply_markup: { keyboard: true },
      }),
    );
  });

  it("names a session OpenCode has not named yet as a new session and keeps its title empty", async () => {
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-3", title: "" },
      error: null,
    });

    const ctx = createContext();
    await newCommand(ctx as never, createDeps());

    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-3", title: "", directory: "/repo" },
      }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(
      t("new.created", { title: t("pinned.default_session_title") }),
      expect.anything(),
    );
  });
});
