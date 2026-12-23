import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAutopilotConfig } from "../../src/autopilot/config.js";
import { parseJournalText, readJournalEvents } from "../../src/autopilot/job-journal.js";
import { JobMonitorService } from "../../src/autopilot/job-monitor-service.js";
import { JobRenderer } from "../../src/autopilot/job-renderer.js";
import {
  clearAutopilotJobSessionsForTests,
  isAutopilotJobSession,
  registerAutopilotJobSessionsFromEvent,
} from "../../src/autopilot/job-session-registry.js";
import { AutopilotJobsStateStore, JobStore, jobStateKey } from "../../src/autopilot/job-store.js";
import type { JobDeliveryState, JobJournalEvent, NotifyMode } from "../../src/autopilot/types.js";
import { FakeTelegramApi, createProject, createTempDir } from "./helpers.js";

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures", import.meta.url));
const PLACEHOLDER_ROOT = "/autopilot-fixture/project";
const TEST_SECRETS = ["SERVER_PW_VALUE"];
const CHAT_ID = 777000111;
const PROJECT_NAME = "Demo Project";

const ALL_FULL_RUN_KINDS: readonly string[] = [
  "phase",
  "step",
  "block_start",
  "block_delta",
  "block_end",
  "tool",
  "error",
  "subagent_start",
  "subagent_end",
  "final",
];

interface MaterializedFixture {
  fixturePath: string;
  jobId: string;
  jsonPath: string;
  eventsPath: string;
  jobData: Record<string, unknown>;
  eventsText: string;
}

interface MonitorHarness {
  temp: string;
  root: string;
  project: { root: string; jobsDir: string };
  api: FakeTelegramApi;
  stateStore: AutopilotJobsStateStore;
  monitor: JobMonitorService;
  nowRef: { value: number };
  setNow: (value: number) => void;
  tick: () => Promise<void>;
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

function replacePlaceholderText(text: string, projectRoot: string): string {
  const escapedRoot = JSON.stringify(projectRoot).slice(1, -1);
  return text.split(PLACEHOLDER_ROOT).join(escapedRoot);
}

async function materializeFixture(
  fixture: string,
  projectRoot: string,
  jobsDir: string,
): Promise<MaterializedFixture> {
  const fixturePath = path.join(FIXTURES_ROOT, fixture);
  const jobText = replacePlaceholderText(
    await fs.readFile(path.join(fixturePath, "job.json"), "utf-8"),
    projectRoot,
  );
  const eventsText = replacePlaceholderText(
    await fs.readFile(path.join(fixturePath, "events.jsonl"), "utf-8"),
    projectRoot,
  );
  const jobData = JSON.parse(jobText) as Record<string, unknown>;
  const jobId = String(jobData.job_id ?? "");
  const jsonPath = path.join(jobsDir, `${jobId}.json`);
  const eventsPath = path.join(jobsDir, `${jobId}.events.jsonl`);
  await fs.writeFile(jsonPath, jobText, "utf-8");
  await fs.writeFile(eventsPath, eventsText, "utf-8");
  const finished =
    typeof jobData.finished_at === "string" ? Date.parse(jobData.finished_at) : Number.NaN;
  if (Number.isFinite(finished)) {
    const time = new Date(finished);
    await fs.utimes(jsonPath, time, time);
    await fs.utimes(eventsPath, time, time);
  }
  return { fixturePath, jobId, jsonPath, eventsPath, jobData, eventsText };
}

function fixtureNowMs(jobData: Record<string, unknown>): number {
  const finished =
    typeof jobData.finished_at === "string" ? Date.parse(jobData.finished_at) : Number.NaN;
  return Number.isFinite(finished) ? finished + 10_000 : Date.now();
}

function makeDeliveryState(nowMs: number, notify: NotifyMode): JobDeliveryState {
  return {
    lastSeq: 0,
    eventOffset: 0,
    messageIds: {},
    sentHashes: {},
    finalDelivered: false,
    finalMessageId: null,
    synthesizedFinal: false,
    inflight: false,
    createdTs: nowMs / 1000 - 30,
    updatedTs: nowMs / 1000 - 30,
    notify,
  };
}

async function createMonitorHarness(): Promise<MonitorHarness> {
  const temp = await createTempDir("autopilot-fixture-monitor-");
  const root = path.join(temp, "projects");
  const project = await createProject(root, "demo", { name: PROJECT_NAME });
  const config = parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: root });
  const nowRef = { value: Date.now() };
  const api = new FakeTelegramApi();
  const stateStore = new AutopilotJobsStateStore({
    filePath: path.join(temp, "autopilot-jobs-state.json"),
    pruneDays: 14,
    now: () => nowRef.value,
  });
  const monitor = new JobMonitorService({
    config,
    api,
    chatId: CHAT_ID,
    stateStore,
    now: () => nowRef.value,
    synthesisGraceMs: 0,
    retryFallbackDelayMs: 1,
    maxRetries: 1,
    watchEnabled: false,
    secrets: TEST_SECRETS,
  });
  cleanups.push(async () => {
    await monitor.stop();
    await fs.rm(temp, { recursive: true, force: true });
  });
  return {
    temp,
    root,
    project,
    api,
    stateStore,
    monitor,
    nowRef,
    setNow: (value: number) => {
      nowRef.value = value;
    },
    tick: () => monitor.tick(),
  };
}

