import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAutopilotConfig } from "../../src/autopilot/config.js";
import { JobMonitorService } from "../../src/autopilot/job-monitor-service.js";
import { AutopilotJobsStateStore, jobStateKey } from "../../src/autopilot/job-store.js";
import { isAutopilotJobSession } from "../../src/autopilot/job-session-registry.js";
import { clearAutopilotJobSessionsForTests } from "../../src/autopilot/job-session-registry.js";
import type { AutopilotConfig, NotifyMode } from "../../src/autopilot/types.js";
import {
  FakeTelegramApi,
  createProject,
  createTempDir,
  jobJson,
  makeJournalEvent,
  telegramRateLimit,
  writeJob,
} from "./helpers.js";

const CHAT_ID = 555000111;

interface Harness {
  root: string;
  statePath: string;
  api: FakeTelegramApi;
  monitor: JobMonitorService;
  nowRef: { value: number };
  stateStore: AutopilotJobsStateStore;
  project: { root: string; jobsDir: string };
  setNow: (value: number) => void;
  tick: () => Promise<void>;
  stop: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  clearAutopilotJobSessionsForTests();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
  clearAutopilotJobSessionsForTests();
});

async function createHarness(
  overrides: {
    config?: Partial<AutopilotConfig>;
    modeConfig?: Record<string, string>;
    api?: FakeTelegramApi;
    statePath?: string;
    nowMs?: number;
    filters?: Parameters<JobMonitorService["setFilters"]>[0];
    synthesisGraceMs?: number;
    chatId?: number;
    stateStore?: AutopilotJobsStateStore;
    isNotificationsSuppressed?: () => boolean;
  } = {},
): Promise<Harness> {
  const temp = await createTempDir();
  const root = path.join(temp, "projects");
  const project = await createProject(root, "demo", { name: "Demo Project" });
  const statePath = overrides.statePath ?? path.join(temp, "autopilot-jobs-state.json");
  const baseConfig = parseAutopilotConfig({
    AUTOPILOT_PROJECT_ROOTS: root,
    ...(overrides.modeConfig ?? {}),
  });
  const config: AutopilotConfig = { ...baseConfig, ...(overrides.config ?? {}) };
  const nowRef = { value: overrides.nowMs ?? Date.now() };
  const api = overrides.api ?? new FakeTelegramApi();
  const stateStore =
    overrides.stateStore ??
    new AutopilotJobsStateStore({
      filePath: statePath,
      pruneDays: 14,
      now: () => nowRef.value,
    });
  const monitor = new JobMonitorService({
    config,
    api,
    chatId: overrides.chatId ?? CHAT_ID,
    stateStore,
    now: () => nowRef.value,
    synthesisGraceMs: overrides.synthesisGraceMs ?? 0,
    retryFallbackDelayMs: 1,
    watchEnabled: false,
    filters: overrides.filters,
    isNotificationsSuppressed: overrides.isNotificationsSuppressed,
  });
  const cleanup = async () => {
    await monitor.stop();
    await fs.rm(temp, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return {
    root,
    statePath,
    api,
    monitor,
    nowRef,
    stateStore,
    project,
    setNow: (value: number) => {
      nowRef.value = value;
    },
    tick: () => monitor.tick(),
    stop: () => monitor.stop(),
  };
}

function baseJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return jobJson({
    status: "running",
    phase: "agent_running",
    created_ts: Math.floor(Date.now() / 1000) - 30,
    started_ts: Math.floor(Date.now() / 1000) - 29,
    ...overrides,
  });
}

describe("JobMonitorService streaming and final delivery", () => {
  it("replays an active job silently, sends an active snapshot, then follows new events to one notifying final", async () => {
    const h = await createHarness();
    const jobId = "active-job";
    const paths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "full", session_id: "ses_root" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, { seq: 1, phase: "queued" }),
        makeJournalEvent(jobId, { seq: 2, kind: "block_start", data: { block_kind: "text", block_id: "b1" } }),
        makeJournalEvent(jobId, {
          seq: 3,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "Inspecting files" },
        }),
      ],
    });

    await h.tick();
    // Startup catch-up folds events silently and sends one snapshot for the active block.
    expect(h.api.calls).toHaveLength(1);
    expect(h.api.calls[0]).toMatchObject({
      method: "sendMessage",
      text: "Inspecting files",
      options: { disable_notification: true },
    });
    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    const entry = h.stateStore.getEntry(key);
    expect(entry?.lastSeq).toBe(3);
    expect(entry?.eventOffset).toBe((await fs.stat(paths.eventsPath)).size);
    expect(entry?.messageIds["text:b1"]).toBe(1000);
    expect(isAutopilotJobSession("ses_root")).toBe(true);

    // New events are followed live; final notifies exactly once.
    await fs.appendFile(
      paths.eventsPath,
      [
        makeJournalEvent(jobId, {
          seq: 4,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: " and fixing" },
        }),
        makeJournalEvent(jobId, {
          seq: 5,
          kind: "block_end",
          data: { block_kind: "text", block_id: "b1", text: "Inspecting files and fixing" },
        }),
        makeJournalEvent(jobId, {
          seq: 6,
          kind: "final",
          data: {
            status: "changed",
            phase: "pr_opened",
            elapsed_seconds: 42,
            summary: "Fixed the widget",
            answer: "Long answer not shown in full mode",
            url: "https://example.test/pull/7",
            log_lines: ["test passed"],
          },
        }),
      ]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
      "utf-8",
    );

    h.setNow(h.nowRef.value + 1000);
    await h.tick();
    const finalCall = h.api.sentMessages().find((call) => call.text.includes("Fixed the widget"));
    expect(finalCall).toBeDefined();
    expect(finalCall!.options?.disable_notification).toBe(false);
    expect(finalCall!.text).toContain("📁 Demo Project");
    expect(finalCall!.text).toContain(`🆔 ${jobId}`);
    expect(finalCall!.text).toContain("🔗 https://example.test/pull/7");
    expect(finalCall!.text).toContain("Log tail:");
    expect(finalCall!.text).not.toContain("Long answer not shown");
    const delivered = h.stateStore.getEntry(key);
    expect(delivered?.finalDelivered).toBe(true);
    expect(delivered?.finalMessageId).toBe(finalCall!.messageId);
    const finalCallsAfter = h.api.sentMessages().filter((call) => call.text.includes("Fixed the widget"));

    h.setNow(h.nowRef.value + 5000);
    await h.tick();
    expect(h.api.sentMessages().filter((call) => call.text.includes("Fixed the widget"))).toHaveLength(
      finalCallsAfter.length,
    );
    expect(finalCallsAfter).toHaveLength(1);
    // State was persisted to disk for restart recovery.
    const persisted = JSON.parse(await fs.readFile(h.statePath, "utf-8")) as {
      jobs: Record<string, { finalDelivered: boolean }>;
    };
    expect(persisted.jobs[key]?.finalDelivered).toBe(true);
  });

  it("registers child session ids from journal subagent events", async () => {
    const h = await createHarness();
    const jobId = "subagent-job";
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ session_id: "ses_root" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, {
          seq: 1,
          kind: "subagent_start",
          data: {
            subagent_id: "ses_child",
            parent_session_id: "ses_root",
            root_session_id: "ses_root",
            description: "Review diff",
          },
        }),
        makeJournalEvent(jobId, {
          seq: 2,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 3, summary: "Done" },
        }),
      ],
    });
    await h.tick();
    expect(isAutopilotJobSession("ses_root")).toBe(true);
    expect(isAutopilotJobSession("ses_child")).toBe(true);
  });

  it("supports multi-project jobs with distinct labels and state keys", async () => {
    const h = await createHarness();
    const config = parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: h.root });
    const alpha = h.project;
    const beta = await createProject(h.root, "beta", { name: "Beta Service" });
    await writeJob({
      jobsDir: alpha.jobsDir,
      jobId: "same-job",
      json: baseJob({ notify: "slim" }),
      repo: alpha.root,
      events: [
        makeJournalEvent("same-job", {
          seq: 1,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 1, summary: "Alpha done" },
        }),
      ],
    });
    await writeJob({
      jobsDir: beta.jobsDir,
      jobId: "same-job",
      json: baseJob({ notify: "slim" }),
      repo: beta.root,
      events: [
        makeJournalEvent("same-job", {
          seq: 1,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 2, summary: "Beta done" },
        }),
      ],
    });
    expect(config.enabled).toBe(true);
    h.setNow(h.nowRef.value);
    await h.tick();
    const texts = h.api.sentMessages().map((call) => call.text);
    expect(texts.some((text) => text.includes("📁 Demo Project") && text.includes("Alpha done"))).toBe(
      true,
    );
    expect(texts.some((text) => text.includes("📁 Beta Service") && text.includes("Beta done"))).toBe(
      true,
    );
    const entries = h.stateStore.entries();
    expect(entries).toHaveLength(2);
    expect(entries.some(([key]) => key.endsWith("|same-job"))).toBe(true);
  });
});

