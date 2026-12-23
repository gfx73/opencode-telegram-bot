import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { jobsCommand } from "../../../src/bot/commands/jobs-command.js";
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

describe("bot/commands/jobs-command", () => {
  it("lists jobs for the currently selected project by default", async () => {
    const h = await createStoreHarness();
    const nowSeconds = Math.floor(Date.now() / 1000) - 5;
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId: "alpha-job-abcdefghijkl",
      repo: h.alpha.root,
      json: jobJson({
        status: "changed",
        phase: "pr_opened",
        notify: "full",
        instructions: "Implement alpha widget",
        elapsed_seconds: 12,
        url: "https://example.test/pull/11",
        created_ts: nowSeconds,
        started_ts: nowSeconds,
      }),
      events: [],
    });
    await writeJob({
      jobsDir: h.beta.jobsDir,
      jobId: "beta-job",
      repo: h.beta.root,
      json: jobJson({
        status: "running",
        phase: "agent_running",
        notify: "compact",
        instructions: "Beta work",
      }),
      events: [],
    });
    const { ctx, reply } = createContext("/jobs");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
      now: () => Date.now(),
    });

    expect(reply).toHaveBeenCalledTimes(1);
    const [text, options] = reply.mock.calls[0] as [string, { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } }];
    expect(text).toContain("Alpha Project");
    expect(text).toContain("alpha-job-ab…");
    expect(text).toContain("Implement alpha widget");
    expect(text).toContain("PR opened");
    expect(text).not.toContain("beta-job");
    const buttons = options.reply_markup.inline_keyboard.flat();
    expect(buttons.some((button) => button.text === "Details")).toBe(true);
    expect(buttons.some((button) => button.url === "https://example.test/pull/11")).toBe(true);
    for (const button of buttons) {
      if (typeof button.callback_data === "string") {
        expect(Buffer.byteLength(button.callback_data, "utf-8")).toBeLessThanOrEqual(64);
      }
    }
  });

  it("lists jobs across all projects with /jobs all", async () => {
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
    const { ctx, reply } = createContext("/jobs all");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
    });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain("all projects");
    expect(text).toContain("alpha-job");
    expect(text).toContain("beta-job");
    expect(text).toContain("Alpha Project");
    expect(text).toContain("Beta Project");
  });

  it("falls back to all projects when no current project is selected", async () => {
    const h = await createStoreHarness();
    await writeJob({
      jobsDir: h.beta.jobsDir,
      jobId: "beta-only",
      repo: h.beta.root,
      json: jobJson({ status: "running", phase: "agent_running", instructions: "Beta only" }),
      events: [],
    });
    const { ctx, reply } = createContext("/jobs");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => undefined,
    });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain("all projects");
    expect(text).toContain("beta-only");
  });

  it("shows a clear disabled message when no roots are configured", async () => {
    const emptyStore = new JobStore({ roots: [] });
    const { ctx, reply } = createContext("/jobs");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(emptyStore) });

    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining("no project roots configured"),
    );

    const disabledReply = vi.fn();
    await jobsCommand(
      {
        chat: { id: 42 },
        message: { text: "/jobs" },
        reply: disabledReply,
      } as never,
      { autopilotJobMonitor: null },
    );
    expect(disabledReply).toHaveBeenCalledWith(
      expect.stringContaining("disabled"),
    );
  });

  it("shows an empty state for a selected project with no jobs", async () => {
    const h = await createStoreHarness();
    const { ctx, reply } = createContext("/jobs");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
    });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).toContain("No Autopilot jobs found");
  });

  it("paginates at 10 jobs per page and returns usage for bad args", async () => {
    const h = await createStoreHarness();
    for (let index = 1; index <= 12; index += 1) {
      const jobId = `job-${String(index).padStart(2, "0")}`;
      await writeJob({
        jobsDir: h.alpha.jobsDir,
        jobId,
        repo: h.alpha.root,
        json: jobJson({
          status: "changed",
          phase: "pr_opened",
          instructions: `Task ${index}`,
        }),
        events: [],
      });
    }

    const first = createContext("/jobs");
    await jobsCommand(first.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
    });
    const [firstText, firstOptions] = first.reply.mock.calls[0] as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } },
    ];
    expect(firstText).toContain("page 1/2");
    const detailsButtons = firstOptions.reply_markup.inline_keyboard
      .flat()
      .filter((button) => button.text === "Details");
    expect(detailsButtons).toHaveLength(10);
    expect(
      firstOptions.reply_markup.inline_keyboard.flat().some((button) => button.text === "Next ➡️"),
    ).toBe(true);
    expect(
      firstOptions.reply_markup.inline_keyboard.flat().some((button) => button.text === "⬅️ Prev"),
    ).toBe(false);

    const second = createContext("/jobs 2");
    await jobsCommand(second.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
    });
    const [secondText, secondOptions] = second.reply.mock.calls[0] as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } },
    ];
    expect(secondText).toContain("page 2/2");
    expect(
      secondOptions.reply_markup.inline_keyboard
        .flat()
        .filter((button) => button.text === "Details"),
    ).toHaveLength(2);
    expect(
      secondOptions.reply_markup.inline_keyboard.flat().some((button) => button.text === "⬅️ Prev"),
    ).toBe(true);

    const usage = createContext("/jobs bogus");
    await jobsCommand(usage.ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) });
    expect(usage.reply).toHaveBeenCalledWith(expect.stringContaining("Usage: /jobs"));
  });

  it("redacts secrets, strips controls, and truncates long instructions", async () => {
    const h = await createStoreHarness();
    const secret = "ghp_1234567890abcdefghijklmnop";
    await writeJob({
      jobsDir: h.alpha.jobsDir,
      jobId: "secret-job",
      repo: h.alpha.root,
      json: jobJson({
        status: "running",
        phase: "agent_running",
        instructions: `Fix token=${secret}\u001b[31m red\u001b[0m ${"x".repeat(600)}`,
      }),
      events: [],
    });
    const { ctx, reply } = createContext("/jobs");

    await jobsCommand(ctx as never, { autopilotJobMonitor: fakeMonitor(h.store) }, {
      getProject: () => ({ worktree: h.alpha.root, name: "Alpha Project" }),
    });

    const [text] = reply.mock.calls[0] as [string];
    expect(text).not.toContain(secret);
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("\u001b[31m");
    expect(text.length).toBeLessThanOrEqual(3800);
    expect(text).toContain("…");
  });
});