async function readFixtureEvents(eventsPath: string, jobId: string): Promise<JobJournalEvent[]> {
  const result = await readJournalEvents(eventsPath, { jobId });
  expect(result.fileMissing).toBe(false);
  expect(result.corruptLines).toBe(0);
  expect(result.duplicateEvents).toBe(0);
  expect(result.partialTailBytes).toBe(0);
  expect(result.nextOffset).toBe((await fs.stat(eventsPath)).size);
  return result.events;
}

function latestCallFor(api: FakeTelegramApi, messageId: number) {
  const calls = api.calls.filter((call) => call.messageId === messageId);
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]!;
}

describe("M2 emitter fixtures replay through JobStore and JobJournal", () => {
  it("discovers and validates the complete M2 server-transport job", async () => {
    const temp = await createTempDir("autopilot-fixture-store-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });
    const fixture = await materializeFixture("m2-full-run", project.root, project.jobsDir);
    const store = new JobStore({ roots: [root] });
    const { projects, jobs } = await store.scanJobs();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.name).toBe(PROJECT_NAME);
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.jobId).toBe("20261223-120000-contract-full");
    expect(job.status).toBe("changed");
    expect(job.phase).toBe("pr_opened");
    expect(job.notify).toBe("full");
    expect(job.sessionId).toBe("ses_root_full");
    expect(job.journalFinalWritten).toBe(true);
    expect(job.finalSeq).toBe(41);
    expect(job.finalAnswer).toBe("Implemented widget helper and tests for [redacted].");
    expect(job.message).toBe("Added widget helper and tests for [redacted].");
    expect(job.elapsedSeconds).toBeGreaterThan(0);
    expect(job.url).toBe("https://example.test/pull/77");
    expect(job.branch).toBe("local/task-implement-widget-helper-with-tests-for-s-20261223");
    expect(job.worktree).toContain(".autopilot/worktrees/");
    expect(job.report).toContain(".autopilot/jobs/20261223-120000-contract-full.md");
    expect(job.data.schema).toBe(1);
    expect(job.data.kind).toBe("worktree");
    expect(job.data.events_file).toContain("20261223-120000-contract-full.events.jsonl");
    expect(await fs.realpath(job.jsonPath)).toBe(await fs.realpath(fixture.jsonPath));
    expect(await fs.realpath(job.eventsPath)).toBe(await fs.realpath(fixture.eventsPath));
  });

  it("tails the real full-run journal in bounded chunks without loss or duplicates", async () => {
    const temp = await createTempDir("autopilot-fixture-tail-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });
    const fixture = await materializeFixture("m2-full-run", project.root, project.jobsDir);
    const store = new JobStore({ roots: [root] });
    const jobs = await store.listJobs();
    const job = jobs[0]!;
    const fileSize = (await fs.stat(fixture.eventsPath)).size;

    const events: JobJournalEvent[] = [];
    let cursor = { eventOffset: 0, lastSeq: 0 };
    let iterations = 0;
    let lastOffset = -1;
    while (cursor.eventOffset < fileSize) {
      const result = await store.readEvents(job, cursor, {
        maxLineBytes: 8192,
        maxReadBytes: 8192,
      });
      expect(result.fileMissing).toBe(false);
      expect(result.corruptLines).toBe(0);
      expect(result.duplicateEvents).toBe(0);
      expect(result.resetDetected).toBe(false);
      expect(result.nextOffset).toBeGreaterThan(cursor.eventOffset);
      expect(result.nextOffset).toBeGreaterThan(lastOffset);
      lastOffset = result.nextOffset;
      events.push(...result.events);
      const last = result.events[result.events.length - 1];
      cursor = {
        eventOffset: result.nextOffset,
        lastSeq: last ? last.seq : cursor.lastSeq,
      };
      iterations += 1;
      expect(iterations).toBeLessThan(20);
    }
    expect(iterations).toBeGreaterThan(1);
    expect(cursor.eventOffset).toBe(fileSize);
    expect(events.map((event) => event.seq)).toEqual(
      Array.from({ length: 41 }, (_, index) => index + 1),
    );
    expect(events.map((event) => event.id)).toEqual(
      events.map((event) => `${fixture.jobId}:${event.seq}`),
    );
    expect(new Set(events.map((event) => event.kind))).toEqual(new Set(ALL_FULL_RUN_KINDS));
    for (const event of events) {
      expect(event.schema).toBe(1);
      expect(event.job_id).toBe(fixture.jobId);
      expect(event.time).toMatch(/^2026-12-23T/);
      expect(event.ts).toBeGreaterThan(0);
      expect(event.data).toBeTypeOf("object");
    }

    // Re-reading the journal from the start skips every already-delivered seq.
    const duplicate = await store.readEvents(
      job,
      { eventOffset: 0, lastSeq: 41 },
      { maxLineBytes: 8192, maxReadBytes: 1024 * 1024 },
    );
    expect(duplicate.events).toHaveLength(0);
    expect(duplicate.duplicateEvents).toBe(41);
    const atEnd = await store.readEvents(job, { eventOffset: fileSize, lastSeq: 41 });
    expect(atEnd.events).toHaveLength(0);
    expect(atEnd.nextOffset).toBe(fileSize);

    // Parsing the same bytes in memory yields the identical stream.
    const textResult = parseJournalText(fixture.eventsText, { jobId: fixture.jobId });
    expect(textResult.corruptLines).toBe(0);
    expect(textResult.duplicateEvents).toBe(0);
    expect(textResult.events.map((event) => event.seq)).toEqual(events.map((event) => event.seq));
    expect(textResult.events.map((event) => event.kind)).toEqual(events.map((event) => event.kind));
  });

  it("understands every emitted event payload and preserves emitted fields", async () => {
    const temp = await createTempDir("autopilot-fixture-fields-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });
    const fixture = await materializeFixture("m2-full-run", project.root, project.jobsDir);
    const events = await readFixtureEvents(fixture.eventsPath, fixture.jobId);
    const bySeq = new Map(events.map((event) => [event.seq, event]));

    const phases = events.filter((event) => event.kind === "phase");
    expect(phases.map((event) => event.phase)).toEqual([
      "queued",
      "worktree_created",
      "agent_running",
      "agent_finished",
      "pr_opened",
    ]);
    for (const phase of phases) {
      expect(phase.data.phase).toBe(phase.phase);
      expect(typeof phase.elapsed_seconds).toBe("number");
    }
    expect(bySeq.get(2)?.detail).toContain("branch local/");
    expect(bySeq.get(3)?.status).toBe("running");
    expect(bySeq.get(40)?.url).toBe("https://example.test/pull/77");

    const reasoningDelta = bySeq.get(6);
    const reasoningText = String(reasoningDelta?.data.delta ?? "");
    expect(reasoningDelta?.kind).toBe("block_delta");
    expect(reasoningDelta?.data.block_kind).toBe("reasoning");
    expect(reasoningDelta?.data.block_id).toBe("msg_1:reasoning:0");
    expect(reasoningDelta?.session_id).toBe("ses_root_full");
    expect(reasoningText.length).toBeGreaterThan(3800);
    expect(reasoningText.length).toBeLessThanOrEqual(4096);
    expect(reasoningText).toContain("REASONING_START_MARKER");
    expect(reasoningText).toContain("REASONING_TAIL_MARKER");
    expect(bySeq.get(7)?.data.text).toBe(reasoningText);

    const longTextDeltas = events.filter(
      (event) => event.kind === "block_delta" && event.data.block_id === "msg_1:text:0",
    );
    expect(longTextDeltas.map((event) => event.seq)).toEqual([9, 10]);
    const longTextPrefix = "Inspecting widget files and preparing a helper. ";
    const longTextLengths = longTextDeltas.map((event) => String(event.data.delta).length);
    expect(longTextLengths[0]).toBe(4096);
    expect(longTextLengths[1]).toBeGreaterThan(0);
    expect(longTextLengths.every((length) => length <= 4096)).toBe(true);
    const joinedText = longTextDeltas.map((event) => String(event.data.delta)).join("");
    expect(joinedText.startsWith(longTextPrefix)).toBe(true);
    expect(joinedText.endsWith("x".repeat(4300))).toBe(true);
    expect(joinedText.length).toBe(longTextPrefix.length + 4300);
    const longTextEnd = bySeq.get(11);
    expect(longTextEnd?.kind).toBe("block_end");
    expect(String(longTextEnd?.data.text).length).toBe(4096);
    expect(String(longTextEnd?.data.text).endsWith("…")).toBe(true);

    const tools = events.filter((event) => event.kind === "tool");
    const rootTools = tools.filter((event) => event.subagent_id === undefined);
    expect(rootTools.map((event) => [event.data.call_id, event.data.state])).toEqual([
      ["call_read", "running"],
      ["call_read", "completed"],
      ["call_shell", "running"],
      ["call_shell", "completed"],
      ["call_edit", "running"],
      ["call_edit", "error"],
    ]);
    expect(rootTools[0]?.data.line).toBe("📖 read path/widget.py");
    expect(rootTools[0]?.data.action).toBe("tool: read widget.py");
    expect(rootTools[2]?.data.line).toBe("🖥 shell: pytest -k token=[redacted]");
    expect(rootTools[4]?.data.line).toBe("✏️ edit src/widget.py (+2 -1)");

    const steps = events.filter((event) => event.kind === "step");
    expect(steps.map((event) => event.data.step)).toEqual([1, 2, 3, 4]);
    expect(steps[2]?.subagent_id).toBe("ses_child_done");
    expect(steps[3]?.subagent_id).toBe("ses_child_fail");

    const errorEvent = bySeq.get(19);
    expect(errorEvent?.kind).toBe("error");
    expect(errorEvent?.data.message).toBe("transient root warning [redacted]");

    const subagentStarts = events.filter((event) => event.kind === "subagent_start");
    expect(subagentStarts).toHaveLength(2);
    expect(subagentStarts[0]?.subagent_id).toBe("ses_child_done");
    expect(subagentStarts[0]?.data.description).toBe("Review the diff");
    expect(subagentStarts[0]?.data.agent).toBe("autopilot-reviewer");
    expect(subagentStarts[0]?.data.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(subagentStarts[0]?.data.parent_session_id).toBe("ses_root_full");
    expect(subagentStarts[0]?.data.root_session_id).toBe("ses_root_full");
    expect(subagentStarts[0]?.data.depth).toBe(1);
    expect(subagentStarts[1]?.subagent_id).toBe("ses_child_fail");
    expect(subagentStarts[1]?.data.description).toBe("Run focused tests");
    expect(subagentStarts[1]?.data.agent).toBe("autopilot-tester");

    const subagentEnds = events.filter((event) => event.kind === "subagent_end");
    expect(subagentEnds.map((event) => [event.subagent_id, event.data.status])).toEqual([
      ["ses_child_done", "completed"],
      ["ses_child_fail", "error"],
    ]);
    expect(subagentEnds[0]?.data.elapsed_seconds).toBe(0);
    expect(subagentEnds[1]?.data.error).toBe("child tests failed [redacted]");

    const final = bySeq.get(41);
    expect(final?.kind).toBe("final");
    expect(final?.session_id).toBe("ses_root_full");
    expect(final?.data.status).toBe("changed");
    expect(final?.data.phase).toBe("pr_opened");
    expect(final?.data.elapsed_seconds).toBe(fixture.jobData.elapsed_seconds);
    expect(final?.data.summary).toBe("Added widget helper and tests for [redacted].");
    expect(final?.data.answer).toBe("Implemented widget helper and tests for [redacted].");
    expect(final?.data.url).toBe("https://example.test/pull/77");
    expect(final?.data.branch).toBe("local/task-implement-widget-helper-with-tests-for-s-20261223");
    expect(String(final?.data.worktree)).toContain(".autopilot/worktrees/");
    expect(String(final?.data.report)).toContain("20261223-120000-contract-full.md");
    expect(final?.data.session_id).toBe("ses_root_full");

    const serialized = JSON.stringify(events);
    for (const leaked of [
      "SERVER_PW_VALUE",
      "ghp_",
      "123456789:",
      "SECRET_FILE_CONTENT_OUTPUT",
      "SECRET_TOOL_OUTPUT",
      "SECRET_DIFF_LINE",
      "/very/secret/path",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("parses writer-assisted edge fixtures and tolerates torn tails", async () => {
    const temp = await createTempDir("autopilot-fixture-edge-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });

    const legacy = await materializeFixture(
      "m2-edge-cases/legacy-writer",
      project.root,
      project.jobsDir,
    );
    const legacyEvents = await readFixtureEvents(legacy.eventsPath, legacy.jobId);
    expect(legacyEvents.map((event) => event.seq)).toEqual(
      Array.from({ length: 14 }, (_, index) => index + 1),
    );
    const legacyPhases = legacyEvents.filter((event) => event.kind === "phase");
    expect(legacyPhases.map((event) => event.phase)).toEqual([
      "queued",
      "worktree_created",
      "agent_running",
      "pr_opened",
    ]);
    expect(legacyPhases[0]?.data.phase).toBe("queued");
    expect(legacyPhases[3]?.url).toBe("https://example.test/pull/78");
    const legacyDeltas = legacyEvents.filter(
      (event) => event.kind === "block_delta" && event.data.block_id === "text-legacy-1",
    );
    expect(legacyDeltas.map((event) => String(event.data.delta).length)).toEqual([4096, 915]);
    expect(legacyDeltas.map((event) => String(event.data.delta)).join("")).toBe(
      `${"a".repeat(5000)} [redacted]`,
    );
    const legacyFinal = legacyEvents[legacyEvents.length - 1]!;
    expect(legacyFinal.kind).toBe("final");
    expect(legacyFinal.seq).toBe(14);
    expect(legacyFinal.data.issue_number).toBe(42);
    expect(legacyFinal.data.answer).toBe("Legacy answer [redacted]");
    expect(legacyFinal.data.summary).toBe("Legacy writer finished [redacted]");
    expect(legacyFinal.data.branch).toBe("local/20261223-121500-contract-legacy");
    expect(JSON.stringify(legacyEvents)).not.toContain("SERVER_PW_VALUE");
    const legacyEnd = legacyEvents.find((event) => event.kind === "subagent_end");
    expect(legacyEnd?.subagent_id).toBe("ses_legacy_child");
    expect(legacyEnd?.data.status).toBe("interrupted");
    expect(legacyEnd?.data.elapsed_seconds).toBe(4.2);

    const slim = await materializeFixture("m2-edge-cases/slim-cli", project.root, project.jobsDir);
    const slimEvents = await readFixtureEvents(slim.eventsPath, slim.jobId);
    const slimFinal = slimEvents[slimEvents.length - 1]!;
    expect(slimFinal.kind).toBe("final");
    expect(slimFinal.data.answer).toBe("Inspecting widget files for SERVER_PW_VALUE");
    expect(slimFinal.data.summary).toBe("Added widget and tests.");
    expect(slimFinal.data.url).toBe("https://example.test/pull/77");

    const failed = await materializeFixture(
      "m2-edge-cases/failed-cli",
      project.root,
      project.jobsDir,
    );
    const failedEvents = await readFixtureEvents(failed.eventsPath, failed.jobId);
    const failedFinal = failedEvents[failedEvents.length - 1]!;
    expect(failedFinal.kind).toBe("final");
    expect(failedFinal.data.status).toBe("failed");
    expect(failedFinal.data.phase).toBe("failed");
    expect(String(failedFinal.data.error)).toContain("exit code 3");
    expect(String(failedFinal.data.error)).toContain("boom [redacted]");
    const logLines = failedFinal.data.log_lines as string[];
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.length).toBeLessThanOrEqual(3);
    expect(logLines.every((line) => typeof line === "string" && line.length > 0)).toBe(true);
    expect(logLines.join("\n")).toContain("simulated agent failure");
    expect(failedEvents.some((event) => event.kind === "error")).toBe(true);
    const failedTool = failedEvents.find((event) => event.kind === "tool");
    expect(failedTool?.data.call_id).toBeNull();
    expect(failedTool?.data.line).toBe("📖 read path/widget.py");

    const snapshot = await materializeFixture(
      "m2-edge-cases/snapshot-writer",
      project.root,
      project.jobsDir,
    );
    const snapshotEvents = await readFixtureEvents(snapshot.eventsPath, snapshot.jobId);
    const snapshots = snapshotEvents.filter((event) => event.kind === "block_snapshot");
    expect(snapshots).toHaveLength(3);
    expect(snapshots.map((event) => [event.data.block_kind, event.data.text])).toEqual([
      ["text", "Partial snapshot"],
      ["text", "Replaced snapshot"],
      ["reasoning", "Reasoning snapshot [redacted]"],
    ]);
    expect(snapshots[0]?.session_id).toBe("ses_snapshot");
    const snapshotFinal = snapshotEvents[snapshotEvents.length - 1]!;
    expect(snapshotFinal.kind).toBe("final");
    expect(snapshotFinal.data.answer).toBe("Snapshot answer [redacted]");
    expect(snapshotFinal.data.summary).toBe("Snapshot finished [redacted]");
    expect(JSON.stringify(snapshotEvents)).not.toContain("SERVER_PW_VALUE");

    // Torn tail: the partial final line is left unconsumed and can be resumed.
    const torn = await materializeFixture("m2-edge-cases/torn-tail", project.root, project.jobsDir);
    const tornSize = (await fs.stat(torn.eventsPath)).size;
    const firstRead = await readJournalEvents(torn.eventsPath, { jobId: torn.jobId });
    expect(firstRead.corruptLines).toBe(0);
    expect(firstRead.partialTailBytes).toBeGreaterThan(0);
    expect(firstRead.events.map((event) => event.seq)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
    expect(firstRead.nextOffset).toBeLessThan(tornSize);
    const fullText = replacePlaceholderText(
      await fs.readFile(path.join(FIXTURES_ROOT, "m2-full-run", "events.jsonl"), "utf-8"),
      project.root,
    );
    expect(fullText.startsWith(torn.eventsText)).toBe(true);
    const remainder = fullText.slice(torn.eventsText.length);
    expect(remainder.length).toBeGreaterThan(0);
    await fs.appendFile(torn.eventsPath, remainder, "utf-8");
    const resumed = await readJournalEvents(torn.eventsPath, {
      jobId: torn.jobId,
      fromOffset: firstRead.nextOffset,
      lastSeq: 40,
    });
    expect(resumed.events.map((event) => event.seq)).toEqual([41]);
    expect(resumed.events[0]?.kind).toBe("final");
    expect(resumed.nextOffset).toBe((await fs.stat(torn.eventsPath)).size);
    expect(resumed.partialTailBytes).toBe(0);
  });
});

describe("M2 emitter fixtures replay through JobRenderer modes", () => {
  async function setupFixture(fixture: string) {
    const temp = await createTempDir("autopilot-fixture-render-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });
    const materialized = await materializeFixture(fixture, project.root, project.jobsDir);
    const events = await readFixtureEvents(materialized.eventsPath, materialized.jobId);
    return { temp, root, project, materialized, events };
  }

  async function createRenderer(
    fixture: Awaited<ReturnType<typeof setupFixture>>,
    mode: NotifyMode,
  ) {
    const nowRef = { value: fixtureNowMs(fixture.materialized.jobData) };
    const api = new FakeTelegramApi();
    const state = makeDeliveryState(nowRef.value, mode);
    let now = nowRef.value;
    const renderer = new JobRenderer({
      api,
      chatId: CHAT_ID,
      projectRoot: fixture.project.root,
      projectName: PROJECT_NAME,
      jobId: fixture.materialized.jobId,
      mode,
      state,
      finalAnswer:
        typeof fixture.materialized.jobData.final_answer === "string"
          ? fixture.materialized.jobData.final_answer
          : undefined,
      secrets: TEST_SECRETS,
      now: () => now,
      startedAtMs: nowRef.value - 10_000,
      retryFallbackDelayMs: 1,
      maxRetries: 1,
    });
    const applyAll = async () => {
      for (const journalEvent of fixture.events) {
        now += 1000;
        await renderer.applyEvent(journalEvent, now);
      }
    };
    return { api, state, renderer, nowRef, applyAll };
  }

  it("full: streams text, expandable reasoning tail, grouped tools, subagent cards, and one final", async () => {
    const fixture = await setupFixture("m2-full-run");
    const { api, state, applyAll } = await createRenderer(fixture, "full");
    await applyAll();

    expect(state.finalDelivered).toBe(true);
    expect(state.synthesizedFinal).toBe(false);
    const finalCalls = api
      .sentMessages()
      .filter((call) => call.options?.disable_notification === false);
    expect(finalCalls).toHaveLength(1);
    const finalCall = finalCalls[0]!;
    expect(finalCall.text).toContain("✅ Draft PR opened");
    expect(finalCall.text).toContain("⏱ 3s");
    expect(finalCall.text).toContain(`🆔 ${fixture.materialized.jobId}`);
    expect(finalCall.text).toContain(`📁 ${PROJECT_NAME}`);
    expect(finalCall.text).toContain("📝 Added widget helper and tests for [redacted].");
    expect(finalCall.text).toContain("🔗 https://example.test/pull/77");
    expect(finalCall.text).toContain("🧩 subagents: 1 completed, 1 failed");
    expect(finalCall.text).not.toContain("Implemented widget helper and tests");
    expect(finalCall.text.length).toBeLessThanOrEqual(4096);

    // Every intermediate call is silent and secret-free.
    for (const call of api.calls) {
      if (call === finalCall) continue;
      expect(call.options?.disable_notification).toBe(true);
    }
    const serializedCalls = JSON.stringify(api.calls);
    for (const leaked of [
      "SERVER_PW_VALUE",
      "ghp_",
      "123456789:",
      "SECRET_FILE_CONTENT_OUTPUT",
      "SECRET_TOOL_OUTPUT",
      "SECRET_DIFF_LINE",
      "/very/secret/path",
    ]) {
      expect(serializedCalls).not.toContain(leaked);
    }

    // Root reasoning uses an expandable blockquote tail window under 4096 chars.
    const rootReasoning = api.sentMessages().find((call) => call.text.startsWith("Thinking\n"));
    expect(rootReasoning).toBeDefined();
    expect(rootReasoning!.text.length).toBeLessThanOrEqual(4096);
    expect(rootReasoning!.text).toContain("REASONING_TAIL_MARKER");
    expect(rootReasoning!.text).not.toContain("REASONING_START_MARKER");
    expect(rootReasoning!.text).toContain("…");
    expect(rootReasoning!.options?.entities).toEqual([
      {
        type: "expandable_blockquote",
        offset: "Thinking\n".length,
        length: rootReasoning!.text.length - "Thinking\n".length,
      },
    ]);

    // Root text blocks are bounded and keep the long streamed content.
    const rootTextCalls = api.calls.filter((call) =>
      call.text.startsWith("Inspecting widget files and preparing a helper."),
    );
    expect(rootTextCalls.length).toBeGreaterThan(0);
    for (const call of rootTextCalls) {
      expect(call.text.length).toBeLessThanOrEqual(4096);
      expect(call.text.endsWith("…")).toBe(true);
    }

    // Root tool group collapses running/completed/error updates by call_id.
    const toolsMessageId = state.messageIds.tools;
    expect(toolsMessageId).toBeDefined();
    const toolsCall = latestCallFor(api, toolsMessageId!);
    expect(toolsCall.text.split("\n")).toEqual([
      "📖 read path/widget.py",
      "🖥 shell: pytest -k token=[redacted]",
      "✏️ edit src/widget.py (+2 -1)",
    ]);

    // Child sessions have separate labeled blocks/tools/reasoning and cards.
    const doneCardId = state.messageIds["subagent:ses_child_done:card"];
    expect(doneCardId).toBeDefined();
    expect(latestCallFor(api, doneCardId!).text).toContain("✅ completed · 0s");
    const failCardId = state.messageIds["subagent:ses_child_fail:card"];
    expect(failCardId).toBeDefined();
    const failCard = latestCallFor(api, failCardId!);
    expect(failCard.text).toContain("Run focused tests");
    expect(failCard.text).toContain("❌ child tests failed [redacted]");
    expect(failCard.text).not.toContain("SERVER_PW_VALUE");

    const childReasoning = api
      .sentMessages()
      .find((call) => call.text.startsWith("Thinking — Review the diff\n"));
    expect(childReasoning).toBeDefined();
    expect(childReasoning!.text).toContain("Child reviewing the diff with [redacted]");
    expect(childReasoning!.options?.entities?.[0]?.type).toBe("expandable_blockquote");
    const childText = api
      .sentMessages()
      .find((call) => call.text === "🧩 Review the diff · Reviewed the diff; looks good.");
    expect(childText).toBeDefined();

    const doneToolsId = state.messageIds["subagent:ses_child_done:tools"];
    expect(doneToolsId).toBeDefined();
    expect(latestCallFor(api, doneToolsId!).text.split("\n")).toEqual([
      "🧩 Review the diff · 📖 read b/child.py",
    ]);
    const failToolsId = state.messageIds["subagent:ses_child_fail:tools"];
    expect(failToolsId).toBeDefined();
    expect(latestCallFor(api, failToolsId!).text.split("\n")).toEqual([
      "🧩 Run focused tests · 🖥 shell: pytest -q",
    ]);
    expect(state.messageIds.final).toBe(finalCall.messageId);

    // Replaying the final event does not send a duplicate.
    const callCount = api.calls.length;
    await applyAll();
    expect(api.calls.length).toBe(callCount);
    expect(
      api.sentMessages().filter((call) => call.options?.disable_notification === false),
    ).toHaveLength(1);
  });

  it("compact: streams only text and sends a notifying final with error and log tail", async () => {
    const fixture = await setupFixture("m2-edge-cases/failed-cli");
    const { api, state, applyAll } = await createRenderer(fixture, "compact");
    await applyAll();

    expect(state.finalDelivered).toBe(true);
    const sends = api.sentMessages();
    expect(sends).toHaveLength(2);
    expect(sends[0]!.text).toBe("Inspecting widget files");
    expect(sends[0]!.options?.disable_notification).toBe(true);
    const finalCall = sends[1]!;
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(finalCall.text).toContain("❌ Failed");
    expect(finalCall.text).toContain("⚠️ agent failed with exit code 3");
    expect(finalCall.text).toContain("Log tail:");
    expect(finalCall.text).toContain("simulated agent failure [redacted]");
    expect(finalCall.text).not.toContain("SERVER_PW_VALUE");
    expect(finalCall.text).not.toContain("Inspecting widget files");
    expect(finalCall.text.length).toBeLessThanOrEqual(4096);
    expect(api.edits()).toHaveLength(0);
  });

  it("slim: ignores streaming and includes the redacted final answer in the only message", async () => {
    const fixture = await setupFixture("m2-edge-cases/slim-cli");
    const { api, state, applyAll } = await createRenderer(fixture, "slim");
    await applyAll();

    expect(state.finalDelivered).toBe(true);
    expect(api.calls).toHaveLength(1);
    const call = api.calls[0]!;
    expect(call.method).toBe("sendMessage");
    expect(call.options?.disable_notification).toBe(false);
    expect(call.text).toContain("✅ Draft PR opened");
    expect(call.text).toContain(`🆔 ${fixture.materialized.jobId}`);
    expect(call.text).toContain("💬 Inspecting widget files for [redacted]");
    expect(call.text).toContain("📝 Added widget and tests.");
    expect(call.text).toContain("🔗 https://example.test/pull/77");
    expect(call.text).not.toContain("SERVER_PW_VALUE");
    expect(call.text.length).toBeLessThanOrEqual(4096);
  });

  it("full and slim: apply real block_snapshot replacements without leaking secrets", async () => {
    const fixture = await setupFixture("m2-edge-cases/snapshot-writer");
    const full = await createRenderer(fixture, "full");
    await full.applyAll();

    expect(full.state.finalDelivered).toBe(true);
    const textId = full.state.messageIds["text:snap-text-1"];
    expect(textId).toBeDefined();
    expect(latestCallFor(full.api, textId!).text).toBe("Final snapshot text [redacted]");
    const reasoningId = full.state.messageIds["reasoning:snap-reasoning-1"];
    expect(reasoningId).toBeDefined();
    const reasoningCall = latestCallFor(full.api, reasoningId!);
    expect(reasoningCall.text).toBe("Thinking\nReasoning final [redacted]");
    expect(reasoningCall.options?.entities?.[0]?.type).toBe("expandable_blockquote");
    const toolId = full.state.messageIds.tools;
    expect(toolId).toBeDefined();
    expect(latestCallFor(full.api, toolId!).text).toBe("📖 read src/snap.py");
    const finalCall = full.api
      .sentMessages()
      .find((call) => call.options?.disable_notification === false);
    expect(finalCall).toBeDefined();
    expect(finalCall!.text).toContain("📝 Snapshot finished [redacted]");
    expect(finalCall!.text).toContain("🔗 https://example.test/pull/79");
    expect(JSON.stringify(full.api.calls)).not.toContain("SERVER_PW_VALUE");

    const slim = await createRenderer(fixture, "slim");
    await slim.applyAll();
    expect(slim.api.calls).toHaveLength(1);
    const slimCall = slim.api.calls[0]!;
    expect(slimCall.options?.disable_notification).toBe(false);
    expect(slimCall.text).toContain("💬 Snapshot answer [redacted]");
    expect(slimCall.text).not.toContain("SERVER_PW_VALUE");
  });

  it("off: consumes every event silently and never sends", async () => {
    const fixture = await setupFixture("m2-full-run");
    const { api, state, applyAll } = await createRenderer(fixture, "off");
    await applyAll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(api.calls).toHaveLength(0);
    expect(state.ignored).toBe(true);
    expect(state.finalDelivered).toBe(false);
  });
});

describe("M2 emitter fixtures replay through JobMonitorService", () => {
  it("catch-up delivers one final for the complete full-run job and registers job sessions", async () => {
    const h = await createMonitorHarness();
    const fixture = await materializeFixture("m2-full-run", h.project.root, h.project.jobsDir);
    h.setNow(fixtureNowMs(fixture.jobData));

    await h.tick();

    expect(h.api.sentMessages()).toHaveLength(1);
    expect(h.api.edits()).toHaveLength(0);
    const finalCall = h.api.sentMessages()[0]!;
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(finalCall.text).toContain("✅ Draft PR opened");
    expect(finalCall.text).toContain(`🆔 ${fixture.jobId}`);
    expect(finalCall.text).toContain(`📁 ${PROJECT_NAME}`);
    expect(finalCall.text).toContain("📝 Added widget helper and tests for [redacted].");
    expect(finalCall.text).toContain("🔗 https://example.test/pull/77");
    expect(finalCall.text).toContain("🧩 subagents: 1 completed, 1 failed");
    expect(finalCall.text).not.toContain("Implemented widget helper and tests");
    expect(JSON.stringify(h.api.calls)).not.toContain("SERVER_PW_VALUE");

    const key = jobStateKey(await fs.realpath(h.project.root), fixture.jobId);
    const entry = h.stateStore.getEntry(key);
    expect(entry?.lastSeq).toBe(41);
    expect(entry?.eventOffset).toBe((await fs.stat(fixture.eventsPath)).size);
    expect(entry?.finalDelivered).toBe(true);
    expect(entry?.finalMessageId).toBe(finalCall.messageId);
    expect(entry?.synthesizedFinal).toBe(false);
    expect(entry?.renderState?.subagents.ses_child_done?.status).toBe("completed");
    expect(entry?.renderState?.subagents.ses_child_fail?.status).toBe("error");
    expect(isAutopilotJobSession("ses_root_full")).toBe(true);
    expect(isAutopilotJobSession("ses_child_done")).toBe(true);
    expect(isAutopilotJobSession("ses_child_fail")).toBe(true);

    h.setNow(h.nowRef.value + 5000);
    await h.tick();
    expect(h.api.sentMessages()).toHaveLength(1);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(41);
  });

  it("slim catch-up carries final_answer with configured secrets redacted", async () => {
    const h = await createMonitorHarness();
    const fixture = await materializeFixture(
      "m2-edge-cases/slim-cli",
      h.project.root,
      h.project.jobsDir,
    );
    h.setNow(fixtureNowMs(fixture.jobData));

    await h.tick();

    expect(h.api.sentMessages()).toHaveLength(1);
    const finalCall = h.api.sentMessages()[0]!;
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(finalCall.text).toContain("💬 Inspecting widget files for [redacted]");
    expect(finalCall.text).toContain("📝 Added widget and tests.");
    expect(finalCall.text).toContain("🔗 https://example.test/pull/77");
    expect(finalCall.text).not.toContain("SERVER_PW_VALUE");
    const key = jobStateKey(await fs.realpath(h.project.root), fixture.jobId);
    expect(h.stateStore.getEntry(key)?.finalDelivered).toBe(true);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(11);
  });

  it("failed compact catch-up delivers the error and log tail once without the answer", async () => {
    const h = await createMonitorHarness();
    const fixture = await materializeFixture(
      "m2-edge-cases/failed-cli",
      h.project.root,
      h.project.jobsDir,
    );
    h.setNow(fixtureNowMs(fixture.jobData));

    await h.tick();

    expect(h.api.sentMessages()).toHaveLength(1);
    const finalCall = h.api.sentMessages()[0]!;
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(finalCall.text).toContain("❌ Failed");
    expect(finalCall.text).toContain("Log tail:");
    expect(finalCall.text).toContain("simulated agent failure [redacted]");
    expect(finalCall.text).not.toContain("SERVER_PW_VALUE");
    expect(finalCall.text).not.toContain("Inspecting widget files");
    const key = jobStateKey(await fs.realpath(h.project.root), fixture.jobId);
    expect(h.stateStore.getEntry(key)?.lastSeq).toBe(10);
    expect(h.stateStore.getEntry(key)?.finalDelivered).toBe(true);
  });

  it("torn-tail job keeps the partial line unconsumed and synthesizes one final after grace", async () => {
    const h = await createMonitorHarness();
    const fixture = await materializeFixture(
      "m2-edge-cases/torn-tail",
      h.project.root,
      h.project.jobsDir,
    );
    h.setNow(fixtureNowMs(fixture.jobData));

    await h.tick();

    const sends = h.api.sentMessages();
    expect(sends).toHaveLength(1);
    const finalCall = sends[0]!;
    expect(finalCall.options?.disable_notification).toBe(false);
    expect(finalCall.text).toContain(`🆔 ${fixture.jobId}`);
    expect(finalCall.text).toContain("📝 Added widget helper and tests for [redacted].");
    expect(finalCall.text).toContain("🔗 https://example.test/pull/77");
    expect(finalCall.text).not.toContain("SERVER_PW_VALUE");
    const key = jobStateKey(await fs.realpath(h.project.root), fixture.jobId);
    const entry = h.stateStore.getEntry(key);
    expect(entry?.lastSeq).toBe(40);
    expect(entry?.eventOffset).toBeLessThan((await fs.stat(fixture.eventsPath)).size);
    expect(entry?.finalDelivered).toBe(true);
    expect(entry?.synthesizedFinal).toBe(true);

    h.setNow(h.nowRef.value + 5000);
    await h.tick();
    expect(h.api.sentMessages()).toHaveLength(1);
  });

  it("registers every subagent session id emitted in the journal", async () => {
    const temp = await createTempDir("autopilot-fixture-sessions-");
    cleanups.push(async () => {
      await fs.rm(temp, { recursive: true, force: true });
    });
    const root = path.join(temp, "projects");
    const project = await createProject(root, "demo", { name: PROJECT_NAME });
    const fixture = await materializeFixture("m2-full-run", project.root, project.jobsDir);
    const events = await readFixtureEvents(fixture.eventsPath, fixture.jobId);
    for (const event of events) {
      registerAutopilotJobSessionsFromEvent(event);
    }
    expect(isAutopilotJobSession("ses_root_full")).toBe(true);
    expect(isAutopilotJobSession("ses_child_done")).toBe(true);
    expect(isAutopilotJobSession("ses_child_fail")).toBe(true);
    expect(isAutopilotJobSession("ses_other")).toBe(false);
  });
});
