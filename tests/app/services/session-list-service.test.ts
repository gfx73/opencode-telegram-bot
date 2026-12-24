import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../../src/config.js";
import { loadSessionPage, searchSessions } from "../../../src/app/services/session-list-service.js";
import {
  clearSessionMetadataCache,
  isSessionNonInteractive,
} from "../../../src/app/services/session-metadata-cache.js";

const mocked = vi.hoisted(() => ({
  sessionListMock: vi.fn(),
  fileListMock: vi.fn(),
  listProjectRootsMock: vi.fn(),
  failingFolders: new Set<string>(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeV2Client: {
    file: { list: mocked.fileListMock },
    session: { listProjectRoots: mocked.listProjectRootsMock },
  },
  opencodeClient: {
    session: { list: mocked.sessionListMock },
  },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function createSession(
  id: string,
  directory: string,
  created: number,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    slug: id,
    projectID: "project-1",
    directory,
    title: `Session ${id}`,
    version: "v2",
    time: { created, updated: created },
    ...extra,
  };
}

function serverError500(): Error {
  return Object.assign(new Error("500"), {
    name: "ClientError",
    reason: "UnexpectedStatus",
    cause: { status: 500 },
  });
}

describe("app/services/session-list-service", () => {
  const realProject = { id: "project-1", worktree: "/repo" };
  const virtualProject = { id: "dir_0123456789abcdef", worktree: "/cached" };

  beforeEach(() => {
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    mocked.failingFolders = new Set();
    mocked.sessionListMock.mockReset();
    mocked.listProjectRootsMock.mockReset();
    clearSessionMetadataCache();
    mocked.fileListMock
      .mockReset()
      .mockImplementation(async ({ path }: { path: string }) =>
        mocked.failingFolders.has(path)
          ? { data: undefined, error: serverError500() }
          : { data: [], error: undefined },
      );
  });

  it("queries a real project by projectID and maps metadata/sessionUi onto page items", async () => {
    const metadata = {
      sessionUi: { origin: "ses_origin", interactive: false, tags: ["queue"] },
    };
    mocked.sessionListMock.mockResolvedValue({
      data: [
        createSession("ses-1", "/repo", 300, { metadata }),
        createSession("ses-2", "/repo", 200, {
          metadata: { sessionUi: { origin: "bad id", interactive: "no" } },
        }),
        createSession("ses-3", "/repo", 100),
      ],
      error: null,
    });

    const page = await loadSessionPage(realProject, 0, 10);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      project: "project-1",
      limit: 11,
      roots: true,
    });
    expect(page).toMatchObject({ page: 0, hasNext: false });
    expect(page.sessions.map((session) => session.id)).toEqual(["ses-1", "ses-2", "ses-3"]);
    expect(page.sessions[0]).toMatchObject({
      metadata,
      sessionUi: { origin: "ses_origin", interactive: false, tags: ["queue"] },
    });
    expect(page.sessions[1]).toMatchObject({ sessionUi: {} });
    expect(page.sessions[1]?.metadata).toEqual({
      sessionUi: { origin: "bad id", interactive: "no" },
    });
    expect(page.sessions[2]).not.toHaveProperty("metadata");
    expect(page.sessions[2]?.sessionUi).toBeNull();
  });

  it("keeps directory fallback for virtual cached-only projects", async () => {
    mocked.sessionListMock.mockResolvedValue({
      data: [createSession("ses-1", "/cached", 100)],
      error: null,
    });

    const page = await loadSessionPage(virtualProject, 0, 10);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/cached",
      limit: 11,
      roots: true,
    });
    expect(page.sessions.map((session) => session.id)).toEqual(["ses-1"]);
  });

  it("filters rows by allowed folder and refills the requested page", async () => {
    config.projectFolders.exclude = ["/repo/private"];
    const rows = [
      createSession("private-1", "/repo/private/sub", 500),
      createSession("private-2", "/repo/private/sub", 400),
      createSession("visible-1", "/repo", 300),
      createSession("visible-2", "/repo/other", 200),
    ];
    mocked.sessionListMock.mockImplementation(async ({ limit }: { limit: number }) => ({
      data: rows.slice(0, limit),
      error: null,
    }));

    const page = await loadSessionPage(realProject, 0, 2);

    expect(page.sessions.map((session) => session.id)).toEqual(["visible-1", "visible-2"]);
    expect(page.hasNext).toBe(false);
    expect(mocked.sessionListMock.mock.calls.map(([params]) => params.limit)).toEqual([3, 6]);
  });

  it("keeps sessions whose folder is confirmed missing and marks them read-only", async () => {
    mocked.failingFolders = new Set(["/gone"]);
    mocked.sessionListMock.mockResolvedValue({
      data: [
        createSession("gone", "/gone", 300),
        createSession("gone-2", "/gone", 250),
        createSession("visible", "/repo", 200),
      ],
      error: null,
    });

    const page = await loadSessionPage(realProject, 0, 10);

    expect(page.sessions.map((session) => session.id)).toEqual(["gone", "gone-2", "visible"]);
    expect(page.sessions.map((session) => session.readOnly)).toEqual([true, true, false]);
    expect(mocked.fileListMock.mock.calls.filter(([query]) => query.path === "/gone")).toHaveLength(
      1,
    );
  });

  it("includes missing-folder sessions in search results and marks them read-only", async () => {
    mocked.failingFolders = new Set(["/gone"]);
    mocked.sessionListMock.mockResolvedValue({
      data: [
        createSession("gone-match", "/gone", 300, { title: "Match missing" }),
        createSession("visible-match", "/repo", 200, { title: "Match visible" }),
        createSession("other", "/repo", 100, { title: "Unrelated" }),
      ],
      error: null,
    });

    const results = await searchSessions(realProject, "match", () => true);

    expect(results.map((session) => session.id)).toEqual(["gone-match", "visible-match"]);
    expect(results.map((session) => session.readOnly)).toEqual([true, false]);
  });

  it("searches a real project by projectID and maps metadata in results", async () => {
    const metadata = { sessionUi: { interactive: true, tags: ["research"] } };
    mocked.sessionListMock.mockResolvedValue({
      data: [
        createSession("ses-match-id", "/repo", 300, { metadata }),
        createSession("ses-other", "/repo", 200, { title: "Match by title" }),
        createSession("ses-hidden", "/repo/private", 100, { title: "Match hidden" }),
      ],
      error: null,
    });
    config.projectFolders.exclude = ["/repo/private"];

    const results = await searchSessions(realProject, "match", () => true);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      project: "project-1",
      roots: true,
    });
    expect(results.map((session) => session.id)).toEqual(["ses-match-id", "ses-other"]);
    expect(results[0]).toMatchObject({
      metadata,
      sessionUi: { interactive: true, tags: ["research"] },
    });
    expect(results[1]?.sessionUi).toBeNull();
  });

  it("searches a virtual cached-only project by directory", async () => {
    mocked.sessionListMock.mockResolvedValue({
      data: [createSession("ses-cached", "/cached", 100)],
      error: null,
    });

    const results = await searchSessions(virtualProject, "ses-cached", () => true);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/cached",
      roots: true,
    });
    expect(results.map((session) => session.id)).toEqual(["ses-cached"]);
  });

  it("returns no search results once the search is stale", async () => {
    mocked.sessionListMock.mockResolvedValue({ data: [], error: null });

    await expect(searchSessions(realProject, "query", () => false)).resolves.toEqual([]);
  });

  it("remembers session metadata from listed and searched sessions", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [
        createSession("ses_root", "/repo", 300, {
          metadata: { sessionUi: { interactive: false } },
        }),
        createSession("ses_child", "/repo", 200, {
          parentID: "ses_root",
          metadata: { sessionUi: { interactive: true } },
        }),
      ],
      error: null,
    });
    await loadSessionPage(realProject, 0, 10);
    expect(isSessionNonInteractive("ses_root")).toBe(true);
    expect(isSessionNonInteractive("ses_child")).toBe(true);

    mocked.sessionListMock.mockResolvedValueOnce({
      data: [
        createSession("ses_found", "/repo", 100, {
          title: "Match found",
          metadata: { sessionUi: { interactive: false } },
        }),
      ],
      error: null,
    });
    await searchSessions(realProject, "match", () => true);
    expect(isSessionNonInteractive("ses_found")).toBe(true);
  });

  it("remembers session metadata loaded through the filtered global project loader", async () => {
    config.projectFolders.include = ["/repo"];
    mocked.listProjectRootsMock.mockResolvedValue({
      data: {
        sessions: [
          createSession("ses_global_task", "/repo", 200, {
            projectID: "global",
            metadata: { sessionUi: { interactive: false } },
          }),
        ],
        next: undefined,
      },
      error: null,
    });

    const page = await loadSessionPage({ id: "global", worktree: "/" }, 0, 10);

    expect(page.sessions.map((session) => session.id)).toEqual(["ses_global_task"]);
    expect(isSessionNonInteractive("ses_global_task")).toBe(true);
  });
});
