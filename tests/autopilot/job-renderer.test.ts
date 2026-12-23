import { describe, expect, it } from "vitest";
import {
  JobRenderer,
  buildReasoningPart,
  formatFinalMessage,
  formatHeartbeatMessage,
  hashMessageText,
  type JobRendererOptions,
} from "../../src/autopilot/job-renderer.js";
import type {
  JobDeliveryState,
  JobJournalEvent,
  NotifyMode,
} from "../../src/autopilot/types.js";
import {
  FakeTelegramApi,
  makeJournalEvent,
  telegramBadRequest,
  telegramRateLimit,
} from "./helpers.js";

const JOB_ID = "20261223-120000-fix";
const CHAT_ID = 123456789;
const ROOT = "/projects/demo";

function makeState(nowMs: number, notify: NotifyMode = "full"): JobDeliveryState {
  return {
    lastSeq: 0,
    eventOffset: 0,
    messageIds: {},
    sentHashes: {},
    finalDelivered: false,
    finalMessageId: null,
    synthesizedFinal: false,
    inflight: false,
    createdTs: nowMs / 1000 - 5,
    updatedTs: nowMs / 1000 - 5,
    notify,
  };
}

function event(
  seq: number,
  kind: string,
  data: Record<string, unknown>,
  extra: Partial<Parameters<typeof makeJournalEvent>[1]> = {},
): JobJournalEvent {
  return makeJournalEvent(JOB_ID, { seq, kind, data, ...extra }) as unknown as JobJournalEvent;
}

function createRenderer(
  api: FakeTelegramApi,
  overrides: Partial<JobRendererOptions> & { nowMs?: number; mode?: NotifyMode } = {},
) {
  const nowMs = overrides.nowMs ?? 1_700_000_000_000;
  const mode = overrides.mode ?? "full";
  const state = overrides.state ?? makeState(nowMs, mode);
  let now = nowMs;
  const renderer = new JobRenderer({
    api,
    chatId: CHAT_ID,
    projectRoot: ROOT,
    projectName: "Demo Project",
    jobId: JOB_ID,
    mode,
    state,
    now: () => now,
    retryFallbackDelayMs: 1,
    maxRetries: 2,
    ...overrides,
  });
  return {
    renderer,
    state,
    api,
    nowMs,
    setNow: (value: number) => {
      now = value;
    },
    getNow: () => now,
  };
}

function finalEvent(seq: number, data: Record<string, unknown> = {}): JobJournalEvent {
  return event(seq, "final", {
    status: "changed",
    phase: "pr_opened",
    elapsed_seconds: 42,
    summary: "Opened a draft PR.",
    url: "https://example.test/pull/9",
    ...data,
  });
}