describe("JobMonitorService catch-up, restart, and recovery", () => {
  it("delivers only the final for terminal jobs inside the catch-up window and ignores older ones", async () => {
    const h = await createHarness();
    const now = h.nowRef.value;
    const within = "within-window";
    const old = "outside-window";

    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId: within,
      json: baseJob({
        notify: "compact",
        status: "changed",
        phase: "pr_opened",
        finished_at: new Date(now - 5 * 60 * 1000).toISOString(),
        updated_at: new Date(now - 5 * 60 * 1000).toISOString(),
      }),
      repo: h.project.root,
      events: [
        makeJournalEvent(within, {
          seq: 1,
          kind: "block_start",
          data: { block_kind: "text", block_id: "b1" },
        }),
        makeJournalEvent(within, {
          seq: 2,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "Intermediate text" },
        }),
        makeJournalEvent(within, {
          seq: 3,
          kind: "final",
          data: {
            status: "changed",
            phase: "pr_opened",
            elapsed_seconds: 30,
            summary: "Caught up",
          },
        }),
      ],
    });
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId: old,
      json: baseJob({
        notify: "compact",
        status: "failed",
        phase: "failed",
        finished_at: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
        updated_at: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
      }),
      repo: h.project.root,
      events: [
        makeJournalEvent(old, {
          seq: 1,
          kind: "final",
          data: { status: "failed", phase: "failed", elapsed_seconds: 10, error: "Too old" },
        }),
      ],
    });

    await h.tick();
    const sent = h.api.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Caught up");
    expect(sent[0]!.text).not.toContain("Intermediate text");
    expect(sent[0]!.options?.disable_notification).toBe(false);

    const withinKey = jobStateKey(await fs.realpath(h.project.root), within);
    const oldKey = jobStateKey(await fs.realpath(h.project.root), old);
    expect(h.stateStore.getEntry(withinKey)?.finalDelivered).toBe(true);
    expect(h.stateStore.getEntry(oldKey)?.ignored).toBe(true);
    expect(h.stateStore.getEntry(oldKey)?.finalDelivered).toBe(false);

    await h.tick();
    expect(h.api.sentMessages()).toHaveLength(1);
  });

  it("respects catchup=0 for jobs finished before the monitor started while still delivering live finals", async () => {
    const h = await createHarness({ modeConfig: { AUTOPILOT_JOB_CATCHUP_MINUTES: "0" } });
    const now = h.nowRef.value;
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId: "pre-existing",
      json: baseJob({
        notify: "slim",
        status: "changed",
        phase: "pr_opened",
        finished_at: new Date(now - 60_000).toISOString(),
        updated_at: new Date(now - 60_000).toISOString(),
      }),
      repo: h.project.root,
      events: [
        makeJournalEvent("pre-existing", {
          seq: 1,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 1, summary: "Old job" },
        }),
      ],
    });
    const liveId = "live-job";
    const paths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId: liveId,
      json: baseJob({ notify: "full" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(liveId, { seq: 1, phase: "queued" }),
      ],
    });
    await h.tick();
    expect(h.api.sentMessages()).toHaveLength(0);

    await fs.appendFile(
      paths.eventsPath,
      `${JSON.stringify(
        makeJournalEvent(liveId, {
          seq: 2,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 5, summary: "Live final" },
        }),
      )}\n`,
      "utf-8",
    );
    h.setNow(h.nowRef.value + 2000);
    await h.tick();
    const sent = h.api.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Live final");
  });

  it("resumes from persisted cursor/state after restart without duplicating messages", async () => {
    const temp = await createTempDir();
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: "Demo Project" });
    const statePath = path.join(temp, "state.json");
    const nowRef = { value: Date.now() };
    const api1 = new FakeTelegramApi(3000);
    const config = parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: root });
    const stateStore1 = new AutopilotJobsStateStore({
      filePath: statePath,
      now: () => nowRef.value,
    });
    const monitor1 = new JobMonitorService({
      config,
      api: api1,
      chatId: CHAT_ID,
      stateStore: stateStore1,
      now: () => nowRef.value,
      synthesisGraceMs: 0,
      retryFallbackDelayMs: 1,
      watchEnabled: false,
    });
    cleanups.push(async () => {
      await monitor1.stop();
      await fs.rm(temp, { recursive: true, force: true });
    });

    const jobId = "restart-job";
    const paths = await writeJob({
      jobsDir: project.jobsDir,
      jobId,
      json: baseJob({ notify: "full" }),
      repo: project.root,
      events: [
        makeJournalEvent(jobId, { seq: 1, phase: "queued" }),
        makeJournalEvent(jobId, {
          seq: 2,
          kind: "block_start",
          data: { block_kind: "text", block_id: "b1" },
        }),
        makeJournalEvent(jobId, {
          seq: 3,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "First part" },
        }),
      ],
    });
    await monitor1.tick();
    expect(api1.calls).toHaveLength(1);
    expect(api1.calls[0]!.method).toBe("sendMessage");
    const firstMessageId = api1.calls[0]!.messageId;
    await monitor1.stop();

    // While the bot is down the job streams more text and finishes.
    await fs.appendFile(
      paths.eventsPath,
      [
        makeJournalEvent(jobId, {
          seq: 4,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: " second part" },
        }),
        makeJournalEvent(jobId, {
          seq: 5,
          kind: "block_end",
          data: { block_kind: "text", block_id: "b1", text: "First part second part" },
        }),
        makeJournalEvent(jobId, {
          seq: 6,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 20, summary: "Restart done" },
        }),
      ]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
      "utf-8",
    );

    const api2 = new FakeTelegramApi(4000);
    const stateStore2 = new AutopilotJobsStateStore({
      filePath: statePath,
      now: () => nowRef.value,
    });
    const monitor2 = new JobMonitorService({
      config,
      api: api2,
      chatId: CHAT_ID,
      stateStore: stateStore2,
      now: () => nowRef.value,
      synthesisGraceMs: 0,
      retryFallbackDelayMs: 1,
      watchEnabled: false,
    });
    cleanups.push(async () => {
      await monitor2.stop();
    });
    nowRef.value += 5000;
    await monitor2.tick();

    // Existing block message id was reused; no new intermediate send for the block.
    expect(api2.sentMessages().filter((call) => call.text.includes("First part")).length).toBe(0);
    const edits = api2.edits().filter((call) => call.messageId === firstMessageId);
    expect(edits[edits.length - 1]!.text).toBe("First part second part");
    const finals = api2.sentMessages().filter((call) => call.text.includes("Restart done"));
    expect(finals).toHaveLength(1);
    expect(finals[0]!.options?.disable_notification).toBe(false);

    nowRef.value += 5000;
    await monitor2.tick();
    expect(api2.sentMessages().filter((call) => call.text.includes("Restart done"))).toHaveLength(1);
  });

  it("handles partial/corrupt JSONL and truncated event files safely", async () => {
    const h = await createHarness();
    const jobId = "partial-job";
    const paths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "full" }),
      repo: h.project.root,
      events: [],
      eventsText:
        `${JSON.stringify(makeJournalEvent(jobId, { seq: 1, phase: "queued" }))}\n` +
        `${JSON.stringify(
          makeJournalEvent(jobId, {
            seq: 2,
            kind: "block_start",
            data: { block_kind: "text", block_id: "b1" },
          }),
        ).slice(0, 15)}`,
    });
    await h.tick();
    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(1);

    // Complete the torn line, add a corrupt line, and add a final event.
    const existing = await fs.readFile(paths.eventsPath, "utf-8");
    const tornPrefixLength = existing.lastIndexOf('{"schema":1,"seq":2');
    const secondLine = JSON.stringify(
      makeJournalEvent(jobId, {
        seq: 2,
        kind: "block_start",
        data: { block_kind: "text", block_id: "b1" },
      }),
    );
    await fs.writeFile(
      paths.eventsPath,
      `${existing.slice(0, tornPrefixLength)}${secondLine}\nnot json\n${JSON.stringify(
        makeJournalEvent(jobId, {
          seq: 3,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "Recovered" },
        }),
      )}\n${JSON.stringify(
        makeJournalEvent(jobId, {
          seq: 4,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 2, summary: "After corruption" },
        }),
      )}\n`,
      "utf-8",
    );
    h.setNow(h.nowRef.value + 1000);
    await h.tick();
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(4);
    expect(h.stateStore.getEntry(key)?.finalDelivered).toBe(true);
    expect(h.api.sentMessages().some((call) => call.text.includes("After corruption"))).toBe(true);

    // Truncated/rewritten event journal resets the cursor instead of getting stuck.
    const truncateId = "truncate-job";
    const truncatePaths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId: truncateId,
      json: baseJob({ notify: "full" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(truncateId, { seq: 1, phase: "queued" }),
        makeJournalEvent(truncateId, {
          seq: 2,
          kind: "block_start",
          data: { block_kind: "text", block_id: "b1" },
        }),
        makeJournalEvent(truncateId, {
          seq: 3,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "Before truncate" },
        }),
      ],
    });
    await h.tick();
    const truncateKey = jobStateKey(await fs.realpath(h.project.root), truncateId);
    expect(h.stateStore.getEntry(truncateKey)?.lastSeq).toBe(3);

    await fs.writeFile(
      truncatePaths.eventsPath,
      `${JSON.stringify(
        makeJournalEvent(truncateId, {
          seq: 1,
          kind: "block_start",
          data: { block_kind: "text", block_id: "b2" },
        }),
      )}\n${JSON.stringify(
        makeJournalEvent(truncateId, {
          seq: 2,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b2", delta: "After truncate" },
        }),
      )}\n`,
      "utf-8",
    );
    h.setNow(h.nowRef.value + 1000);
    await h.tick();
    expect(h.stateStore.getEntry(truncateKey)?.lastSeq).toBe(2);
    expect(h.api.sentMessages().some((call) => call.text.includes("After truncate"))).toBe(true);
  });

  it("synthesizes a final from terminal job JSON after the quiet grace period, once", async () => {
    const h = await createHarness({ synthesisGraceMs: 5000 });
    const jobId = "synthesize-job";
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({
        notify: "slim",
        status: "failed",
        phase: "failed",
        message: "job failed with exit code 3",
        final_answer: "Partial answer",
        elapsed_seconds: 9,
      }),
      repo: h.project.root,
      events: [makeJournalEvent(jobId, { seq: 1, phase: "agent_running" })],
    });
    await h.tick();
    // No final event yet and the job file was just written: wait for the quiet grace.
    expect(h.api.sentMessages()).toHaveLength(0);

    h.setNow(h.nowRef.value + 6000);
    await h.tick();
    const sent = h.api.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("❌ Failed");
    expect(sent[0]!.text).toContain("job failed with exit code 3");
    expect(sent[0]!.text).toContain("Partial answer");
    expect(sent[0]!.options?.disable_notification).toBe(false);
    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    expect(h.stateStore.getEntry(key)?.synthesizedFinal).toBe(true);
    expect(h.stateStore.getEntry(key)?.finalDelivered).toBe(true);

    h.setNow(h.nowRef.value + 10_000);
    await h.tick();
    expect(h.api.sentMessages()).toHaveLength(1);
  });

  it("retries a failed final delivery on the next tick", async () => {
    const api = new FakeTelegramApi(5000);
    api.failNext(telegramRateLimit(0.001), { method: "sendMessage", times: 5 });
    const h = await createHarness({ api });
    const jobId = "retry-final-job";
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "slim", status: "changed", phase: "pr_opened" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, {
          seq: 1,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 1, summary: "Eventually" },
        }),
      ],
    });
    await h.tick();
    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    // Rate limit retries are exhausted by the renderer (maxRetries=2 default here? monitor default 3)
    // so either delivered or pending; a failing network error should leave it pending.
    let entry = h.stateStore.getEntry(key);
    if (!entry?.finalDelivered) {
      expect(entry?.finalPending).toBe(true);
      h.setNow(h.nowRef.value + 1000);
      // Consume remaining injected rate-limit failures with retries/tick until delivered.
      for (let attempt = 0; attempt < 6 && !h.stateStore.getEntry(key)?.finalDelivered; attempt += 1) {
        h.setNow(h.nowRef.value + 1000);
        await h.tick();
      }
      entry = h.stateStore.getEntry(key);
    }
    expect(entry?.finalDelivered).toBe(true);
    const finals = h.api.sentMessages().filter((call) => call.text.includes("Eventually"));
    expect(finals).toHaveLength(1);
    expect(finals[0]!.options?.disable_notification).toBe(false);
  });
});

