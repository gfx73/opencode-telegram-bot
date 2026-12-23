import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { handleAutopilotCallback } from "../../../src/bot/callbacks/autopilot-jobs-callback-handler.js";
import {
  jobDetailCallbackData,
  jobsPageCallbackData,
} from "../../../src/autopilot/job-command-helpers.js";
import { JobStore } from "../../../src/autopilot/job-store.js";
import type { JobRecord } from "../../../src/autopilot/types.js";
import type { JobMonitorService } from "../../../src/autopilot/job-monitor-service.js";
import {
  createProject,
  createTempDir,
  jobJson,
  writeJob,
} from "../../autopilot/helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function fakeMonitor(store: JobStore): JobMonitorService {
  return { getJobStore: () => store } as unknown as JobMonitorService;
}

async function createStoreHarness() {
  const temp = await createTempDir();
  cleanups.push(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "projects");
  const alpha = await createProject(root, "alpha", { name: "Alpha Project" });
  const beta = await createProject(root, "beta", { name: "Beta Project" });
  const store = new JobStore({ roots: [root] });
  return { alpha, beta, store };
}

function createCallbackContext(data: string) {
  const answerCallbackQuery = vi.fn().mockResolvedValue(undefined);
  const editMessageText = vi.fn().mockResolvedValue(undefined);
  const ctx = {
    callbackQuery: { data, message: { message_id: 10 } },
    chat: { id: 42, type: "private" },
    answerCallbackQuery,
    editMessageText,
  } as unknown as Context;
  return { ctx, answerCallbackQuery, editMessageText };
}

describe("bot/callbacks/autopilot-jobs-callback-handler", () => {
  it("ignores callbacks outside the autopilot prefix", async () => {
    const { store } = await createStoreHarness();
    const { ctx } = createCallbackContext("settings:autopilot_jobs");

    const handled = await handleAutopilotCallback(ctx, {
      autopilotJobMonitor: fakeMonitor(store),
    });

    expect(handled).toBe(false);
  });

  it("paginates all jobs and refreshes the current project list", async () => {
    const h = await createStoreHarness();
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId: "alpha-job",
      repo: h.alpha.root,
      json: jobJson({ status: "running", phase: "agent_running", instructions: "Alpha work" }),
      events: [],
    });
    await writeJob({
      jobsDir: h.beta.jobsDir,
      jobId: "beta-job",
      repo: h.beta.root,
      json: jobJson({ status: "failed", phase: "failed", instructions: "Beta work" }),
      events: [],
    });

    const all = createCallbackContext(jobsPageCallbackData("all", 1));
    const handledAll = await handleAutopilotCallback(
      all.ctx,
      { autopilotJobMonitor: fakeMonitor(h.store) },
      { getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }) },
    );
    expect(handledAll).toBe(true);
    expect(all.answerCallbackQuery).toHaveBeenCalledWith();
    const [allText] = all.editMessageText.mock.calls[0] as [string];
    expect(allText).toContain("all projects");
    expect(allText).toContain("alpha-job");
    expect(allText).toContain("beta-job");

    const current = createCallbackContext(jobsPageCallbackData("current", 1, true));
    await handleAutopilotCallback(
      current.ctx,
      { autopilotJobMonitor: fakeMonitor(h.store) },
      { getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }) },
    );
    const [currentText] = current.editMessageText.mock.calls[0] as [string];
    expect(currentText).toContain("Alpha Project");
    expect(currentText).not.toContain("beta-job");
  });

  it("opens job details from the Details button callback", async () => {
    const h = await createStoreHarness();
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId: "detail-job",
      repo: h.alpha.root,
      json: jobJson({
        status: "changed",
        phase: "pr_opened",
        instructions: "Detailed task",
        message: "Detailed summary",
      }),
      events: [],
    });
    const store = h.store;
    const jobs: JobRecord[] = await store.listJobs();
    const job = jobs[0]!;
    const { ctx, answerCallbackQuery, editMessageText } = createCallbackContext(
      jobDetailCallbackData(job),
    );

    const handled = await handleAutopilotCallback(ctx, {
      autopilotJobMonitor: fakeMonitor(store),
    });

    expect(handled).toBe(true);
    expect(answerCallbackQuery).toHaveBeenCalledWith();
    const [text] = editMessageText.mock.calls[0] as [string];
    expect(text).toContain("Autopilot job detail-job");
    expect(text).toContain("Detailed task");
    expect(text).toContain("Detailed summary");
  });

  it("answers alerts for missing jobs, disabled integration, and malformed callbacks", async () => {
    const h = await createStoreHarness();

    const missing = createCallbackContext("autopilot:job:0123456789abcdef");
    await handleAutopilotCallback(missing.ctx, {
      autopilotJobMonitor: fakeMonitor(h.store),
    });
    expect(missing.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ show_alert: true }),
    );
    expect(missing.editMessageText).not.toHaveBeenCalled();

    const disabled = createCallbackContext(jobsPageCallbackData("all", 1));
    await handleAutopilotCallback(disabled.ctx, { autopilotJobMonitor: null });
    expect(disabled.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ show_alert: true }),
    );
    expect(disabled.editMessageText).not.toHaveBeenCalled();

    const malformed = createCallbackContext("autopilot:wat");
    const handled = await handleAutopilotCallback(malformed.ctx, {
      autopilotJobMonitor: fakeMonitor(h.store),
    });
    expect(handled).toBe(true);
    expect(malformed.answerCallbackQuery).toHaveBeenCalledWith({
      text: "Unknown command",
    });
  });
});