describe("JobRenderer full mode", () => {
  it("streams text blocks with silent sends, throttled edits, and late block end", async () => {
    const api = new FakeTelegramApi(500);
    const { renderer, state, setNow, nowMs } = createRenderer(api, { startedAtMs: 1_700_000_000_000 });
    const t0 = nowMs;

    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      t0,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "Hello" }),
      t0,
    );
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({
      method: "sendMessage",
      text: "Hello",
      options: { disable_notification: true },
    });
    expect(state.messageIds["text:b1"]).toBe(500);
    expect(state.sentHashes["text:b1"]).toBe(hashMessageText("Hello"));

    // Within the progressive throttle window: no edit yet.
    await renderer.applyEvent(
      event(3, "block_delta", { block_kind: "text", block_id: "b1", delta: " world" }),
      t0 + 100,
    );
    expect(api.calls).toHaveLength(1);

    // Tick after the throttle interval flushes the pending edit.
    setNow(t0 + 1000);
    await renderer.tick(t0 + 1000);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]).toMatchObject({
      method: "editMessageText",
      messageId: 500,
      text: "Hello world",
      options: { disable_notification: true },
    });

    // Starting another block pauses b1; late deltas/end for b1 still edit b1.
    await renderer.applyEvent(
      event(4, "block_start", { block_kind: "text", block_id: "b2" }),
      t0 + 1000,
    );
    await renderer.applyEvent(
      event(5, "block_delta", { block_kind: "text", block_id: "b2", delta: "Second" }),
      t0 + 1000,
    );
    expect(state.messageIds["text:b2"]).toBe(501);
    await renderer.applyEvent(
      event(6, "block_delta", { block_kind: "text", block_id: "b1", delta: " late" }),
      t0 + 2000,
    );
    await renderer.applyEvent(
      event(7, "block_end", { block_kind: "text", block_id: "b1", text: "Hello world late!" }),
      t0 + 2000,
    );
    const b1Edits = api
      .edits()
      .filter((call) => call.messageId === 500);
    expect(b1Edits[b1Edits.length - 1]!.text).toBe("Hello world late!");
    expect(api.calls.every((call) => call.options?.disable_notification === true)).toBe(true);

    // An already-ended block ignores later updates.
    const callsBefore = api.calls.length;
    await renderer.applyEvent(
      event(8, "block_delta", { block_kind: "text", block_id: "b1", delta: " ignored" }),
      t0 + 3000,
    );
    expect(api.calls).toHaveLength(callsBefore);
  });

  it("groups consecutive tool calls, updates by call_id, redacts, and starts a new group after text", async () => {
    const api = new FakeTelegramApi(700);
    const { renderer, state, nowMs } = createRenderer(api);
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz012345";

    await renderer.applyEvent(
      event(1, "tool", {
        call_id: "call-1",
        line: `📖 read src/a.ts ${secret}`,
        action: "tool: read a.ts",
        state: "running",
      }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text).not.toContain("ghp_");
    expect(api.calls[0]!.text).toContain("[redacted]");
    expect(state.messageIds.tools).toBe(700);

    await renderer.applyEvent(
      event(2, "tool", {
        call_id: "call-1",
        line: "✏️ edit src/a.ts (+2 -1)",
        action: "tool: edit a.ts",
        state: "completed",
      }),
      nowMs + 100,
    );
    expect(api.calls).toHaveLength(1);
    await renderer.tick(nowMs + 1100);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]).toMatchObject({
      method: "editMessageText",
      messageId: 700,
      text: "✏️ edit src/a.ts (+2 -1)",
    });

    await renderer.applyEvent(
      event(3, "tool", {
        call_id: "call-2",
        line: "🖥 shell: npm test",
        action: "tool: bash npm",
        state: "completed",
      }),
      nowMs + 1100,
    );
    await renderer.applyEvent(
      event(4, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs + 1100,
    );
    // Closing the group flushes both lines together.
    const toolEdits = api.edits().filter((call) => call.messageId === 700);
    expect(toolEdits[toolEdits.length - 1]!.text).toContain("✏️ edit src/a.ts (+2 -1)");
    expect(toolEdits[toolEdits.length - 1]!.text).toContain("🖥 shell: npm test");

    await renderer.applyEvent(
      event(5, "block_delta", { block_kind: "text", block_id: "b1", delta: "After tools" }),
      nowMs + 1100,
    );
    await renderer.applyEvent(
      event(6, "tool", {
        call_id: "call-3",
        line: "📖 read src/b.ts",
        action: "tool: read b.ts",
        state: "completed",
      }),
      nowMs + 1100,
    );
    expect(state.messageIds["text:b1"]).toBe(701);
    expect(state.messageIds.tools).toBe(700);
    expect(state.messageIds["tools:2"]).toBe(702);
  });

  it("renders an expandable reasoning block with a tail window and plain fallback", async () => {
    const api = new FakeTelegramApi(800);
    const { renderer, nowMs } = createRenderer(api);
    const secret = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const longReasoning = `${"older thought ".repeat(500)}latest ${secret}`;

    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "reasoning", block_id: "r1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "reasoning", block_id: "r1", delta: longReasoning }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    const sent = api.calls[0]!;
    expect(sent.text.length).toBeLessThanOrEqual(4096);
    expect(sent.text).toContain("latest");
    expect(sent.text).not.toContain("123456789:");
    expect(sent.options?.entities).toEqual([
      {
        type: "expandable_blockquote",
        offset: "Thinking\n".length,
        length: sent.text.length - "Thinking\n".length,
      },
    ]);

    // Bad request on the entity payload falls back to plain text without entities.
    const fallbackApi = new FakeTelegramApi(900);
    fallbackApi.failNext(telegramBadRequest("Bad Request: can't parse entities"), {
      method: "sendMessage",
    });
    const fallback = createRenderer(fallbackApi);
    await fallback.renderer.applyEvent(
      event(1, "block_start", { block_kind: "reasoning", block_id: "r2" }),
      fallback.nowMs,
    );
    await fallback.renderer.applyEvent(
      event(2, "block_delta", { block_kind: "reasoning", block_id: "r2", delta: "plain fallback" }),
      fallback.nowMs,
    );
    expect(fallbackApi.failedAttempts).toHaveLength(1);
    expect(fallbackApi.calls).toHaveLength(1);
    expect(fallbackApi.calls[0]!.options?.entities).toBeUndefined();
    expect(fallbackApi.calls[0]!.text).toBe("Thinking\nplain fallback");
  });

  it("retries rate-limited sends and swallows Telegram failures without breaking the job", async () => {
    const api = new FakeTelegramApi(1000);
    api.failNext(telegramRateLimit(0.001), { method: "sendMessage" });
    const { renderer, nowMs } = createRenderer(api);
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "retried" }),
      nowMs,
    );
    expect(api.failedAttempts).toHaveLength(1);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text).toBe("retried");

    // A failed edit stays dirty and succeeds on a later tick.
    const failApi = new FakeTelegramApi(1100);
    const failing = createRenderer(failApi);
    await failing.renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      failing.nowMs,
    );
    await failing.renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "first" }),
      failing.nowMs,
    );
    failApi.failNext(new Error("temporary network failure"), {
      method: "editMessageText",
      times: 1,
    });
    await failing.renderer.applyEvent(
      event(3, "block_delta", { block_kind: "text", block_id: "b1", delta: " second" }),
      failing.nowMs + 1000,
    );
    expect(failApi.calls).toHaveLength(1);
    await failing.renderer.tick(failing.nowMs + 2000);
    const successfulEdits = failApi
      .edits()
      .filter((call) => call.messageId === 1100);
    expect(successfulEdits[successfulEdits.length - 1]!.text).toBe("first second");
  });

  it("uses the progressive throttle schedule (1s/2s/5s/10s)", async () => {
    const api = new FakeTelegramApi(1200);
    const start = 1_700_000_000_000;
    const { renderer, nowMs } = createRenderer(api, {
      startedAtMs: start - 16 * 60 * 1000,
    });
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "a" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(3, "block_delta", { block_kind: "text", block_id: "b1", delta: "b" }),
      nowMs + 2000,
    );
    expect(api.calls).toHaveLength(1);
    await renderer.tick(nowMs + 5000);
    expect(api.calls).toHaveLength(1);
    await renderer.tick(nowMs + 10_000);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]!.text).toBe("ab");
  });

  it("sends subagent cards, labeled child blocks/tools, and keeps child errors out of the root final", async () => {
    const api = new FakeTelegramApi(1300);
    const { renderer, state, nowMs } = createRenderer(api);
    await renderer.applyEvent(
      event(1, "subagent_start", {
        subagent_id: "ses_child",
        parent_session_id: "ses_root",
        root_session_id: "ses_root",
        description: "Review diff",
        agent: "reviewer",
        depth: 1,
      }),
      nowMs,
    );
    expect(api.calls[0]!.text).toContain("🧩 Review diff");
    expect(api.calls[0]!.text).toContain("reviewer");
    expect(api.calls[0]!.text).toContain("running");
    expect(state.messageIds["subagent:ses_child:card"]).toBe(1300);

    await renderer.applyEvent(
      event(
        2,
        "block_start",
        { block_kind: "text", block_id: "c1" },
        { session_id: "ses_child", subagent_id: "ses_child" },
      ),
      nowMs,
    );
    await renderer.applyEvent(
      event(
        3,
        "block_delta",
        { block_kind: "text", block_id: "c1", delta: "Found an issue" },
        { session_id: "ses_child", subagent_id: "ses_child" },
      ),
      nowMs,
    );
    const childText = api.sentMessages().find((call) => call.text.includes("Found an issue"));
    expect(childText?.text).toBe("🧩 Review diff · Found an issue");

    await renderer.applyEvent(
      event(
        4,
        "tool",
        { call_id: "child-tool", line: "📖 read src/x.ts", action: "tool: read x.ts", state: "completed" },
        { session_id: "ses_child", subagent_id: "ses_child" },
      ),
      nowMs,
    );
    const childTool = api.sentMessages().find((call) => call.text.includes("read src/x.ts"));
    expect(childTool?.text).toBe("🧩 Review diff · 📖 read src/x.ts");

    await renderer.applyEvent(
      event(5, "subagent_end", {
        subagent_id: "ses_child",
        status: "error",
        error: "token ghp_abcdefghijklmnopqrstuvwxyz012345",
        elapsed_seconds: 4.2,
      }),
      nowMs,
    );
    const cardEdits = api.edits().filter((call) => call.messageId === 1300);
    const cardEdit = cardEdits[cardEdits.length - 1]!;
    expect(cardEdit.text).toContain("❌");
    expect(cardEdit.text).not.toContain("ghp_");

    await renderer.applyEvent(
      finalEvent(6, {
        status: "changed",
        phase: "pr_opened",
        elapsed_seconds: 10,
        summary: "Done despite child error",
      }),
      nowMs,
    );
    const finalCall = api.sentMessages().find((call) => call.text.includes("Done despite child error"));
    expect(finalCall).toBeDefined();
    expect(finalCall!.options?.disable_notification).toBe(false);
    expect(finalCall!.text).toContain("🧩 subagents: 0 completed, 1 failed");
    expect(state.finalDelivered).toBe(true);
    expect(state.finalMessageId).toBeTruthy();
  });
});

