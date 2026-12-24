import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkFolderPresence,
  collectFromFolders,
  getFolderPresence,
  isReadOnlyDirectory,
  isSessionReadOnly,
} from "../../../src/app/services/folder-presence-service.js";

const mocked = vi.hoisted(() => ({
  serverVersion: "v2" as "v1" | "v2",
  fileListMock: vi.fn(),
  // Folders answering their own listing with a 500, and what each listing folder contains.
  failing: new Set<string>(),
  listings: new Map<string, string[]>(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  get opencodeServerVersion() {
    return mocked.serverVersion;
  },
  opencodeV2Client: { file: { list: mocked.fileListMock } },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function serverError(status: number): Error {
  return Object.assign(new Error(String(status)), {
    name: "ClientError",
    reason: "UnexpectedStatus",
    cause: { status },
  });
}

describe("app/services/folder-presence-service", () => {
  beforeEach(() => {
    mocked.serverVersion = "v2";
    mocked.failing = new Set();
    mocked.listings = new Map();
    mocked.fileListMock
      .mockReset()
      .mockImplementation(async ({ path }: { path: string }) =>
        mocked.failing.has(path)
          ? { data: undefined, error: serverError(500) }
          : { data: mocked.listings.get(path) ?? [], error: undefined },
      );
  });

  describe("checkFolderPresence", () => {
    it("is present when the server lists the folder", async () => {
      expect(await checkFolderPresence("/repo")).toBe("present");
    });

    it("is missing when the folder fails with a 500 and its parent has no such entry", async () => {
      mocked.failing.add("/projects/app");
      mocked.listings.set("/projects", ["other/"]);

      expect(await checkFolderPresence("/projects/app")).toBe("missing");
    });

    it("stays unknown when the parent still lists a folder that failed to answer", async () => {
      mocked.failing.add("D:\\Projects\\App");
      mocked.listings.set("D:\\Projects", ["..\\app\\"]);

      expect(await checkFolderPresence("D:\\Projects\\App")).toBe("unknown");
    });

    it("stays unknown on any failure other than a 500", async () => {
      mocked.fileListMock.mockResolvedValue({ data: undefined, error: serverError(503) });

      expect(await checkFolderPresence("/repo")).toBe("unknown");
      expect(mocked.fileListMock).toHaveBeenCalledTimes(1);
    });

    it("stays unknown when the parent listing fails for another reason", async () => {
      mocked.fileListMock.mockImplementation(async ({ path }: { path: string }) => ({
        data: undefined,
        error: path === "/projects/app" ? serverError(500) : new Error("fetch failed"),
      }));

      expect(await checkFolderPresence("/projects/app")).toBe("unknown");
    });

    it("walks up past a deleted parent and looks there for the next segment", async () => {
      mocked.failing = new Set(["/a/b/c", "/a/b"]);
      mocked.listings.set("/a", ["c/"]);

      expect(await checkFolderPresence("/a/b/c")).toBe("missing");
    });

    it("stays unknown when the nearest listing ancestor still has the next segment", async () => {
      mocked.failing = new Set(["/a/b/c", "/a/b"]);
      mocked.listings.set("/a", ["b/"]);

      expect(await checkFolderPresence("/a/b/c")).toBe("unknown");
    });

    it("stays unknown when nothing up to the root lists", async () => {
      mocked.failing = new Set(["/a", "/"]);

      expect(await checkFolderPresence("/a")).toBe("unknown");
    });

    it("never asks about the global project", async () => {
      expect(await checkFolderPresence("/")).toBe("present");
      expect(mocked.fileListMock).not.toHaveBeenCalled();
    });

    it("never asks a V1 server", async () => {
      mocked.serverVersion = "v1";

      expect(await checkFolderPresence("/repo")).toBe("unknown");
      expect(mocked.fileListMock).not.toHaveBeenCalled();
    });
  });

  describe("read-only helpers", () => {
    it("marks a directory or session read-only only when its folder is missing", async () => {
      mocked.failing.add("/gone");
      mocked.listings.set("/", ["repo/"]);

      expect(await isReadOnlyDirectory("/gone")).toBe(true);
      expect(await isReadOnlyDirectory("/repo")).toBe(false);
      expect(await isSessionReadOnly({ directory: "/gone" })).toBe(true);
      expect(await isSessionReadOnly({ directory: "/repo" })).toBe(false);
    });

    it("caches presence probes by directory within a listing or selection", async () => {
      mocked.failing.add("/gone");
      const cache = new Map();

      const first = getFolderPresence("/gone", cache);
      const second = getFolderPresence("/gone", cache);
      expect(await first).toBe("missing");
      expect(await second).toBe("missing");
      expect(await isSessionReadOnly({ directory: "/gone" }, cache)).toBe(true);
      expect(mocked.fileListMock).toHaveBeenCalledTimes(2);
      expect(mocked.fileListMock.mock.calls.map(([query]) => query.path)).toEqual(["/gone", "/"]);
    });

    it("treats a failed probe as unknown rather than read-only", async () => {
      mocked.fileListMock.mockRejectedValue(new Error("offline"));

      expect(await isReadOnlyDirectory("/repo")).toBe(false);
    });
  });

  describe("collectFromFolders", () => {
    it("asks for more until enough filtered items remain without probing presence", async () => {
      const items = ["/hidden", "/hidden", "/one", "/two", "/three"];
      const fetchItems = vi.fn(async (limit: number) => items.slice(0, limit));

      const visible = await collectFromFolders(
        fetchItems,
        (item) => item,
        3,
        (folder) => folder === "/hidden",
      );

      expect(visible).toEqual(["/one", "/two", "/three"]);
      expect(fetchItems.mock.calls.map(([limit]) => limit)).toEqual([3, 6]);
      expect(mocked.fileListMock).not.toHaveBeenCalled();
    });

    it("stops when the source has no more", async () => {
      const fetchItems = vi.fn(async () => ["/hidden", "/one"]);

      expect(
        await collectFromFolders(
          fetchItems,
          (item) => item,
          5,
          (folder) => folder === "/hidden",
        ),
      ).toEqual(["/one"]);
      expect(fetchItems).toHaveBeenCalledTimes(1);
    });
  });
});
