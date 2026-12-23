import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatMergeConfirmation,
  formatMergeFinalMessage,
  formatMergeProgressText,
  runMergeFlow,
  selectMergeFailureHint,
  createMergeTelegram,
  type MergeMessageOptions,
  type MergeTelegram,
} from "../../src/autopilot/merge-flow.js";
import {
  MergeConfirmationStore,
  MergeService,
  type MergeChildProcess,
  type MergeRunResult,
  type MergeSpawn,
  type ParsedMergeArgs,
} from "../../src/autopilot/merge-service.js";
import { clearRegisteredAutopilotSecretsForTests } from "../../src/autopilot/sanitize.js";
import { createTempDir } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  clearRegisteredAutopilotSecretsForTests();
  vi.useRealTimers();
});

async function makeTemp(): Promise<string> {
  const dir = await createTempDir("merge-flow-test-");
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

class FakeChild extends EventEmitter {
  pid: number | undefined = undefined;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn(() => true);
}

function fakeSpawn(behavior?: (child: FakeChild) => void): {
  spawn: MergeSpawn;
  children: FakeChild[];
} {
  const children: FakeChild[] = [];
  const spawn: MergeSpawn = () => {
    const child = new FakeChild();
    children.push(child);
    if (behavior) queueMicrotask(() => behavior(child));
    return child as unknown as MergeChildProcess;
  };
  return { spawn, children };
}

function parsed(target = "16"): ParsedMergeArgs {
  return { target, flags: { squash: false, noWait: false } };
}

function makeService(root: string, spawn: MergeSpawn, overrides: { timeoutMinutes?: number } = {}) {
  return new MergeService({
    config: {
      timeoutMinutes: overrides.timeoutMinutes ?? 25,
      pollSeconds: 15,
      confirmation: true,
    },
    projectRoots: [root],
    spawn,
    getEnv: () => ({ PATH: "/usr/bin" }),
  });
}

interface FakeTelegramHarness {
  telegram: MergeTelegram;
  sent: Array<{ text: string; options?: MergeMessageOptions | undefined }>;
  edits: Array<{
    messageId: number;
    text: string;
    options?: MergeMessageOptions | undefined;
  }>;
  deleted: number[];
}

function createFakeTelegram(): FakeTelegramHarness {
  const sent: FakeTelegramHarness["sent"] = [];
  const edits: FakeTelegramHarness["edits"] = [];
  const deleted: number[] = [];
  let nextId = 100;
  return {
    sent,
    edits,
    deleted,
    telegram: {
      send: async (text, options) => {
        sent.push({ text, options });
        return { message_id: nextId++ };
      },
      edit: async (messageId, text, options) => {
        edits.push({ messageId, text, options });
      },
      deleteMessage: async (messageId) => {
        deleted.push(messageId);
      },
    },
  };
}

describe("merge flow formatting", () => {
  it("formats the confirmation with project, path, raw target, flags, and warning", () => {
    const store = new MergeConfirmationStore({ now: () => 1_000 });
    const pending = store.create({
      chatId: 1,
      userId: 2,
      projectRoot: "/tmp/my-project",
      projectName: "My Project",
      target: "#16",
      parsed: parsed("#16"),
      flags: ["--squash", "--timeout-minutes", "25", "--poll-seconds", "15"],
    });
    const text = formatMergeConfirmation(pending);
    expect(text).toContain("My Project");
    expect(text).toContain("/tmp/my-project");
    expect(text).toContain("Target: #16");
    expect(text).toContain("--squash");
    expect(text).toContain("draft PRs ready");
    expect(text).toContain("cannot be undone");
    expect(text).toContain("120s");
    expect(text.length).toBeLessThanOrEqual(4096);
  });

  it("formats progress with target, project, and elapsed time", () => {
    const text = formatMergeProgressText({ target: "16", project: "Repo", elapsedSeconds: 65 });
    expect(text).toContain("16");
    expect(text).toContain("Repo");
    expect(text).toContain("1m 05s");
    expect(text).toContain("waiting for checks");
  });

  it("formats success, failure, timeout, spawn error, busy, and aborted results safely", () => {
    const success: MergeRunResult = {
      status: "success",
      projectRoot: "/repo",
      target: "16",
      exitCode: 0,
      stdout: "result: merged PR #16 https://github.com/o/r/pull/16\ncommit: abcdef1\n",
      stderr: "",
      output: "result: merged PR #16 https://github.com/o/r/pull/16\ncommit: abcdef1\n",
      prUrl: "https://github.com/o/r/pull/16",
      mergeCommit: "abcdef1",
      elapsedMs: 1000,
      timedOut: false,
    };
    const successText = formatMergeFinalMessage(success, {
      project: "Repo",
      target: "16",
      timeoutMinutes: 25,
    });
    expect(successText).toContain("Merged 16 in Repo");
    expect(successText).toContain("https://github.com/o/r/pull/16");
    expect(successText).toContain("abcdef1");
    expect(successText).toContain("result: merged PR #16");

    const failure: MergeRunResult = {
      ...success,
      status: "failure",
      exitCode: 2,
      errorMessage: "PR #16 comes from a fork; refusing to merge fork PRs",
      stdout: "",
      stderr: "",
      output: "",
      prUrl: undefined,
      mergeCommit: undefined,
    };
    const failureText = formatMergeFinalMessage(failure, {
      project: "Repo",
      target: "16",
      timeoutMinutes: 25,
    });
    expect(failureText).toContain("Merge failed in Repo");
    expect(failureText).toContain("refusing to merge fork PRs");
    expect(failureText).toContain("Hint:");
    expect(failureText).toContain("Fork");

    const timeoutText = formatMergeFinalMessage(
      { ...failure, status: "timeout", timedOut: true, errorMessage: "merge timed out" },
      { project: "Repo", target: "16", timeoutMinutes: 25 },
    );
    expect(timeoutText).toContain("timed out in Repo after 25 minutes");
    expect(timeoutText).toContain("PR state");

    const spawnText = formatMergeFinalMessage(
      { ...failure, status: "spawn_error", errorMessage: "command not found: python3" },
      { project: "Repo", target: "16", timeoutMinutes: 25 },
    );
    expect(spawnText).toContain("Could not start the merge runner in Repo");
    expect(spawnText).toContain("python3");

    expect(formatMergeProgressText({ target: "16", project: "Repo", elapsedSeconds: 0 })).toBeTruthy();
    expect(
      formatMergeFinalMessage(
        { ...failure, status: "busy", errorMessage: undefined },
        { project: "Repo", target: "16", timeoutMinutes: 25 },
      ),
    ).toContain("already in progress in Repo");
    expect(
      formatMergeFinalMessage(
        { ...failure, status: "aborted", errorMessage: "shutdown" },
        { project: "Repo", target: "16", timeoutMinutes: 25 },
      ),
    ).toContain("aborted in Repo");
  });

  it("reduces oversized output, redacts secrets, and never exceeds 4096 chars", () => {
    clearRegisteredAutopilotSecretsForTests();
    const longMessage = `github token ghp_${"a".repeat(40)} ${"x".repeat(10_000)}`;
    const text = formatMergeFinalMessage(
      {
        status: "failure",
        projectRoot: "/repo",
        target: "16",
        exitCode: 1,
        stdout: longMessage,
        stderr: "",
        output: longMessage,
        errorMessage: longMessage,
        elapsedMs: 0,
        timedOut: false,
      },
      { project: "Repo", target: "16", timeoutMinutes: 25 },
    );
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).not.toContain("ghp_");
    expect(text).toContain("[redacted]");
  });

  it("selects failure hints for auth, pending/failed checks, base, closed, and task mode", () => {
    const base: MergeRunResult = {
      status: "failure",
      projectRoot: "/repo",
      target: "16",
      exitCode: 2,
      stdout: "",
      stderr: "",
      output: "",
      errorMessage: "",
      elapsedMs: 0,
      timedOut: false,
    };
    const hintFor = (message: string) =>
      selectMergeFailureHint({ ...base, errorMessage: message, stderr: message });
    expect(hintFor("gh auth login required")).toBe("autopilot.merge.hint.gh_auth");
    expect(hintFor("checks are still pending for PR #16: ci")).toBe(
      "autopilot.merge.hint.checks_pending",
    );
    expect(hintFor("required checks failed for PR #16: ci")).toBe(
      "autopilot.merge.hint.checks_failed",
    );
    expect(hintFor("only the default branch is merged unless --base main")).toBe(
      "autopilot.merge.hint.base",
    );
    expect(hintFor("PR #16 is already merged")).toBe("autopilot.merge.hint.closed");
    expect(hintFor("refusing to merge in task mode (AUTOPILOT_TASK_MODE=1)")).toBe(
      "autopilot.merge.hint.task_mode",
    );
    expect(hintFor("PR #16 is a draft and could not be marked ready")).toBe(
      "autopilot.merge.hint.draft",
    );
    expect(selectMergeFailureHint({ ...base, status: "timeout" })).toBe(
      "autopilot.merge.hint.timeout",
    );
    expect(selectMergeFailureHint({ ...base, status: "spawn_error" })).toBe(
      "autopilot.merge.hint.spawn",
    );
  });
});

