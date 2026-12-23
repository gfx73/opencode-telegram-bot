import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { mergeCommand } from "../../../src/bot/commands/merge-command.js";
import {
  MergeService,
  type MergeChildProcess,
  type MergeSpawn,
} from "../../../src/autopilot/merge-service.js";
import { createTempDir } from "../../autopilot/helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  vi.useRealTimers();
});

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn(() => true);
}

function createFakeSpawn(behavior?: (child: FakeChild) => void): {
  spawn: MergeSpawn;
  calls: Array<{ command: string; args: string[]; options: Parameters<MergeSpawn>[2] }>;
  children: FakeChild[];
} {
  const calls: Array<{
    command: string;
    args: string[];
    options: Parameters<MergeSpawn>[2];
  }> = [];
  const children: FakeChild[] = [];
  const spawnMock = vi.fn(
    (command: string, args: string[], options: Parameters<MergeSpawn>[2]) => {
      calls.push({ command, args, options });
      const child = new FakeChild();
      children.push(child);
      if (behavior) queueMicrotask(() => behavior(child));
      return child as unknown as MergeChildProcess;
    },
  );
  return { spawn: spawnMock as unknown as MergeSpawn, calls, children };
}

function successSpawn(): ReturnType<typeof createFakeSpawn> {
  return createFakeSpawn((child) => {
    child.stdout.emit("data", "result: merged PR #16 https://github.com/o/r/pull/16\ncommit: abcdef1\n");
    child.emit("close", 0, null);
  });
}

function createContext(text: string) {
  const reply = vi.fn(async (_text: string, _options?: unknown) => ({ message_id: 10 }));
  const sendMessage = vi.fn(async (_chatId: number, _text: string, _options?: unknown) => ({
    message_id: 11,
  }));
  const editMessageText = vi.fn(async () => true);
  const deleteMessage = vi.fn(async () => true);
  const ctx = {
    chat: { id: 42, type: "private" },
    from: { id: 7 },
    message: { text },
    reply,
    api: { sendMessage, editMessageText, deleteMessage },
  } as unknown as Context;
  return { ctx, reply, sendMessage, editMessageText, deleteMessage };
}

async function createHarness(options: {
  confirmation?: boolean;
  roots?: string[];
  spawn?: MergeSpawn;
  resolveWorktree?: (worktree: string) => Promise<{ mainProjectPath: string; isLinkedWorktree: boolean } | null>;
} = {}) {
  const temp = await createTempDir("merge-command-test-");
  cleanups.push(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "project");
  await fs.mkdir(root, { recursive: true });
  const realRoot = await fs.realpath(root);
  const fake = createFakeSpawn();
  const spawn = options.spawn ?? fake.spawn;
  const service = new MergeService({
    config: {
      timeoutMinutes: 25,
      pollSeconds: 15,
      confirmation: options.confirmation ?? true,
    },
    projectRoots: options.roots ?? [temp],
    spawn,
    getEnv: () => ({
      PATH: "/usr/bin",
      AUTOPILOT_TASK_MODE: "1",
      AUTOPILOT_JOB_ID: "job-1",
    }),
    resolveWorktree:
      options.resolveWorktree ??
      (async (worktree) => ({
        mainProjectPath: await fs.realpath(worktree),
        isLinkedWorktree: false,
      })),
  });
  return { temp, root, realRoot, service, fake };
}

