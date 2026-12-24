import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMissingFolderNotice } from "../../../src/app/services/missing-folder-notice-service.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  fileListMock: vi.fn(),
  findWorktreeOwnerMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeV2Client: { file: { list: mocked.fileListMock } },
}));

vi.mock("../../../src/app/services/worktree-service.js", () => ({
  findWorktreeOwner: mocked.findWorktreeOwnerMock,
}));

function adapterNotFoundError(): { name: "NotFoundError"; data: { message: string } } {
  return { name: "NotFoundError", data: { message: "UnexpectedStatus: 404" } };
}

describe("app/services/missing-folder-notice-service", () => {
  beforeEach(() => {
    mocked.fileListMock.mockReset();
    mocked.findWorktreeOwnerMock.mockReset().mockResolvedValue(null);
  });

  it("is null unless the server confirms the folder is gone", async () => {
    mocked.fileListMock.mockResolvedValue({ data: [], error: undefined });

    expect(await getMissingFolderNotice("/repo")).toBeNull();
    expect(mocked.findWorktreeOwnerMock).not.toHaveBeenCalled();

    mocked.fileListMock.mockResolvedValue({
      data: undefined,
      error: Object.assign(new Error("503"), {
        name: "ClientError",
        reason: "UnexpectedStatus",
        cause: { status: 503 },
      }),
    });
    expect(await getMissingFolderNotice("/repo")).toBeNull();
    expect(mocked.findWorktreeOwnerMock).not.toHaveBeenCalled();
  });

  it("points to /projects for a gone folder no repository lists as a worktree", async () => {
    mocked.fileListMock.mockImplementation(async ({ path }: { path: string }) =>
      path === "/repo"
        ? { data: undefined, error: adapterNotFoundError() }
        : { data: ["other/"], error: undefined },
    );

    expect(await getMissingFolderNotice("/repo")).toBe(
      t("bot.project_folder_missing", { path: "/repo" }),
    );
    expect(mocked.fileListMock.mock.calls.map(([query]) => query.path)).toEqual([
      "/repo",
      "/",
    ]);
  });

  it("points to /worktree for a gone worktree of a repository that still exists", async () => {
    mocked.findWorktreeOwnerMock.mockResolvedValue("/repo");
    mocked.fileListMock.mockImplementation(async ({ path }: { path: string }) =>
      path === "/repo-feature"
        ? { data: undefined, error: adapterNotFoundError() }
        : { data: [], error: undefined },
    );

    expect(await getMissingFolderNotice("/repo-feature")).toBe(
      t("bot.project_folder_missing_worktree", { path: "/repo-feature" }),
    );
    expect(mocked.findWorktreeOwnerMock).toHaveBeenCalledWith("/repo-feature");
  });
});