describe("JobRenderer compact, slim, off modes", () => {
  it("compact: streams only text, sends silent heartbeats, and omits the answer from the final", async () => {
    const api = new FakeTelegramApi(1400);
    const { renderer, state, nowMs } = createRenderer(api, { mode: "compact" });
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "reasoning", block_id: "r1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "reasoning", block_id: "r1", delta: "hidden thought" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(3, "tool", { call_id: "t", line: "📖 read a.ts", state: "completed" }),
      nowMs,
    );
    expect(api.calls).toHaveLength(0);

    await renderer.applyEvent(
      event(4, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(5, "block_delta", { block_kind: "text", block_id: "b1", delta: "Working..." }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text).toBe("Working...");
    expect(api.calls[0]!.options?.disable_notification).toBe(true);

    await renderer.tick(nowMs + 30_000);
    expect(api.calls).toHaveLength(1);
    await renderer.tick(nowMs + 46_000);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]!.text).toBe("⏳ still working… 51s");
    expect(api.calls[1]!.options?.disable_notification).toBe(true);
    expect(formatHeartbeatMessage(65)).toBe("⏳ still working… 1m 05s");

    await renderer.applyEvent(
      finalEvent(6, { summary: "Finished", answer: "Detailed answer" }),
      nowMs + 50_000,
    );
    const finalCall = api.sentMessages().find((call) => call.text.includes("Finished"));
    expect(finalCall).toBeDefined();
    expect(finalCall!.text).not.toContain("Detailed answer");
    expect(finalCall!.options?.disable_notification).toBe(false);
    expect(state.finalDelivered).toBe(true);
  });

  it("slim: ignores streaming and sends one notifying final with final_answer", async () => {
    const api = new FakeTelegramApi(1500);
    const { renderer, state, nowMs } = createRenderer(api, { mode: "slim" });
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "Root text" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(3, "tool", { call_id: "t", line: "📖 read a.ts", state: "running" }),
      nowMs,
    );
    expect(api.calls).toHaveLength(0);

    await renderer.applyEvent(
      finalEvent(4, {
        status: "changed",
        phase: "pr_opened",
        elapsed_seconds: 12,
        summary: "Implemented feature",
        answer: "The widget now works with tests.",
        log_lines: ["line one", "line two"],
      }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    const finalCall = api.calls[0]!;
    expect(finalCall.method).toBe("sendMessage");
    expect(finalCall.text).toContain("💬 The widget now works with tests.");
    expect(finalCall.text).toContain("📝 Implemented feature");
    expect(finalCall.text).toContain("🔗 https://example.test/pull/9");
    expect(finalCall.text).toContain("Log tail:");
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(state.finalDelivered).toBe(true);

    // Duplicate final events do not send again.
    await renderer.applyEvent(finalEvent(5, { summary: "Ignored" }), nowMs + 1);
    expect(api.calls).toHaveLength(1);
  });

  it("slim falls back to the last streamed root text when final answer is missing", async () => {
    const api = new FakeTelegramApi(1600);
    const { renderer, nowMs } = createRenderer(api, { mode: "slim" });
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "Final legacy text" }),
      nowMs,
    );
    await renderer.applyEvent(
      finalEvent(3, { summary: "Done", answer: undefined }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text).toContain("Final legacy text");
  });

  it("off: sends nothing even for final events", async () => {
    const api = new FakeTelegramApi(1700);
    const { renderer, state, nowMs } = createRenderer(api, { mode: "off" });
    await renderer.applyEvent(
      event(1, "block_start", { block_kind: "text", block_id: "b1" }),
      nowMs,
    );
    await renderer.applyEvent(
      event(2, "block_delta", { block_kind: "text", block_id: "b1", delta: "hidden" }),
      nowMs,
    );
    await renderer.applyEvent(finalEvent(3), nowMs);
    await renderer.tick(nowMs + 100_000);
    expect(api.calls).toHaveLength(0);
    expect(state.ignored).toBe(true);
    expect(state.finalDelivered).toBe(false);
  });
});