describe("runMergeFlow Telegram behavior", () => {
  it("sends silent progress, runs once, and sends one normal success notification", async () => {
    const root = await makeTemp();
    const fake = fakeSpawn((child) => {
      child.stdout.emit("data", "result: merged PR #16 https://github.com/o/r/pull/16\ncommit: abcdef1\n");
      child.emit("close", 0, null);
    });
    const service = makeService(root, fake.spawn);
    const tg = createFakeTelegram();

    const result = await runMergeFlow({
      telegram: tg.telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
    });

    expect(result.status).toBe("success");
    expect(fake.children).toHaveLength(1);
    expect(tg.sent).toHaveLength(2);
    expect(tg.sent[0]!.options?.disable_notification).toBe(true);
    expect(tg.sent[0]!.text).toContain("Merging 16 in Repo");
    expect(tg.sent[1]!.options?.disable_notification).toBeUndefined();
    expect(tg.sent[1]!.text).toContain("Merged 16 in Repo");
    expect(tg.sent[1]!.text).toContain("https://github.com/o/r/pull/16");
    expect(tg.sent[1]!.text).toContain("abcdef1");
    expect(tg.deleted).toEqual([100]);
  });

  it("edits progress silently with elapsed time and cleans up the timer", async () => {
    vi.useFakeTimers();
    const root = await makeTemp();
    const fake = fakeSpawn();
    const service = makeService(root, fake.spawn);
    const tg = createFakeTelegram();

    const promise = runMergeFlow({
      telegram: tg.telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
      progressIntervalMs: 10_000,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.resolve();
    expect(tg.edits.length).toBeGreaterThanOrEqual(1);
    expect(tg.edits[0]!.text).toContain("10s");
    expect(tg.edits[0]!.options?.disable_notification).toBe(true);

    fake.children[0]!.emit("close", 0, null);
    const result = await promise;
    expect(result.status).toBe("success");
    expect(vi.getTimerCount()).toBe(0);
    expect(tg.sent.filter((call) => call.options?.disable_notification !== true)).toHaveLength(1);
  });

  it("reports failure output with a hint and never sends a success message", async () => {
    const root = await makeTemp();
    const fake = fakeSpawn((child) => {
      child.stderr.emit(
        "data",
        "autopilot-local: error: required checks failed for PR #16: ci\n",
      );
      child.emit("close", 2, null);
    });
    const service = makeService(root, fake.spawn);
    const tg = createFakeTelegram();
    const result = await runMergeFlow({
      telegram: tg.telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
    });
    expect(result.status).toBe("failure");
    expect(fake.children).toHaveLength(1);
    const final = tg.sent[tg.sent.length - 1]!;
    expect(final.options?.disable_notification).toBeUndefined();
    expect(final.text).toContain("Merge failed in Repo");
    expect(final.text).toContain("required checks failed");
    expect(final.text).toContain("Hint:");
    expect(final.text).not.toContain("Merged 16");
  });

  it("reports timeout and spawn errors as clear final messages", async () => {
    vi.useFakeTimers();
    const root = await makeTemp();
    const fake = fakeSpawn();
    const service = makeService(root, fake.spawn, { timeoutMinutes: 0 });
    const tg = createFakeTelegram();
    const promise = runMergeFlow({
      telegram: tg.telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    const timeoutResult = await promise;
    expect(timeoutResult.status).toBe("timeout");
    expect(tg.sent[tg.sent.length - 1]!.text).toContain("timed out in Repo");
    expect(fake.children[0]!.kill).toHaveBeenCalled();
    vi.useRealTimers();

    const spawnFail = fakeSpawn((child) => {
      const error = new Error("spawn python3 ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      child.emit("error", error);
    });
    const service2 = makeService(root, spawnFail.spawn);
    const tg2 = createFakeTelegram();
    const spawnResult = await runMergeFlow({
      telegram: tg2.telegram,
      service: service2,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
    });
    expect(spawnResult.status).toBe("spawn_error");
    expect(tg2.sent[tg2.sent.length - 1]!.text).toContain("Could not start the merge runner");
    expect(tg2.sent[tg2.sent.length - 1]!.text).toContain("python3");
  });

  it("refuses to start a second merge in the same project with a clear busy message", async () => {
    const root = await makeTemp();
    const fake = fakeSpawn();
    const service = makeService(root, fake.spawn);
    const first = service.runMerge({ projectRoot: root, parsed: parsed("16") });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.isRunning(root)).toBe(true);

    const tg = createFakeTelegram();
    const busy = await runMergeFlow({
      telegram: tg.telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("17"),
    });
    expect(busy.status).toBe("busy");
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]!.text).toContain("already in progress in Repo");
    expect(fake.children).toHaveLength(1);

    fake.children[0]!.emit("close", 0, null);
    expect((await first).status).toBe("success");
  });

  it("adapts a grammY-like context without api methods via reply/edit/delete", async () => {
    const root = await makeTemp();
    const fake = fakeSpawn((child) => {
      child.emit("close", 0, null);
    });
    const service = makeService(root, fake.spawn);
    const calls: string[] = [];
    const ctx = {
      chat: { id: 42 },
      reply: vi.fn(async (text: string, _options?: unknown) => {
        calls.push(`reply:${text}`);
        return { message_id: 7 };
      }),
      editMessageText: vi.fn(async (text: string) => {
        calls.push(`edit:${text}`);
      }),
      deleteMessage: vi.fn(async () => {
        calls.push("delete");
      }),
    };
    const telegram = createMergeTelegram(ctx as never);
    const result = await runMergeFlow({
      telegram,
      service,
      project: { root, name: "Repo" },
      parsed: parsed("16"),
    });
    expect(result.status).toBe("success");
    expect(ctx.reply).toHaveBeenCalledTimes(2);
    expect(ctx.reply.mock.calls[0]?.[1]).toEqual({ disable_notification: true });
    expect(ctx.reply.mock.calls[1]?.[1]).toBeUndefined();
    expect(ctx.deleteMessage).toHaveBeenCalledTimes(1);
  });
});
