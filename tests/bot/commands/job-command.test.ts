import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { jobCommand } from "../../../src/bot/commands/job-command.js";
import { JobStore } from "../../../src/autopilot/job-store.js";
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
  return { temp, root, alpha, beta, store };
}

function createContext(text: string) {
  const reply = vi.fn().mockResolvedValue({ message_id: 1 });
  const ctx = {
    chat: { id: 42, type: "private" },
    message: { text },
    reply,
  } as unknown as Context;
  return { ctx, reply };
}

describe("bot/commands/job-command", () => {
  it("shows full details for an exact job id and sanitized relative paths", async () => {
    const h = await createStoreHarness();
    const realRoot = await fs.realpath(h.alpha.root);
    const jobId = "20261223-120000-exact";
    const report = path.join(realRoot, ".autopilot", "jobs", `${jobId}.md`);
    const worktree = path.join(realRoot, ".autopilot", "worktrees", "wt-1");
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId,
      repo: h.alpha.root,
      json: jobJson({
        status: "changed",
        phase: "pr_opened",
        notify: "compact",
        instructions: "Implement the widget helper with tests",
        elapsed_seconds: 42,
        branch: "local/task-widget",
        worktree,
        report,
        url: "https://example.test/pull/77",
        session_id: "ses_root_1",
        last_action: "text: Implemented widget",
        message: "Added widget helper and tests.",
      }),
      events: [],
    });
    const { ctx, reply } = createContext(`/job ${jobId}`);

    await jobCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });

    expect(reply).toHaveBeenCalledTimes(1);
    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain(`Autopilot job ${jobId}`);
    expect(text).toContain("Implement the widget helper with tests");
    expect(text).toContain("PR opened");
    expect(text).toContain("Elapsed: 42s");
    expect(text).toContain("Notify: compact");
    expect(text).toContain("Project: Alpha Project");
    expect(text).toContain(`Path: ${realRoot}`);
    expect(text).toContain("Branch: local/task-widget");
    expect(text).toContain("Worktree: .autopilot/worktrees/wt-1");
    expect(text).toContain("PR: https://example.test/pull/77");
    expect(text).toContain("Session: ses_root_1");
    expect(text).toContain(`Report: .autopilot/jobs/${jobId}.md`);
    expect(text).toContain("Last action: text: Implemented widget");
    expect(text).toContain("Summary: Added widget helper and tests.");
  });

  it("resolves a unique prefix across allowed projects", async () => {
    const h = await createStoreHarness();
    await writeJob({
      jobsDir: h.beta.jobsDir,
      jobId: "20261223-beta-only",
      repo: h.beta.root,
      json: jobJson({ status: "running", phase: "agent_running", instructions: "Beta task" }),
      events: [],
    });
    const { ctx, reply } = createContext("/job 20261223-beta");

    await jobCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain("Beta Project");
    expect(text).toContain("Beta task");
  });

  it("disambiguates ambiguous prefixes with project-labelled buttons", async () => {
    const h = await createStoreHarness();
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId: "20261223-shared-alpha",
      repo: h.alpha.root,
      json: jobJson({ status: "running", phase: "agent_running", instructions: "Alpha work" }),
      events: [],
    });
    await writeJob({
      jobsDir: h.beta.jobsDir,
      jobId: "20261223-shared-beta",
      repo: h.beta.root,
      json: jobJson({ status: "running", phase: "agent_running", instructions: "Beta work" }),
      events: [],
    });
    const { ctx, reply } = createContext("/job 20261223-shared");

    await jobCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });

    const [text, options] = reply.mock.calls[0] as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } },
    ];
    expect(text).toContain("matches several jobs");
    expect(text).toContain("20261223-shared-alpha");
    expect(text).toContain("Alpha Project");
    expect(text).toContain("20261223-shared-beta");
    expect(text).toContain("Beta Project");
    const buttons = options.reply_markup.inline_keyboard.flat();
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(String(button.callback_data)).toMatch(/^autopilot:job:[0-9a-f]{16}$/);
      expect(Buffer.byteLength(String(button.callback_data), "utf-8")).toBeLessThanOrEqual(64);
    }
  });

  it("reports missing, invalid, and unknown job ids", async () => {
    const h = await createStoreHarness();
    const usage = createContext("/job");
    await jobCommand(usage.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });
    expect(usage.reply).toHaveBeenCalledWith(expect.stringContaining("Usage: /job"));

    const invalid = createContext("/job ../escape");
    await jobCommand(invalid.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });
    expect(invalid.reply).toHaveBeenCalledWith(expect.stringContaining("Invalid job id"));

    const missing = createContext("/job does-not-exist");
    await jobCommand(missing.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });
    expect(missing.reply).toHaveBeenCalledWith(expect.stringContaining("Job not found"));
  });

  it("handles the same exact job id in two projects as ambiguous", async () => {
    const h = await createStoreHarness();
    for (const project of [h.alpha, h.beta]) {
      await writeJob({
        jobsDir: project.jobsDir,
        jobId: "same-id",
        repo: project.root,
        json: jobJson({ status: "running", phase: "agent_running", instructions: project.root }),
        events: [],
      });
    }
    const { ctx, reply } = createContext("/job same-id");

    await jobCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain("matches several jobs");
  });

  it("sanitizes secrets, truncates long fields, and hides paths outside the project", async () => {
    const h = await createStoreHarness();
    const outside = await createTempDir("autopilot-outside-");
    cleanups.push(() => fs.rm(outside, { recursive: true, force: true }));
    const token = "sk-1234567890abcdefghijkl";
    const jobId = "failed-job";
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId,
      repo: h.alpha.root,
      json: jobJson({
        status: "failed",
        phase: "failed",
        instructions: `Fix ${token} ${"y".repeat(600)}`,
        message: `agent failed with Bearer abcdefghijklmnop and ${token} ${"z".repeat(800)}`,
        report: path.join(outside, "secret-report.md"),
        worktree: path.join(outside, "secret-worktree"),
        last_action: `tool: read ${token}`,
        url: "javascript:alert(1)",
      }),
      events: [],
    });
    const { ctx, reply } = createContext(`/job ${jobId}`);

    await jobCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).not.toContain(token);
    expect(text).not.toContain("Authorization");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(outside);
    expect(text).not.toContain("secret-report.md");
    expect(text).not.toContain("secret-worktree");
    expect(text).not.toContain("javascript:");
    expect(text).toContain("Error:");
    expect(text).toContain("…");
    expect(text.length).toBeLessThanOrEqual(3800);
  });

  it("replies with disabled message when integration is off", async () => {
    const { ctx, reply } = createContext("/job anything");
    await jobCommand(ctx as never, { autopilotJobMonitor: null });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("disabled"));
  });
});