describe("bot/commands/merge-command", () => {
  it("replies with usage for missing or invalid arguments and never spawns", async () => {
    const h = await createHarness();
    const missing = createContext("/merge");
    await mergeCommand(missing.ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: {},
    });
    expect(missing.reply.mock.calls[0]?.[0]).toContain("Usage: /merge");
    expect(h.fake.calls).toHaveLength(0);

    const invalid = createContext("/merge 16\n--squash");
    await mergeCommand(invalid.ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: {},
    });
    expect(String(invalid.reply.mock.calls[0]?.[0])).toContain("Invalid merge target");
    expect(String(invalid.reply.mock.calls[0]?.[0])).toContain("Usage: /merge");

    const badFlag = createContext("/merge 16 --admin");
    await mergeCommand(badFlag.ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: {},
    });
    expect(badFlag.reply.mock.calls[0]?.[0]).toContain("Usage: /merge");
    expect(h.fake.calls).toHaveLength(0);
  });

  it("replies with the confirmation message and inline buttons by default", async () => {
    const h = await createHarness();
    const { ctx, reply } = createContext("/merge #16 --squash --no-wait");

    await mergeCommand(ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha Project" }),
      env: {},
    });

    expect(h.fake.calls).toHaveLength(0);
    expect(reply).toHaveBeenCalledTimes(1);
    const [text, options] = reply.mock.calls[0] as unknown as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } },
    ];
    expect(text).toContain("Confirm merge in Alpha Project");
    expect(text).toContain(`Path: ${h.realRoot}`);
    expect(text).toContain("Target: #16");
    expect(text).toContain("--squash");
    expect(text).toContain("--no-wait");
    expect(text).toContain("--timeout-minutes 25");
    expect(text).toContain("draft PRs ready");
    expect(text).toContain("cannot be undone");

    const buttons = options.reply_markup.inline_keyboard.flat();
    expect(buttons).toHaveLength(2);
    expect(String(buttons[0]?.callback_data)).toMatch(
      /^autopilot:merge:confirm:[0-9a-f-]{36}$/,
    );
    expect(String(buttons[1]?.callback_data)).toMatch(
      /^autopilot:merge:cancel:[0-9a-f-]{36}$/,
    );
    expect(String(buttons[0]?.text)).toContain("Confirm merge");
    expect(String(buttons[1]?.text)).toContain("Cancel");
    for (const button of buttons) {
      expect(Buffer.byteLength(String(button.callback_data), "utf8")).toBeLessThanOrEqual(64);
    }
    expect(h.service.confirmations.size()).toBe(1);
  });

  it("executes directly when confirmation is disabled, stripping task markers from the child env", async () => {
    const fake = successSpawn();
    const h = await createHarness({ confirmation: false, spawn: fake.spawn });
    const { ctx, deleteMessage, reply } = createContext("/merge 16 --no-wait");

    await mergeCommand(ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha Project" }),
      env: {},
    });

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.args).toEqual([
      "-m",
      "autopilot_lane.local_runner",
      "--repo",
      h.realRoot,
      "merge",
      "16",
      "--no-wait",
      "--timeout-minutes",
      "25",
      "--poll-seconds",
      "15",
    ]);
    expect(call.options.env.AUTOPILOT_TASK_MODE).toBeUndefined();
    expect(call.options.env.AUTOPILOT_JOB_ID).toBeUndefined();
    expect(call.options.shell).toBe(false);

    expect(reply).toHaveBeenCalledTimes(2);
    const progressCall = reply.mock.calls[0]!;
    expect(progressCall[0]).toContain("Merging 16 in Alpha Project");
    expect(progressCall[1]).toEqual({ disable_notification: true });
    const finalCall = reply.mock.calls[1]!;
    expect(finalCall[0]).toContain("Merged 16 in Alpha Project");
    expect(finalCall[0]).toContain("https://github.com/o/r/pull/16");
    expect(finalCall[0]).toContain("abcdef1");
    expect(finalCall[1]).toBeUndefined();
    expect(deleteMessage).toHaveBeenCalledWith(42, 10);
    expect(h.service.confirmations.size()).toBe(0);
  });

  it("refuses in task/job mode when the environment markers are set", async () => {
    const h = await createHarness({ confirmation: false });
    const { ctx, reply } = createContext("/merge 16");

    await mergeCommand(ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: { AUTOPILOT_JOB_ID: "job-42" },
    });

    expect(reply).toHaveBeenCalledWith(expect.stringContaining("task/job mode"));
    expect(h.fake.calls).toHaveLength(0);
  });

  it("reports project resolution problems with clear messages", async () => {
    const h = await createHarness();

    const noProject = createContext("/merge 16");
    await mergeCommand(noProject.ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => undefined,
      env: {},
    });
    expect(noProject.reply).toHaveBeenCalledWith(expect.stringContaining("/projects"));

    const disabledHarness = await createHarness({ roots: [] });
    const disabled = createContext("/merge 16");
    await mergeCommand(disabled.ctx as never, { autopilotMergeService: disabledHarness.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: {},
    });
    expect(disabled.reply).toHaveBeenCalledWith(expect.stringContaining("disabled"));

    const missing = createContext("/merge 16");
    await mergeCommand(missing.ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: path.join(h.temp, "gone"), name: "Gone" }),
      env: {},
    });
    expect(missing.reply).toHaveBeenCalledWith(expect.stringContaining("missing"));

    const outsideHarness = await createHarness({
      roots: [path.join(h.temp, "allowed-only")],
    });
    const outside = createContext("/merge 16");
    await mergeCommand(outside.ctx as never, { autopilotMergeService: outsideHarness.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha" }),
      env: {},
    });
    expect(outside.reply).toHaveBeenCalledWith(expect.stringContaining("outside the allowed"));

    const notGit = await createHarness({ resolveWorktree: async () => null });
    const plain = createContext("/merge 16");
    await mergeCommand(plain.ctx as never, { autopilotMergeService: notGit.service }, {
      getProject: () => ({ worktree: notGit.root, name: "Plain" }),
      env: {},
    });
    expect(plain.reply).toHaveBeenCalledWith(expect.stringContaining("not a git repository"));
    expect(h.fake.calls).toHaveLength(0);
  });

  it("refuses while a merge is already running in the project", async () => {
    const pending = createFakeSpawn();
    const h = await createHarness({ confirmation: false, spawn: pending.spawn });
    const first = h.service.runMerge({
      projectRoot: h.realRoot,
      parsed: { target: "16", flags: { squash: false, noWait: false } },
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.service.isRunning(h.realRoot)).toBe(true);

    const { ctx, reply } = createContext("/merge 17");
    await mergeCommand(ctx as never, { autopilotMergeService: h.service }, {
      getProject: () => ({ worktree: h.root, name: "Alpha Project" }),
      env: {},
    });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("already in progress in Alpha Project"));
    expect(pending.calls).toHaveLength(1);

    pending.children[0]!.emit("close", 0, null);
    await first;
  });

  it("resolves a linked worktree to the allowed main project path", async () => {
    const temp = await createTempDir("merge-command-worktree-");
    cleanups.push(() => fs.rm(temp, { recursive: true, force: true }));
    const mainRoot = path.join(temp, "main-project");
    const linkedRoot = path.join(temp, "linked-worktree");
    await fs.mkdir(mainRoot, { recursive: true });
    await fs.mkdir(linkedRoot, { recursive: true });
    const realMain = await fs.realpath(mainRoot);
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [temp],
      spawn: successSpawn().spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
      resolveWorktree: async () => ({
        mainProjectPath: realMain,
        isLinkedWorktree: true,
      }),
    });
    const { ctx, reply } = createContext("/merge 16");
    await mergeCommand(ctx as never, { autopilotMergeService: service }, {
      getProject: () => ({ worktree: linkedRoot, name: "Main Project" }),
      env: {},
    });
    const [text] = reply.mock.calls[0] as unknown as [string];
    expect(text).toContain(`Path: ${realMain}`);
    expect(text).toContain("Confirm merge in Main Project");
  });
});
