import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MERGE_CANCEL_PREFIX,
  MERGE_CONFIRM_PREFIX,
  MergeConfirmationStore,
  MergeService,
  buildMergeChildEnv,
  buildMergeInvocation,
  buildMergeRunnerFlags,
  extractMergeFailureMessage,
  extractMergeOutcome,
  isMergeTaskModeEnv,
  mergeCallbackData,
  parseMergeArgs,
  parseMergeCallbackData,
  resolveMergeProject,
  validateMergeTarget,
  type MergeChildProcess,
  type MergeRunResult,
  type MergeSpawn,
  type ParsedMergeArgs,
} from "../../src/autopilot/merge-service.js";
import { createTempDir } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  vi.useRealTimers();
});

async function makeTemp(): Promise<string> {
  const dir = await createTempDir("merge-service-test-");
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function parsed(target = "16", flags: Partial<ParsedMergeArgs["flags"]> = {}): ParsedMergeArgs {
  return {
    target,
    flags: { squash: false, noWait: false, ...flags },
  };
}

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killCalls: Array<string | undefined> = [];
  readonly kill = vi.fn((signal?: string) => {
    this.killCalls.push(signal);
    return true;
  });
}

interface FakeSpawnHarness {
  spawn: MergeSpawn;
  calls: Array<{
    command: string;
    args: string[];
    options: Parameters<MergeSpawn>[2];
  }>;
  children: FakeChild[];
  spawnMock: ReturnType<typeof vi.fn>;
}

