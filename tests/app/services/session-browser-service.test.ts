import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../../src/config.js";
import { loadSessionBrowserPage } from "../../../src/app/services/session-browser-service.js";
import {
  clearSessionMetadataCache,
  isSessionNonInteractive,
} from "../../../src/app/services/session-metadata-cache.js";

const mocked = vi.hoisted(() => ({
  sessionList: vi.fn(),
  experimentalList: vi.fn(),
  sessionGet: vi.fn(),
  status: vi.fn(),
  questions: vi.fn(),
  permissions: vi.fn(),
  fileList: vi.fn(),
  unread: vi.fn(),
  currentProject: { id: "project-1", worktree: "/repo" } as { id: string; worktree: string } | null,
  attached: null as { id: string; directory: string } | null,
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeV2Client: { file: { list: mocked.fileList } },
  opencodeClient: {
    experimental: { session: { list: mocked.experimentalList } },
    session: {
      list: mocked.sessionList,
      get: mocked.sessionGet,
      status: mocked.status,
    },
    question: { list: mocked.questions },
    permission: { list: mocked.permissions },
  },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: () => mocked.currentProject,
  getCurrentSession: () => mocked.attached,
}));

vi.mock("../../../src/app/services/session-reply-read-service.js", () => ({
  loadUnreadReplySessionIds: mocked.unread,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type SessionFixture = {
  id: string;
  title: string;
  directory: string;
  projectID: string;
  time: { created: number; updated: number };
  metadata?: unknown;
  parentID?: string;
};

function session(id: string, updated: number, extra: Partial<SessionFixture> = {}): SessionFixture {
  return {
    id,
    title: `Title ${id}`,
    directory: "/repo",
    projectID: "project-1",
    time: { created: updated, updated },
    ...extra,
  };
}

function byLimit(rows: SessionFixture[]) {
  return async ({ limit }: { limit?: number }) => ({
    data: limit === undefined ? rows : rows.slice(0, limit),
    error: null,
  });
}

describe("app/services/session-browser-service", () => {
  beforeEach(() => {
    config.bot.excludedProjectPaths = [];
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    clearSessionMetadataCache();
    mocked.currentProject = { id: "project-1", worktree: "/repo" };
    mocked.attached = null;
    for (const fn of [
      mocked.sessionList,
      mocked.experimentalList,
      mocked.sessionGet,
      mocked.status,
      mocked.questions,
      mocked.permissions,
      mocked.unread,
    ]) {
      fn.mockReset();
    }
    mocked.fileList.mockReset().mockResolvedValue({ data: [], error: undefined });
    mocked.status.mockResolvedValue({ data: {}, error: null });
    mocked.questions.mockResolvedValue({ data: [], error: null });
    mocked.permissions.mockResolvedValue({ data: [], error: null });
    mocked.unread.mockResolvedValue(new Set<string>());
    mocked.sessionList.mockResolvedValue({ data: [], error: null });
    mocked.experimentalList.mockResolvedValue({ data: [], error: null });
    mocked.sessionGet.mockResolvedValue({ data: null, error: null });
  });

  it("groups chat tasks by origin, keeps manual root tasks and skips subagents", async () => {
    const rows = [
      session("ses_chatA", 300, { metadata: { sessionUi: undefined } }),
      session("task-a1", 350, {
        metadata: { sessionUi: { origin: "ses_chatA", tags: ["queue"] } },
      }),
      session("task-a2", 320, {
        metadata: { sessionUi: { origin: "ses_chatA", tags: ["issue:1", "queue"] } },
      }),
      session("manual", 400, { metadata: { sessionUi: { tags: ["manual"] } } }),
      session("subagent", 500, { parentID: "ses_chatA" }),
      session("ses_chatB", 250),
      session("ses_chatC", 200),
    ];
    mocked.sessionList.mockImplementation(byLimit(rows));
    mocked.status.mockResolvedValue({
      data: {
        "task-a1": { type: "busy" },
        ses_chatB: { type: "retry" },
      },
      error: null,
    });
    mocked.questions.mockResolvedValue({ data: [{ sessionID: "ses_chatA" }], error: null });
    mocked.permissions.mockResolvedValue({ data: [{ sessionID: "task-a2" }], error: null });
    mocked.unread.mockResolvedValue(new Set(["manual"]));

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.scope).toBe("project");
    expect(page.hasNext).toBe(false);
    expect(page.rows.map((row) => [row.session.id, row.kind, row.depth, row.status])).toEqual([
      ["manual", "root_task", 0, "unread"],
      ["ses_chatA", "chat", 0, "question"],
      ["task-a1", "task", 1, "running"],
      ["task-a2", "task", 1, "permission"],
      ["ses_chatB", "chat", 0, "running"],
      ["ses_chatC", "chat", 0, "idle"],
    ]);
    expect(page.rows.find((row) => row.session.id === "subagent")).toBeUndefined();
    expect(page.rows[0]).toMatchObject({
      tags: ["manual"],
      readOnly: false,
      session: { metadata: { sessionUi: { tags: ["manual"] } } },
    });
    expect(page.rows[0]?.session.sessionUi).toEqual({ tags: ["manual"] });
    expect(page.rows.find((row) => row.session.id === "task-a2")?.tags).toEqual([
      "issue:1",
      "queue",
    ]);
    expect(mocked.sessionList).toHaveBeenCalledWith({
      project: "project-1",
      limit: 11,
      roots: true,
    });
  });

  it("fetches an allowed origin chat that is not among the loaded chats", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [session("task", 260, { metadata: { sessionUi: { origin: "ses_originChat" } } })],
      error: null,
    });
    mocked.sessionGet.mockResolvedValue({
      data: session("ses_originChat", 250),
      error: null,
    });

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(mocked.sessionGet).toHaveBeenCalledWith({
      sessionID: "ses_originChat",
      directory: "/repo",
    });
    expect(page.rows.map((row) => [row.session.id, row.kind, row.depth])).toEqual([
      ["ses_originChat", "chat", 0],
      ["task", "task", 1],
    ]);
    // The fetched chat is older than its task but is the root row for that task.
    expect(page.rows[0]?.session.id).toBe("ses_originChat");
    const chat = page.rows.find((row) => row.session.id === "ses_originChat");
    expect(chat).toMatchObject({ kind: "chat", depth: 0 });
    const task = page.rows.find((row) => row.session.id === "task");
    expect(task).toMatchObject({ kind: "task", depth: 1 });
  });

  it("remembers metadata for loaded rows and fetched origin chats", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [
        session("task", 260, {
          metadata: {
            sessionUi: { origin: "ses_originChat", interactive: false },
          },
        }),
        session("ordinary", 200),
      ],
      error: null,
    });
    mocked.sessionGet.mockResolvedValue({
      data: session("ses_originChat", 250, {
        metadata: { sessionUi: { interactive: false } },
      }),
      error: null,
    });

    await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(isSessionNonInteractive("task")).toBe(true);
    expect(isSessionNonInteractive("ses_originChat")).toBe(true);
    expect(isSessionNonInteractive("ordinary")).toBe(false);
  });

  it("marks tasks with missing, failed or non-chat origins as orphan root rows", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [
        session("missing", 400, {
          metadata: { sessionUi: { origin: "ses_gone", tags: ["queue"] } },
        }),
        session("failed", 300, { metadata: { sessionUi: { origin: "ses_broken" } } }),
        session("not-chat", 200, { metadata: { sessionUi: { origin: "ses_taskOrigin" } } }),
      ],
      error: null,
    });
    mocked.sessionGet.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === "ses_broken") return { data: null, error: new Error("offline") };
      if (sessionID === "ses_taskOrigin") {
        return {
          data: session("ses_taskOrigin", 100, { metadata: { sessionUi: {} } }),
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.rows.map((row) => [row.session.id, row.kind, row.depth])).toEqual([
      ["missing", "root_task", 0],
      ["failed", "root_task", 0],
      ["not-chat", "root_task", 0],
    ]);
    expect(page.rows[0]?.tags).toEqual(["queue", "orphan"]);
    expect(page.rows[1]?.tags).toEqual(["orphan"]);
    expect(page.rows[2]?.tags).toEqual(["orphan"]);
    expect(mocked.sessionGet).toHaveBeenCalledTimes(3);
  });

  it("rejects an origin chat in a filtered folder", async () => {
    config.projectFolders.exclude = ["/repo/private"];
    mocked.sessionList.mockResolvedValue({
      data: [session("task", 300, { metadata: { sessionUi: { origin: "ses_hidden" } } })],
      error: null,
    });
    mocked.sessionGet.mockResolvedValue({
      data: session("ses_hidden", 250, { directory: "/repo/private" }),
      error: null,
    });

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({
      kind: "root_task",
      depth: 0,
      tags: ["orphan"],
    });
  });

  it("loads all allowed projects through the recent loader with folder filter", async () => {
    config.projectFolders.exclude = ["/filtered"];
    mocked.experimentalList.mockResolvedValue({
      data: [
        session("ses_chat", 500, { directory: "/one" }),
        session("task", 450, {
          directory: "/one",
          metadata: { sessionUi: { origin: "ses_chat", tags: ["work"] } },
        }),
        session("ses_hidden", 400, { directory: "/filtered" }),
      ],
      error: null,
    });

    const page = await loadSessionBrowserPage({ scope: "all", page: 0, pageSize: 10 });

    expect(page.scope).toBe("all");
    expect(page.rows.map((row) => [row.session.id, row.kind, row.depth])).toEqual([
      ["ses_chat", "chat", 0],
      ["task", "task", 1],
    ]);
    expect(page.rows[1]?.tags).toEqual(["work"]);
    expect(mocked.experimentalList).toHaveBeenCalledWith({ roots: true, limit: 11 });
  });

  it("paginates ordered roots with hasNext and keeps task rows on the right page", async () => {
    mocked.sessionList.mockImplementation(
      byLimit([
        session("ses_chat1", 500),
        session("ses_chat2", 400),
        session("task-2", 350, { metadata: { sessionUi: { origin: "ses_chat2" } } }),
        session("ses_chat3", 300),
      ]),
    );

    const first = await loadSessionBrowserPage({
      scope: "project",
      page: 0,
      pageSize: 2,
    });
    expect(first.rows.map((row) => row.session.id)).toEqual(["ses_chat1", "ses_chat2"]);
    expect(first.hasNext).toBe(true);

    const second = await loadSessionBrowserPage({
      scope: "project",
      page: 1,
      pageSize: 2,
    });
    expect(second.rows.map((row) => row.session.id)).toEqual(["task-2", "ses_chat3"]);
    expect(second.hasNext).toBe(false);
  });

  it("keeps missing-folder sessions on the project page as read-only without status probes", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [
        session("ses_gone", 300, { directory: "/gone" }),
        session("ses_live", 200, { directory: "/repo" }),
      ],
      error: null,
    });
    mocked.fileList.mockImplementation(async ({ path }: { path: string }) =>
      path === "/gone"
        ? {
            data: undefined,
            error: Object.assign(new Error("500"), {
              name: "ClientError",
              reason: "UnexpectedStatus",
              cause: { status: 500 },
            }),
          }
        : { data: path === "/" ? ["repo/"] : [], error: undefined },
    );

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.rows.map((row) => [row.session.id, row.readOnly, row.status])).toEqual([
      ["ses_gone", true, "idle"],
      ["ses_live", false, "idle"],
    ]);
    expect(mocked.status).not.toHaveBeenCalledWith({ directory: "/gone" });
    expect(mocked.questions).not.toHaveBeenCalledWith({ directory: "/gone" });
    expect(mocked.permissions).not.toHaveBeenCalledWith({ directory: "/gone" });
    expect(mocked.fileList.mock.calls.filter(([query]) => query.path === "/gone")).toHaveLength(1);
  });

  it("groups a task under its missing-folder origin chat instead of marking it orphan", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [
        session("task", 300, {
          directory: "/gone",
          metadata: { sessionUi: { origin: "ses_origin", tags: ["queue"] } },
        }),
      ],
      error: null,
    });
    mocked.sessionGet.mockResolvedValue({
      data: session("ses_origin", 250, { directory: "/gone" }),
      error: null,
    });
    mocked.fileList.mockImplementation(async ({ path }: { path: string }) =>
      path === "/gone"
        ? {
            data: undefined,
            error: Object.assign(new Error("500"), {
              name: "ClientError",
              reason: "UnexpectedStatus",
              cause: { status: 500 },
            }),
          }
        : { data: [], error: undefined },
    );

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.rows.map((row) => [row.session.id, row.kind, row.depth, row.readOnly])).toEqual([
      ["ses_origin", "chat", 0, true],
      ["task", "task", 1, true],
    ]);
    expect(page.rows[1]?.tags).toEqual(["queue"]);
    expect(mocked.status).not.toHaveBeenCalledWith({ directory: "/gone" });
    expect(mocked.fileList.mock.calls.filter(([query]) => query.path === "/gone")).toHaveLength(1);
  });

  it("keeps missing-folder sessions in the all-project scope as read-only", async () => {
    mocked.experimentalList.mockResolvedValue({
      data: [session("gone", 300, { directory: "/gone" })],
      error: null,
    });
    mocked.fileList.mockImplementation(async ({ path }: { path: string }) =>
      path === "/gone"
        ? {
            data: undefined,
            error: Object.assign(new Error("500"), {
              name: "ClientError",
              reason: "UnexpectedStatus",
              cause: { status: 500 },
            }),
          }
        : { data: [], error: undefined },
    );

    const page = await loadSessionBrowserPage({ scope: "all", page: 0, pageSize: 10 });

    expect(page.rows.map((row) => [row.session.id, row.readOnly, row.status])).toEqual([
      ["gone", true, "idle"],
    ]);
    expect(mocked.status).not.toHaveBeenCalledWith({ directory: "/gone" });
  });

  it("keeps status failures graceful for one folder", async () => {
    mocked.sessionList.mockResolvedValue({
      data: [
        session("ses_broken", 300, { directory: "/broken" }),
        session("ok", 200, { directory: "/ok" }),
      ],
      error: null,
    });
    mocked.status.mockImplementation(async ({ directory }: { directory: string }) =>
      directory === "/broken"
        ? { data: undefined, error: new Error("500") }
        : { data: { ok: { type: "busy" } }, error: null },
    );

    const page = await loadSessionBrowserPage({ scope: "project", page: 0, pageSize: 10 });

    expect(page.rows.map((row) => [row.session.id, row.status])).toEqual([
      ["ses_broken", "idle"],
      ["ok", "running"],
    ]);
  });
});