describe("JobRenderer final delivery and limits", () => {
  it("formats a bounded final with status, elapsed, job id, project, summary, PR URL, error, and log tail", () => {
    const text = formatFinalMessage({
      jobId: JOB_ID,
      projectName: "Demo Project",
      phase: "failed",
      status: "failed",
      elapsedSeconds: 65,
      summary: "Something broke",
      error: "boom token=secret",
      url: "https://example.test/pull/1",
      logLines: [
        "line 1",
        "Authorization: Bearer abc.def",
        "x".repeat(300),
        "line 1",
        "line 4",
      ],
      secrets: ["secret"],
    });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("❌ Failed");
    expect(text).toContain("⏱ 1m 05s");
    expect(text).toContain(`🆔 ${JOB_ID}`);
    expect(text).toContain("📁 Demo Project");
    expect(text).toContain("📝 Something broke");
    expect(text).toContain("🔗 https://example.test/pull/1");
    expect(text).toContain("⚠️ boom token=[redacted]");
    expect(text).toContain("Log tail:");
    expect(text).not.toContain("abc.def");
  });

  it("never sends final text beyond 4096 characters even with huge answers", async () => {
    const api = new FakeTelegramApi(1800);
    const { renderer, nowMs } = createRenderer(api, { mode: "slim" });
    await renderer.applyEvent(
      finalEvent(1, {
        summary: "s".repeat(5000),
        answer: "a".repeat(9000),
        error: "e".repeat(3000),
        log_lines: ["x".repeat(500)],
      }),
      nowMs,
    );
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text.length).toBeLessThanOrEqual(4096);
    expect(api.calls[0]!.text).toContain("aaaa");
  });

  it("retries a failed final without sending duplicate successful finals", async () => {
    const api = new FakeTelegramApi(1900);
    api.failNext(new Error("network down"), { method: "sendMessage", times: 1 });
    const { renderer, state, nowMs } = createRenderer(api);
    await renderer.applyEvent(finalEvent(1), nowMs);
    expect(state.finalDelivered).toBe(false);
    expect(state.finalPending).toBe(true);
    expect(state.pendingFinalData).toBeDefined();
    expect(api.calls).toHaveLength(0);

    await renderer.tick(nowMs + 1000);
    expect(state.finalDelivered).toBe(true);
    expect(state.finalPending).toBe(false);
    expect(state.pendingFinalData).toBeUndefined();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.options?.disable_notification).toBe(false);

    // Subsequent ticks do not resend.
    await renderer.tick(nowMs + 2000);
    expect(api.calls).toHaveLength(1);
  });

  it("synthesizes a final from a terminal job record and sets synthesizedFinal", async () => {
    const api = new FakeTelegramApi(2000);
    const { renderer, state, nowMs } = createRenderer(api, { mode: "slim" });
    const job = {
      projectRoot: ROOT,
      projectName: "Demo Project",
      jobsDir: `${ROOT}/.autopilot/jobs`,
      jobId: JOB_ID,
      jsonPath: `${ROOT}/.autopilot/jobs/${JOB_ID}.json`,
      eventsPath: `${ROOT}/.autopilot/jobs/${JOB_ID}.events.jsonl`,
      data: {},
      notify: "slim" as const,
      status: "changed",
      phase: "pr_opened",
      repo: ROOT,
      sessionId: undefined,
      finalAnswer: "Synthesized answer",
      journalFinalWritten: false,
      finalSeq: undefined,
      elapsedSeconds: 33,
      url: "https://example.test/pull/42",
      branch: undefined,
      worktree: undefined,
      report: undefined,
      instructions: undefined,
      message: "Synthesized summary",
      mtimeMs: nowMs,
      size: 100,
    };
    await renderer.queueSynthesizedFinal(job, nowMs);
    expect(state.finalDelivered).toBe(true);
    expect(state.synthesizedFinal).toBe(true);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.text).toContain("💬 Synthesized answer");
    expect(api.calls[0]!.text).toContain("📝 Synthesized summary");
  });

  it("exposes reasoning entity helper for tests and plain fallback from the renderer", () => {
    const part = buildReasoningPart("Thinking — child", "some thought");
    expect(part?.entities?.[0]?.type).toBe("expandable_blockquote");
    expect(part?.fallbackText).toBe("Thinking — child\nsome thought");
  });
});