function createFakeSpawn(
  onSpawn?: (child: FakeChild, command: string, args: string[]) => void,
): FakeSpawnHarness {
  const calls: FakeSpawnHarness["calls"] = [];
  const children: FakeChild[] = [];
  const spawnMock = vi.fn(
    (command: string, args: string[], options: Parameters<MergeSpawn>[2]) => {
      calls.push({ command, args, options });
      const child = new FakeChild();
      children.push(child);
      if (onSpawn) {
        queueMicrotask(() => onSpawn(child, command, args));
      }
      return child as unknown as MergeChildProcess;
    },
  );
  return { spawn: spawnMock as unknown as MergeSpawn, calls, children, spawnMock };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

describe("Autopilot merge argument parsing", () => {
  it("accepts a target and only the owner-allowed flags", () => {
    const simple = parseMergeArgs("16");
    expect(simple).toEqual({
      ok: true,
      value: { target: "16", flags: { squash: false, noWait: false } },
    });

    const url = "https://github.com/gfx73/opencode-telegram-bot/pull/42";
    const full = parseMergeArgs(
      `${url} --base release/1.0 --squash --no-wait --timeout-minutes 10 --poll-seconds 5`,
    );
    expect(full).toEqual({
      ok: true,
      value: {
        target: url,
        flags: {
          base: "release/1.0",
          squash: true,
          noWait: true,
          timeoutMinutes: 10,
          pollSeconds: 5,
        },
      },
    });

    expect(parseMergeArgs("#7 --base #5").ok).toBe(true);
    expect(parseMergeArgs("local/task-branch --no-wait").ok).toBe(true);
    expect(parseMergeArgs("20261223-120000-job --timeout-minutes 0").ok).toBe(true);
  });

  it("rejects empty, multiline, control, oversized, and unsafe targets", () => {
    expect(parseMergeArgs("").ok).toBe(false);
    expect(parseMergeArgs("   ").ok).toBe(false);
    expect(parseMergeArgs("16\n--squash").ok).toBe(false);
    expect(parseMergeArgs("16\r--squash").ok).toBe(false);
    expect(parseMergeArgs("16\u0007").ok).toBe(false);
    expect(parseMergeArgs("x".repeat(201)).ok).toBe(false);
    expect(parseMergeArgs("--squash").ok).toBe(false);
    expect(validateMergeTarget("16")).toBe(true);
    expect(validateMergeTarget("")).toBe(false);
    expect(validateMergeTarget("a b")).toBe(false);
    expect(validateMergeTarget("-x")).toBe(false);
    expect(validateMergeTarget("x".repeat(201))).toBe(false);
  });

  it("rejects unknown flags, missing values, duplicate flags, and extra positionals", () => {
    for (const input of [
      "16 --admin",
      "16 --force",
      "16 --dry-run",
      "16 --merge",
      "16 --delete-branch",
      "16 --base",
      "16 --base --squash",
      "16 --squash --squash",
      "16 --no-wait --no-wait",
      "16 --timeout-minutes",
      "16 --timeout-minutes -5",
      "16 --timeout-minutes abc",
      "16 --poll-seconds 1.2.3",
      "16 --poll-seconds --squash",
      "16 extra",
    ]) {
      const result = parseMergeArgs(input);
      expect(result.ok, input).toBe(false);
      if (!result.ok) expect(result.error).toBe("invalid_argument");
    }
  });

  it("fills timeout/poll defaults from config and keeps explicit overrides", () => {
    const config = { timeoutMinutes: 25, pollSeconds: 15, confirmation: true };
    expect(buildMergeRunnerFlags(parsed("16"), config)).toEqual([
      "--timeout-minutes",
      "25",
      "--poll-seconds",
      "15",
    ]);
    expect(
      buildMergeRunnerFlags(
        parsed("#16", {
          base: "main",
          squash: true,
          noWait: true,
          timeoutMinutes: 7,
          pollSeconds: 3,
        }),
        config,
      ),
    ).toEqual([
      "--base",
      "main",
      "--squash",
      "--no-wait",
      "--timeout-minutes",
      "7",
      "--poll-seconds",
      "3",
    ]);
  });
});

describe("Autopilot merge invocation and environment", () => {
  it("strips task/job markers and passes argv without a shell", async () => {
    const root = await makeTemp();
    const scriptsDir = path.join(root, "scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    const wrapper = path.join(scriptsDir, "autopilot-local");
    await fs.writeFile(wrapper, "#!/bin/sh\n", "utf8");
    await fs.chmod(wrapper, 0o755);

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      AUTOPILOT_TASK_MODE: "1",
      AUTOPILOT_JOB_ID: "job-123",
      autopilot_task_mode: "lower",
      SECRET_TOKEN: "keep-out-of-errors",
    };
    const invocation = buildMergeInvocation({
      projectRoot: root,
      parsed: parsed("feature/$HOME;touch-pwned", {
        base: "main",
        squash: true,
        noWait: true,
      }),
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      env: baseEnv,
    });

    expect(invocation.runner).toBe("wrapper");
    expect(invocation.command).toBe(path.join(root, "scripts", "autopilot-local"));
    expect(invocation.args).toEqual([
      "merge",
      "feature/$HOME;touch-pwned",
      "--base",
      "main",
      "--squash",
      "--no-wait",
      "--timeout-minutes",
      "25",
      "--poll-seconds",
      "15",
    ]);
    expect(invocation.cwd).toBe(path.resolve(root));
    expect(invocation.shell).toBe(false);
    expect(invocation.env.AUTOPILOT_TASK_MODE).toBeUndefined();
    expect(invocation.env.AUTOPILOT_JOB_ID).toBeUndefined();
    expect(invocation.env.autopilot_task_mode).toBeUndefined();
    expect(invocation.env.PATH).toBe("/usr/bin:/bin");
    expect(invocation.env.PWD).toBe(path.resolve(root));

    expect(isMergeTaskModeEnv({ AUTOPILOT_TASK_MODE: "1" })).toBe(true);
    expect(isMergeTaskModeEnv({ AUTOPILOT_JOB_ID: "job" })).toBe(true);
    expect(isMergeTaskModeEnv({ AUTOPILOT_TASK_MODE: "  " })).toBe(false);
    const stripped = buildMergeChildEnv(baseEnv, { AUTOPILOT_JOB_ID: "nope", EXTRA: "ok" });
    expect(stripped.AUTOPILOT_TASK_MODE).toBeUndefined();
    expect(stripped.AUTOPILOT_JOB_ID).toBeUndefined();
    expect(stripped.EXTRA).toBe("ok");
  });

  it("falls back to python3 -m with the wrapper PYTHONPATH rules", async () => {
    const root = await makeTemp();
    const config = { timeoutMinutes: 25, pollSeconds: 15, confirmation: true };
    const baseEnv = { PATH: "/usr/bin", AUTOPILOT_TASK_MODE: "1" };

    const plain = buildMergeInvocation({
      projectRoot: root,
      parsed: parsed("#9"),
      config,
      env: baseEnv,
    });
    expect(plain.runner).toBe("python");
    expect(plain.command).toBe("python3");
    expect(plain.args).toEqual([
      "-m",
      "autopilot_lane.local_runner",
      "--repo",
      path.resolve(root),
      "merge",
      "#9",
      "--timeout-minutes",
      "25",
      "--poll-seconds",
      "15",
    ]);
    expect(plain.cwd).toBe(path.resolve(root));
    expect(plain.env.PYTHONPATH).toBe(path.join(path.resolve(root), "src"));
    expect(plain.env.AUTOPILOT_TASK_MODE).toBeUndefined();

    const vendored = await makeTemp();
    await fs.mkdir(path.join(vendored, "autopilot"), { recursive: true });
    await fs.writeFile(path.join(vendored, "autopilot", "VERSION"), "1.0.0\n", "utf8");
    const vendoredInvocation = buildMergeInvocation({
      projectRoot: vendored,
      parsed: parsed("9", { squash: true }),
      config,
      env: { PATH: "/usr/bin", PYTHONPATH: "/existing/python" },
    });
    expect(vendoredInvocation.env.PYTHONPATH).toBe(
      `${path.join(path.resolve(vendored), "autopilot", "src")}${path.delimiter}/existing/python`,
    );
    expect(vendoredInvocation.args).toContain("--squash");

    const nonExecutable = await makeTemp();
    const scriptsDir = path.join(nonExecutable, "scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    const wrapper = path.join(scriptsDir, "autopilot-local");
    await fs.writeFile(wrapper, "#!/bin/sh\n", "utf8");
    await fs.chmod(wrapper, 0o644);
    const fallback = buildMergeInvocation({
      projectRoot: nonExecutable,
      parsed: parsed("9"),
      config,
      env: { PATH: "/usr/bin" },
    });
    expect(fallback.runner).toBe("python");
  });
});

describe("Autopilot merge project resolution", () => {
  it("resolves the main project from a linked worktree and enforces allowed roots", async () => {
    const temp = await makeTemp();
    const mainRoot = path.join(temp, "projects", "app");
    const linkedRoot = path.join(temp, "worktrees", "app-task");
    await fs.mkdir(path.join(mainRoot, ".git", "worktrees", "app-task"), { recursive: true });
    await fs.mkdir(linkedRoot, { recursive: true });
    await fs.writeFile(
      path.join(linkedRoot, ".git"),
      `gitdir: ${path.join(mainRoot, ".git", "worktrees", "app-task")}\n`,
      "utf8",
    );
    const allowedRoots = [path.join(temp, "projects")];

    const resolved = await resolveMergeProject(
      { worktree: linkedRoot, name: "App" },
      { projectRoots: allowedRoots },
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.project.root).toBe(await fs.realpath(mainRoot));
      expect(resolved.project.name).toBe("App");
      expect(resolved.project.activeWorktree).toBe(path.resolve(linkedRoot));
    }

    const outsideRoot = path.join(temp, "elsewhere");
    await fs.mkdir(path.join(outsideRoot, ".git"), { recursive: true });
    const denied = await resolveMergeProject(
      { worktree: outsideRoot, name: "Elsewhere" },
      { projectRoots: allowedRoots },
    );
    expect(denied).toEqual({ ok: false, reason: "not_allowed" });

    const linkedOutside = await resolveMergeProject(
      { worktree: linkedRoot, name: "App" },
      { projectRoots: [path.join(mainRoot, ".git")] },
    );
    expect(linkedOutside).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("reports disabled, no project, missing folder, and non-git projects", async () => {
    const temp = await makeTemp();
    expect(
      await resolveMergeProject({ worktree: temp }, { projectRoots: [] }),
    ).toEqual({ ok: false, reason: "disabled" });
    expect(
      await resolveMergeProject(undefined, { projectRoots: [temp] }),
    ).toEqual({ ok: false, reason: "no_project" });
    expect(
      await resolveMergeProject(
        { worktree: path.join(temp, "missing") },
        { projectRoots: [temp] },
      ),
    ).toEqual({ ok: false, reason: "missing_folder" });

    const notGit = path.join(temp, "plain");
    await fs.mkdir(notGit, { recursive: true });
    expect(
      await resolveMergeProject({ worktree: notGit }, { projectRoots: [temp] }),
    ).toEqual({ ok: false, reason: "not_git" });
  });

  it("canonicalizes symlinked roots before containment checks", async () => {
    const temp = await makeTemp();
    const realRoot = path.join(temp, "real-projects");
    const projectDir = path.join(realRoot, "alpha");
    await fs.mkdir(path.join(projectDir, ".git"), { recursive: true });
    const symlinkRoot = path.join(temp, "link-projects");
    await fs.symlink(realRoot, symlinkRoot);
    const resolved = await resolveMergeProject(
      { worktree: projectDir, name: "Alpha" },
      { projectRoots: [symlinkRoot] },
    );
    expect(resolved.ok).toBe(true);
  });
});

describe("Autopilot merge output extraction", () => {
  it("extracts PR URL and merge commit from runner output", () => {
    const outcome = extractMergeOutcome(
      [
        "merging PR #16 (merge commit, delete branch): https://github.com/o/r/pull/16",
        "checks passed for PR #16: ci",
        "result: merged PR #16 https://github.com/o/r/pull/16",
        "commit: 0123456789abcdef",
        "branch: feature/merge",
      ].join("\n"),
    );
    expect(outcome).toEqual({
      prUrl: "https://github.com/o/r/pull/16",
      mergeCommit: "0123456789abcdef",
    });
    expect(extractMergeOutcome("merged PR #2: https://github.com/o/r/pull/2\nmerge commit: abcdef1")).toEqual({
      prUrl: "https://github.com/o/r/pull/2",
      mergeCommit: "abcdef1",
    });
  });

  it("extracts the runner error line without unrelated logs", () => {
    expect(
      extractMergeFailureMessage(
        "waiting for checks on PR #16 (pending: ci)\n",
        "autopilot-local: error: PR #16 comes from a fork; refusing to merge fork PRs\n",
      ),
    ).toBe("PR #16 comes from a fork; refusing to merge fork PRs");
    expect(extractMergeFailureMessage("", "some raw failure\nmore")).toBe("some raw failure");
  });
});

describe("Autopilot merge confirmation store", () => {
  it("issues UUID tokens that fit Telegram callback_data and consumes them once", () => {
    const now = 1_000_000;
    const store = new MergeConfirmationStore({ now: () => now });
    const pending = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo",
      projectName: "Repo",
      target: "16",
      parsed: parsed(),
      flags: ["--timeout-minutes", "25"],
    });
    expect(pending.token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const confirmData = mergeCallbackData("confirm", pending.token);
    const cancelData = mergeCallbackData("cancel", pending.token);
    expect(confirmData.startsWith(MERGE_CONFIRM_PREFIX)).toBe(true);
    expect(cancelData.startsWith(MERGE_CANCEL_PREFIX)).toBe(true);
    expect(Buffer.byteLength(confirmData, "utf8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(cancelData, "utf8")).toBeLessThanOrEqual(64);
    expect(parseMergeCallbackData(confirmData)).toEqual({
      action: "confirm",
      token: pending.token,
    });
    expect(parseMergeCallbackData(cancelData)).toEqual({
      action: "cancel",
      token: pending.token,
    });
    expect(parseMergeCallbackData("autopilot:merge:confirm:nope")).toBeNull();
    expect(parseMergeCallbackData("autopilot:merge:other:123")).toBeNull();

    const confirmed = store.consume(pending.token, "confirm", { chatId: 42, userId: 7 });
    expect(confirmed.ok).toBe(true);
    const reused = store.consume(pending.token, "confirm", { chatId: 42, userId: 7 });
    expect(reused).toEqual({ ok: false, reason: "used" });
    const cancelledAfter = store.consume(pending.token, "cancel", { chatId: 42, userId: 7 });
    expect(cancelledAfter).toEqual({ ok: false, reason: "used" });
    expect(now).toBe(1_000_000);
  });

  it("rejects expired, unknown, and foreign-chat tokens without consuming them", () => {
    let now = 5_000;
    const store = new MergeConfirmationStore({ now: () => now });
    const pending = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo",
      projectName: "Repo",
      target: "16",
      parsed: parsed(),
      flags: [],
    });

    expect(store.consume("00000000-0000-4000-8000-000000000000", "confirm", {
      chatId: 42,
      userId: 7,
    })).toEqual({ ok: false, reason: "unknown" });
    expect(store.consume(pending.token, "confirm", { chatId: 99, userId: 7 })).toEqual({
      ok: false,
      reason: "foreign",
    });
    expect(store.consume(pending.token, "confirm", { chatId: 42, userId: 8 })).toEqual({
      ok: false,
      reason: "foreign",
    });
    // Foreign attempts do not consume the owner's token.
    expect(store.consume(pending.token, "cancel", { chatId: 42, userId: 7 }).ok).toBe(true);

    const expiring = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo",
      projectName: "Repo",
      target: "17",
      parsed: parsed("17"),
      flags: [],
    });
    now += 120_000;
    expect(store.consume(expiring.token, "confirm", { chatId: 42, userId: 7 })).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(store.consume(expiring.token, "cancel", { chatId: 42, userId: 7 })).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("keeps one outstanding confirmation per chat and project", () => {
    const now = 1_000;
    const store = new MergeConfirmationStore({ now: () => now });
    const first = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo-a",
      projectName: "A",
      target: "1",
      parsed: parsed("1"),
      flags: [],
    });
    const second = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo-a",
      projectName: "A",
      target: "2",
      parsed: parsed("2"),
      flags: [],
    });
    expect(store.consume(first.token, "confirm", { chatId: 42, userId: 7 })).toEqual({
      ok: false,
      reason: "used",
    });
    expect(store.consume(second.token, "confirm", { chatId: 42, userId: 7 }).ok).toBe(true);

    const otherProject = store.create({
      chatId: 42,
      userId: 7,
      projectRoot: "/repo-b",
      projectName: "B",
      target: "3",
      parsed: parsed("3"),
      flags: [],
    });
    expect(store.consume(otherProject.token, "cancel", { chatId: 42, userId: 7 }).ok).toBe(true);
  });
});