describe("JobMonitorService notify off, filters, and serialization", () => {
  it("consumes events with notify off and sends nothing", async () => {
    const h = await createHarness();
    const jobId = "off-job";
    const paths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "off", session_id: "ses_off" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, { seq: 1, phase: "queued" }),
        makeJournalEvent(jobId, {
          seq: 2,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "Hidden" },
        }),
      ],
    });
    await h.tick();
    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    expect(h.api.calls).toHaveLength(0);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(2);

    await fs.appendFile(
      paths.eventsPath,
      `${JSON.stringify(
        makeJournalEvent(jobId, {
          seq: 3,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 1, summary: "No notify" },
        }),
      )}\n`,
      "utf-8",
    );
    h.setNow(h.nowRef.value + 1000);
    await h.tick();
    expect(h.api.calls).toHaveLength(0);
    expect(h.stateStore.getEntry(key)?.ignored).toBe(true);
    expect(isAutopilotJobSession("ses_off")).toBe(true);
  });

  it("suppresses all Telegram delivery while the global setting is off and resumes when on", async () => {
    let suppressed = true;
    const h = await createHarness({
      isNotificationsSuppressed: () => suppressed,
    });
    const jobId = "global-toggle-job";
    await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "full", session_id: "ses_global", status: "changed" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, {
          seq: 1,
          kind: "final",
          data: {
            status: "changed",
            phase: "pr_opened",
            elapsed_seconds: 2,
            summary: "Global toggle final",
          },
        }),
      ],
    });

    await h.tick();
    expect(h.api.calls).toHaveLength(0);
    expect(h.stateStore.entries()).toHaveLength(0);
    // Session suppression still registers while notifications are paused.
    expect(isAutopilotJobSession("ses_global")).toBe(true);

    suppressed = false;
    h.setNow(h.nowRef.value + 1000);
    await h.tick();
    const finals = h.api.sentMessages().filter((call) => call.text.includes("Global toggle final"));
    expect(finals).toHaveLength(1);
    expect(finals[0]!.options?.disable_notification).toBe(false);
  });

  it("applies project, mode, and chat filters before creating state or sending", async () => {
    const tempRoot = await createTempDir();
    const root = path.join(tempRoot, "projects");
    const alpha = await createProject(root, "alpha", { name: "Alpha" });
    const beta = await createProject(root, "beta", { name: "Beta" });
    const writeJobFor = (
      project: { root: string; jobsDir: string },
      jobId: string,
      notify: NotifyMode,
      summary: string,
    ) =>
      writeJob({
        jobsDir: project.jobsDir,
        jobId,
        json: baseJob({ notify }),
        repo: project.root,
        events: [
          makeJournalEvent(jobId, {
            seq: 1,
            kind: "final",
            data: { status: "changed", phase: "pr_opened", elapsed_seconds: 1, summary },
          }),
        ],
      });
    await writeJobFor(alpha, "alpha-full", "full", "Alpha full");
    await writeJobFor(beta, "beta-slim", "slim", "Beta slim");
    const statePath = path.join(tempRoot, "state.json");
    const config = parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: root });
    const nowRef = { value: Date.now() };

    const projectApi = new FakeTelegramApi();
    const projectMonitor = new JobMonitorService({
      config,
      api: projectApi,
      chatId: CHAT_ID,
      stateStore: new AutopilotJobsStateStore({ filePath: statePath, now: () => nowRef.value }),
      now: () => nowRef.value,
      synthesisGraceMs: 0,
      retryFallbackDelayMs: 1,
      watchEnabled: false,
      filters: { projects: ["Alpha"] },
    });
    cleanups.push(async () => {
      await projectMonitor.stop();
    });
    await projectMonitor.tick();
    expect(projectApi.sentMessages()).toHaveLength(1);
    expect(projectApi.sentMessages()[0]!.text).toContain("Alpha full");
    expect(projectMonitor.getStateStore().entries()).toHaveLength(1);

    const modeApi = new FakeTelegramApi();
    const modeMonitor = new JobMonitorService({
      config,
      api: modeApi,
      chatId: CHAT_ID,
      stateStore: new AutopilotJobsStateStore({
        filePath: path.join(tempRoot, "mode-state.json"),
        now: () => nowRef.value,
      }),
      now: () => nowRef.value,
      synthesisGraceMs: 0,
      retryFallbackDelayMs: 1,
      watchEnabled: false,
      filters: { modes: ["slim"] },
    });
    cleanups.push(async () => {
      await modeMonitor.stop();
    });
    await modeMonitor.tick();
    expect(modeApi.sentMessages()).toHaveLength(1);
    expect(modeApi.sentMessages()[0]!.text).toContain("Beta slim");
    expect(modeMonitor.getStateStore().entries()).toHaveLength(1);

    const chatApi = new FakeTelegramApi();
    const chatMonitor = new JobMonitorService({
      config,
      api: chatApi,
      chatId: CHAT_ID,
      stateStore: new AutopilotJobsStateStore({
        filePath: path.join(tempRoot, "chat-state.json"),
        now: () => nowRef.value,
      }),
      now: () => nowRef.value,
      synthesisGraceMs: 0,
      retryFallbackDelayMs: 1,
      watchEnabled: false,
      filters: { chatId: CHAT_ID + 1 },
    });
    cleanups.push(async () => {
      await chatMonitor.stop();
    });
    await chatMonitor.tick();
    expect(chatApi.sentMessages()).toHaveLength(0);
    expect(chatMonitor.getStateStore().entries()).toHaveLength(0);

    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("serializes concurrent ticks per job without duplicate sends or interleaved edits", async () => {
    const api = new FakeTelegramApi(6000);
    const originalSend = api.sendMessage;
    let releaseSend: (() => void) | undefined;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let gated = false;
    api.sendMessage = async (chatId, text, options) => {
      if (!gated) {
        gated = true;
        await sendGate;
      }
      return originalSend(chatId, text, options);
    };
    const h = await createHarness({ api, chatId: 777 });
    const jobId = "serial-job";
    const paths = await writeJob({
      jobsDir: h.project.jobsDir,
      jobId,
      json: baseJob({ notify: "full" }),
      repo: h.project.root,
      events: [
        makeJournalEvent(jobId, { seq: 1, phase: "queued" }),
        makeJournalEvent(jobId, {
          seq: 2,
          kind: "block_start",
          data: { block_kind: "text", block_id: "b1" },
        }),
        makeJournalEvent(jobId, {
          seq: 3,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "one" },
        }),
      ],
    });
    const firstTick = h.tick();
    // Wait until the first tick is inside the send call.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const secondTick = h.tick();
    releaseSend?.();
    await Promise.all([firstTick, secondTick]);
    expect(api.sentMessages().filter((call) => call.text === "one")).toHaveLength(1);

    const key = jobStateKey(await fs.realpath(h.project.root), jobId);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(3);
    await fs.appendFile(
      paths.eventsPath,
      `${JSON.stringify(
        makeJournalEvent(jobId, {
          seq: 4,
          kind: "final",
          data: { status: "changed", phase: "pr_opened", elapsed_seconds: 4, summary: "Serial final" },
        }),
      )}\n`,
      "utf-8",
    );
    h.setNow(h.nowRef.value + 2000);
    await Promise.all([h.tick(), h.tick()]);
    expect(api.sentMessages().filter((call) => call.text.includes("Serial final"))).toHaveLength(1);
  });
});
