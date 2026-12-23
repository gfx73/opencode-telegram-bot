import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { handleMergeCallback } from "../../../src/bot/callbacks/merge-callback-handler.js";
import {
  MergeConfirmationStore,
  MergeService,
  mergeCallbackData,
  type MergeChildProcess,
  type MergeSpawn,
  type ParsedMergeArgs,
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

function parsed(target = "16"): ParsedMergeArgs {
  return { target, flags: { squash: false, noWait: false } };
}

async function createHarness(options: { spawn?: MergeSpawn } = {}) {
  const temp = await createTempDir("merge-callback-test-");
  cleanups.push(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "project");
  await fs.mkdir(root, { recursive: true });
  const realRoot = await fs.realpath(root);
  let now = 1_000_000;
  const confirmations = new MergeConfirmationStore({ now: () => now });
  const fake = createFakeSpawn();
  const service = new MergeService({
    config: { timeoutMinutes: 25, pollSeconds: 15, confirmation: true },
    projectRoots: [temp],
    spawn: options.spawn ?? fake.spawn,
    getEnv: () => ({ PATH: "/usr/bin", AUTOPILOT_TASK_MODE: "1", AUTOPILOT_JOB_ID: "job" }),
    confirmations,
  });
  const createPending = (overrides: Partial<{ chatId: number; userId: number; target: string }> = {}) =>
    confirmations.create({
      chatId: overrides.chatId ?? 42,
      userId: overrides.userId ?? 7,
      projectRoot: realRoot,
      projectName: "Alpha Project",
      target: overrides.target ?? "16",
      parsed: parsed(overrides.target ?? "16"),
      flags: ["--timeout-minutes", "25", "--poll-seconds", "15"],
    });
  return {
    temp,
    realRoot,
    service,
    confirmations,
    fake,
    createPending,
    advanceNow: (ms: number) => {
      now += ms;
    },
  };
}

function createCallbackContext(
  data: string,
  options: { chatId?: number; userId?: number } = {},
) {
  const answerCallbackQuery = vi.fn(async () => undefined);
  const editMessageText = vi.fn(async () => true);
  const sendMessage = vi.fn(async () => ({ message_id: 50 }));
  const apiEditMessageText = vi.fn(async () => true);
  const deleteMessage = vi.fn(async () => true);
  const reply = vi.fn(async (_text: string, _options?: unknown) => ({ message_id: 51 }));
  const ctx = {
    callbackQuery: { data, message: { message_id: 10 } },
    chat: { id: options.chatId ?? 42, type: "private" },
    from: { id: options.userId ?? 7 },
    answerCallbackQuery,
    editMessageText,
    reply,
    api: {
      sendMessage,
      editMessageText: apiEditMessageText,
      deleteMessage,
    },
  } as unknown as Context;
  return {
    ctx,
    answerCallbackQuery,
    editMessageText,
    sendMessage,
    apiEditMessageText,
    deleteMessage,
    reply,
  };
}

describe("bot/callbacks/merge-callback-handler", () => {
  it("returns false for callbacks outside the merge prefix", async () => {
    const h = await createHarness();
    const calls = createCallbackContext("autopilot:jobs:page:all:1");
    const handled = await handleMergeCallback(calls.ctx, {
      autopilotMergeService: h.service,
    });
    expect(handled).toBe(false);
    expect(calls.answerCallbackQuery).not.toHaveBeenCalled();
  });

  it("politely rejects malformed or unknown callback data without throwing", async () => {
    const h = await createHarness();
    const malformed = createCallbackContext("autopilot:merge:confirm:not-a-token");
    expect(
      await handleMergeCallback(malformed.ctx, { autopilotMergeService: h.service }),
    ).toBe(true);
    expect(malformed.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: "This merge confirmation is not valid.", show_alert: true }),
    );

    const unknown = createCallbackContext(
      mergeCallbackData("confirm", "00000000-0000-4000-8000-000000000000"),
    );
    expect(await handleMergeCallback(unknown.ctx, { autopilotMergeService: h.service })).toBe(true);
    expect(unknown.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: "This merge confirmation is not valid.", show_alert: true }),
    );
    expect(h.fake.calls).toHaveLength(0);
  });

  it("confirms: answers, removes buttons, runs once, sends silent progress and a normal final message", async () => {
    const fake = successSpawn();
    const h = await createHarness({ spawn: fake.spawn });
    const pending = h.createPending({ target: "#16" });
    const calls = createCallbackContext(mergeCallbackData("confirm", pending.token));

    const handled = await handleMergeCallback(
      calls.ctx,
      { autopilotMergeService: h.service },
      { env: {} },
    );

    expect(handled).toBe(true);
    expect(calls.answerCallbackQuery).toHaveBeenCalled();
    expect(calls.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining("Starting merge of #16 in Alpha Project"),
      { reply_markup: { inline_keyboard: [] } },
    );
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.args).toContain("merge");
    expect(fake.calls[0]!.args).toContain("#16");
    expect(fake.calls[0]!.options.env.AUTOPILOT_TASK_MODE).toBeUndefined();
    expect(fake.calls[0]!.options.env.AUTOPILOT_JOB_ID).toBeUndefined();

    expect(calls.reply).toHaveBeenCalledTimes(2);
    const progress = calls.reply.mock.calls[0]!;
    expect(progress[0]).toContain("Merging #16 in Alpha Project");
    expect(progress[1]).toEqual({ disable_notification: true });
    const final = calls.reply.mock.calls[1]!;
    expect(final[0]).toContain("Merged #16 in Alpha Project");
    expect(final[0]).toContain("https://github.com/o/r/pull/16");
    expect(final[0]).toContain("abcdef1");
    expect(final[1]).toBeUndefined();
    expect(calls.deleteMessage).toHaveBeenCalledWith(42, 51);

    // Replaying the same callback is rejected without a second merge.
    const replay = createCallbackContext(mergeCallbackData("confirm", pending.token));
    expect(
      await handleMergeCallback(replay.ctx, { autopilotMergeService: h.service }, { env: {} }),
    ).toBe(true);
    expect(replay.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: "This merge confirmation was already used.", show_alert: true }),
    );
    expect(replay.editMessageText).not.toHaveBeenCalled();
    expect(replay.reply).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(1);
  });

  it("cancels: answers, removes buttons, and never runs the merge", async () => {
    const h = await createHarness();
    const pending = h.createPending({ target: "17" });
    const calls = createCallbackContext(mergeCallbackData("cancel", pending.token));

    const handled = await handleMergeCallback(
      calls.ctx,
      { autopilotMergeService: h.service },
      { env: {} },
    );

    expect(handled).toBe(true);
    expect(calls.answerCallbackQuery).toHaveBeenCalledWith();
    expect(calls.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining("Merge cancelled for 17 in Alpha Project"),
      { reply_markup: { inline_keyboard: [] } },
    );
    expect(calls.reply).not.toHaveBeenCalled();
    expect(h.fake.calls).toHaveLength(0);

    const replay = createCallbackContext(mergeCallbackData("cancel", pending.token));
    await handleMergeCallback(replay.ctx, { autopilotMergeService: h.service }, { env: {} });
    expect(replay.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: "This merge confirmation was already used.", show_alert: true }),
    );
  });

  it("rejects expired tokens without executing", async () => {
    const h = await createHarness();
    const pending = h.createPending();
    h.advanceNow(120_000);
    const calls = createCallbackContext(mergeCallbackData("confirm", pending.token));

    await handleMergeCallback(calls.ctx, { autopilotMergeService: h.service }, { env: {} });

    expect(calls.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: "This merge confirmation has expired.", show_alert: true }),
    );
    expect(calls.editMessageText).not.toHaveBeenCalled();
    expect(calls.reply).not.toHaveBeenCalled();
    expect(h.fake.calls).toHaveLength(0);
  });

  it("rejects foreign chat/user attempts without consuming the owner's token", async () => {
    const fake = successSpawn();
    const h = await createHarness({ spawn: fake.spawn });
    const pending = h.createPending();

    const foreignChat = createCallbackContext(mergeCallbackData("confirm", pending.token), {
      chatId: 99,
      userId: 7,
    });
    await handleMergeCallback(foreignChat.ctx, { autopilotMergeService: h.service }, { env: {} });
    expect(foreignChat.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "This merge confirmation belongs to another chat.",
        show_alert: true,
      }),
    );

    const foreignUser = createCallbackContext(mergeCallbackData("confirm", pending.token), {
      chatId: 42,
      userId: 8,
    });
    await handleMergeCallback(foreignUser.ctx, { autopilotMergeService: h.service }, { env: {} });
    expect(foreignUser.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "This merge confirmation belongs to another chat.",
        show_alert: true,
      }),
    );
    expect(fake.calls).toHaveLength(0);

    const owner = createCallbackContext(mergeCallbackData("confirm", pending.token));
    await handleMergeCallback(owner.ctx, { autopilotMergeService: h.service }, { env: {} });
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses to execute a confirmed token when task/job mode env is set", async () => {
    const h = await createHarness();
    const pending = h.createPending();
    const calls = createCallbackContext(mergeCallbackData("confirm", pending.token));

    await handleMergeCallback(
      calls.ctx,
      { autopilotMergeService: h.service },
      { env: { AUTOPILOT_TASK_MODE: "1" } },
    );

    expect(calls.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining("task/job mode"),
      { reply_markup: { inline_keyboard: [] } },
    );
    expect(calls.reply).not.toHaveBeenCalled();
    expect(h.fake.calls).toHaveLength(0);
  });

  it("shows sanitized failure output with a hint when the runner refuses", async () => {
    const failing = createFakeSpawn((child) => {
      child.stderr.emit(
        "data",
        "autopilot-local: error: PR #16 comes from a fork; refusing to merge fork PRs\n",
      );
      child.emit("close", 2, null);
    });
    const h = await createHarness({ spawn: failing.spawn });
    const pending = h.createPending();
    const calls = createCallbackContext(mergeCallbackData("confirm", pending.token));

    await handleMergeCallback(calls.ctx, { autopilotMergeService: h.service }, { env: {} });

    expect(failing.calls).toHaveLength(1);
    const finalCall = calls.reply.mock.calls[1]!;
    expect(finalCall[0]).toContain("Merge failed in Alpha Project");
    expect(finalCall[0]).toContain("refusing to merge fork PRs");
    expect(finalCall[0]).toContain("Hint:");
    expect(finalCall[0]).not.toContain("Merged 16");
    expect(finalCall[1]).toBeUndefined();
  });
});