describe("MergeService execution", () => {
  it("runs the runner and reports success with PR URL and merge commit", async () => {
    const root = await makeTemp();
    const fake = createFakeSpawn((child) => {
      child.stdout.emit("data", "result: merged PR #16 https://github.com/o/r/pull/16\n");
      child.stdout.emit("data", "commit: abcdef123456\nbranch: feature/x\n");
      child.emit("close", 0, null);
    });
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({
        PATH: "/usr/bin",
        AUTOPILOT_TASK_MODE: "1",
        AUTOPILOT_JOB_ID: "job-x",
      }),
    });
    const result = await service.runMerge({ projectRoot: root, parsed: parsed("#16") });
    expect(result.status).toBe("success");
    expect(result.exitCode).toBe(0);
    expect(result.prUrl).toBe("https://github.com/o/r/pull/16");
    expect(result.mergeCommit).toBe("abcdef123456");
    expect(result.output).toContain("merged PR #16");
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.args).toEqual([
      "-m",
      "autopilot_lane.local_runner",
      "--repo",
      path.resolve(root),
      "merge",
      "#16",
      "--timeout-minutes",
      "25",
      "--poll-seconds",
      "15",
    ]);
    expect(call.options.shell).toBe(false);
    expect(call.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(call.options.cwd).toBe(path.resolve(root));
    expect(call.options.env.AUTOPILOT_TASK_MODE).toBeUndefined();
    expect(call.options.env.AUTOPILOT_JOB_ID).toBeUndefined();
  });

  it("reports refusal/failure messages and never retries the merge", async () => {
    const root = await makeTemp();
    const fake = createFakeSpawn((child) => {
      child.stderr.emit(
        "data",
        "autopilot-local: error: PR #16 comes from a fork; refusing to merge fork PRs\n",
      );
      child.emit("close", 2, null);
    });
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const result = await service.runMerge({ projectRoot: root, parsed: parsed("16") });
    expect(result.status).toBe("failure");
    expect(result.exitCode).toBe(2);
    expect(result.errorMessage).toContain("refusing to merge fork PRs");
    expect(fake.calls).toHaveLength(1);
  });

  it("handles spawn ENOENT and synchronous spawn errors cleanly", async () => {
    const root = await makeTemp();
    const fake = createFakeSpawn((child) => {
      const error = new Error("spawn python3 ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      child.emit("error", error);
    });
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const missing = await service.runMerge({ projectRoot: root, parsed: parsed("16") });
    expect(missing.status).toBe("spawn_error");
    expect(missing.errorMessage).toBe("command not found: python3");

    const throwingService = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: () => {
        throw new Error("permission denied");
      },
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const thrown = await throwingService.runMerge({ projectRoot: root, parsed: parsed("16") });
    expect(thrown.status).toBe("spawn_error");
    expect(thrown.errorMessage).toContain("permission denied");
  });

  it("kills the child process tree and reports timeout clearly", async () => {
    vi.useFakeTimers();
    const root = await makeTemp();
    const fake = createFakeSpawn();
    const service = new MergeService({
      config: { timeoutMinutes: 0, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const promise = service.runMerge({ projectRoot: root, parsed: parsed("16") });
    await flushMicrotasks();
    expect(fake.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await promise;
    expect(result.status).toBe("timeout");
    expect(result.timedOut).toBe(true);
    expect(result.errorMessage).toContain("timed out");
    expect(fake.children[0]!.kill).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses concurrent merges for the same project and releases the lock afterwards", async () => {
    const root = await makeTemp();
    const otherRoot = await makeTemp();
    const fake = createFakeSpawn();
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root, otherRoot],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const first = service.runMerge({ projectRoot: root, parsed: parsed("16") });
    await flushMicrotasks();
    expect(service.isRunning(root)).toBe(true);
    const busy = await service.runMerge({ projectRoot: root, parsed: parsed("17") });
    expect(busy.status).toBe("busy");
    expect(fake.calls).toHaveLength(1);

    const parallelOther = service.runMerge({ projectRoot: otherRoot, parsed: parsed("18") });
    await flushMicrotasks();
    expect(fake.calls).toHaveLength(2);
    fake.children[1]!.emit("close", 0, null);
    expect((await parallelOther).status).toBe("success");

    fake.children[0]!.emit("close", 0, null);
    expect((await first).status).toBe("success");
    expect(service.isRunning(root)).toBe(false);

    const third = service.runMerge({ projectRoot: root, parsed: parsed("19") });
    await flushMicrotasks();
    expect(fake.calls).toHaveLength(3);
    fake.children[2]!.emit("close", 0, null);
    expect((await third).status).toBe("success");
  });

  it("reports serialized progress updates and stops timers after completion", async () => {
    vi.useFakeTimers();
    const root = await makeTemp();
    const fake = createFakeSpawn();
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const updates: number[] = [];
    let active = 0;
    let maxActive = 0;
    const promise = service.runMerge({
      projectRoot: root,
      parsed: parsed("16"),
      hooks: {
        progressIntervalMs: 5_000,
        onProgress: async (elapsed) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          updates.push(elapsed);
          await Promise.resolve();
          active -= 1;
        },
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBe(1);
    expect(updates[0]).toBe(5);
    fake.children[0]!.emit("close", 0, null);
    const result = await promise;
    expect(result.status).toBe("success");
    expect(vi.getTimerCount()).toBe(0);
    const countAfterFinish = updates.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(updates.length).toBe(countAfterFinish);
  });

  it("aborts active runs and clears pending tokens on shutdown", async () => {
    const root = await makeTemp();
    const fake = createFakeSpawn();
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    service.confirmations.create({
      chatId: 1,
      userId: 2,
      projectRoot: root,
      projectName: "Repo",
      target: "16",
      parsed: parsed(),
      flags: [],
    });
    const promise = service.runMerge({ projectRoot: root, parsed: parsed("16") });
    await flushMicrotasks();
    service.shutdown("app_shutdown");
    const result = await promise;
    expect(result.status).toBe("aborted");
    expect(result.errorMessage).toBe("app_shutdown");
    expect(fake.children[0]!.kill).toHaveBeenCalled();
    expect(service.confirmations.size()).toBe(0);
    expect(service.isRunning(root)).toBe(false);
  });

  it("bounds captured output", async () => {
    const root = await makeTemp();
    const fake = createFakeSpawn((child) => {
      child.stdout.emit("data", Buffer.alloc(100_000, "a"));
      child.emit("close", 0, null);
    });
    const service = new MergeService({
      config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
      projectRoots: [root],
      spawn: fake.spawn,
      getEnv: () => ({ PATH: "/usr/bin" }),
    });
    const result: MergeRunResult = await service.runMerge({
      projectRoot: root,
      parsed: parsed("16"),
    });
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(64 * 1024);
  });

  it("does not spawn gh or call network APIs itself", () => {
    const serviceSource = readFileSync("src/autopilot/merge-service.ts", "utf8");
    const flowSource = readFileSync("src/autopilot/merge-flow.ts", "utf8");
    for (const source of [serviceSource, flowSource]) {
      expect(source).not.toMatch(/spawn\(\s*["']gh["']/);
      expect(source).not.toMatch(/execFile\(\s*["']gh["']/);
      expect(source).not.toMatch(/["']pr["']\s*,\s*["']merge["']/);
      expect(source).not.toContain("fetch(");
    }
  });
});
