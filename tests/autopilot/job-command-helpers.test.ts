import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildJobDetailsText,
  buildJobsView,
  countActiveJobs,
  findJobByHash,
  isSafeJobUrl,
  jobDetailCallbackData,
  jobLookupHash,
  parseCommandArguments,
  parseJobIdArgument,
  parseJobsCallbackData,
  parseJobsCommandArgs,
  resolveJobQuery,
  sortJobsRecent,
  toProjectRelativePath,
} from "../../src/autopilot/job-command-helpers.js";
import { DEFAULT_NOTIFY_MODE, JOURNAL_SCHEMA, type JobRecord } from "../../src/autopilot/types.js";

const PROJECT_ROOT = path.resolve("/projects/demo");

function makeJob(overrides: Partial<JobRecord> = {}, dataOverrides: Record<string, unknown> = {}): JobRecord {
  const jobId = overrides.jobId ?? "job-1";
  const data = {
    schema: JOURNAL_SCHEMA,
    job_id: jobId,
    instructions: "Default task",
    created_ts: 1000,
    started_ts: 1001,
    ...dataOverrides,
  };
  return {
    projectRoot: PROJECT_ROOT,
    projectName: "Demo Project",
    jobsDir: path.join(PROJECT_ROOT, ".autopilot", "jobs"),
    jobId,
    jsonPath: path.join(PROJECT_ROOT, ".autopilot", "jobs", `${jobId}.json`),
    eventsPath: path.join(PROJECT_ROOT, ".autopilot", "jobs", `${jobId}.events.jsonl`),
    data,
    notify: DEFAULT_NOTIFY_MODE,
    status: "running",
    phase: "agent_running",
    repo: PROJECT_ROOT,
    sessionId: "ses_1",
    finalAnswer: undefined,
    journalFinalWritten: false,
    finalSeq: undefined,
    elapsedSeconds: 42,
    url: "https://example.test/pull/7",
    branch: "local/task",
    worktree: path.join(PROJECT_ROOT, ".autopilot", "worktrees", "wt"),
    report: path.join(PROJECT_ROOT, ".autopilot", "jobs", `${jobId}.md`),
    instructions: "Default task",
    message: undefined,
    mtimeMs: 5000,
    size: 100,
    ...overrides,
  };
}

describe("Autopilot job command helpers", () => {
  it("parses command arguments, mentions, job flags, and job ids", () => {
    expect(parseCommandArguments("/jobs all 2", "jobs")).toBe("all 2");
    expect(parseCommandArguments("/jobs@my_bot all", "jobs")).toBe("all");
    expect(parseCommandArguments("/ship line one\nline two", "ship")).toBe("line one\nline two");
    expect(parseCommandArguments("/other all", "jobs")).toBe("");
    expect(parseCommandArguments(undefined, "jobs")).toBe("");

    expect(parseJobsCommandArgs("")).toEqual({ scope: "current", page: 1 });
    expect(parseJobsCommandArgs("all")).toEqual({ scope: "all", page: 1 });
    expect(parseJobsCommandArgs("all 3")).toEqual({ scope: "all", page: 3 });
    expect(parseJobsCommandArgs("2")).toEqual({ scope: "current", page: 2 });
    expect(parseJobsCommandArgs("bogus")).toEqual({ error: "usage" });
    expect(parseJobsCommandArgs("all page")).toEqual({ error: "usage" });

    expect(parseJobIdArgument("  abc-123  ")).toBe("abc-123");
    expect(parseJobIdArgument("abc def")).toBe("abc");
    expect(parseJobIdArgument("   ")).toBeNull();
  });

  it("resolves exact and unique prefix ids and reports ambiguity", () => {
    const alpha = makeJob({ jobId: "20261223-alpha" }, { title: "Alpha" });
    const beta = makeJob({ jobId: "20261223-beta", projectRoot: path.resolve("/projects/other") });

    expect(resolveJobQuery([alpha, beta], "20261223-alpha")).toMatchObject({
      kind: "exact",
      job: alpha,
    });
    expect(resolveJobQuery([alpha, beta], "20261223-al")).toMatchObject({
      kind: "unique",
      job: alpha,
    });
    const ambiguous = resolveJobQuery([alpha, beta], "20261223");
    expect(ambiguous.kind).toBe("ambiguous");
    expect(ambiguous.matches).toHaveLength(2);
    expect(resolveJobQuery([alpha, beta], "missing").kind).toBe("not_found");
  });

  it("hashes detail callbacks deterministically and looks jobs up by hash", () => {
    const alpha = makeJob({ jobId: "alpha" });
    const beta = makeJob({ jobId: "beta" });
    const hash = jobLookupHash(alpha.projectRoot, alpha.jobId);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(jobDetailCallbackData(alpha)).toBe(`autopilot:job:${hash}`);
    expect(findJobByHash([alpha, beta], hash)).toBe(alpha);
    expect(findJobByHash([beta], hash)).toBeUndefined();
    expect(jobLookupHash(alpha.projectRoot, alpha.jobId)).not.toBe(
      jobLookupHash(beta.projectRoot, beta.jobId),
    );
  });

  it("sorts jobs by recency and counts only active statuses", () => {
    const older = makeJob({ jobId: "older", mtimeMs: 1000, status: "changed" });
    const newer = makeJob({ jobId: "newer", mtimeMs: 2000, status: "running" });
    expect(sortJobsRecent([older, newer]).map((job) => job.jobId)).toEqual(["newer", "older"]);
    expect(countActiveJobs([older, newer, makeJob({ status: "queued" })])).toBe(2);
    expect(countActiveJobs([makeJob({ status: "completed" })])).toBe(0);
  });

  it("validates PR URLs and contains relative report/worktree paths", () => {
    expect(isSafeJobUrl("https://example.test/pull/1")).toBe("https://example.test/pull/1");
    expect(isSafeJobUrl(" http://example.test/pr/2 ")).toBe("http://example.test/pr/2");
    expect(isSafeJobUrl("javascript:alert(1)")).toBeNull();
    expect(isSafeJobUrl("file:///etc/passwd")).toBeNull();
    expect(isSafeJobUrl("https://example.test/pull/1\nnext")).toBeNull();

    expect(
      toProjectRelativePath(path.join(PROJECT_ROOT, ".autopilot", "jobs", "x.md"), PROJECT_ROOT),
    ).toBe(".autopilot/jobs/x.md");
    expect(toProjectRelativePath(".autopilot/jobs/x.md", PROJECT_ROOT)).toBe(
      ".autopilot/jobs/x.md",
    );
    expect(toProjectRelativePath("../../secret", PROJECT_ROOT)).toBeUndefined();
    expect(toProjectRelativePath(path.resolve("/etc/passwd"), PROJECT_ROOT)).toBeUndefined();
    expect(toProjectRelativePath(path.dirname(PROJECT_ROOT), PROJECT_ROOT)).toBeUndefined();
    expect(toProjectRelativePath("", PROJECT_ROOT)).toBeUndefined();
  });

  it("builds paginated jobs views with bounded callback data", () => {
    const jobs = Array.from({ length: 12 }, (_, index) =>
      makeJob(
        {
          jobId: `job-${String(index + 1).padStart(2, "0")}`,
          mtimeMs: 10_000 - index,
          instructions: `Task ${index + 1}`,
          url: `https://example.test/pull/${index + 1}`,
        },
      ),
    );

    const page1 = buildJobsView(jobs, {
      scope: "all",
      page: 1,
      nowMs: 2000,
    });
    expect(page1.totalPages).toBe(2);
    expect(page1.page).toBe(1);
    expect(page1.text).toContain("all projects");
    expect(page1.text).toContain("page 1/2");
    const detailsButtons = page1.keyboard.inline_keyboard
      .flat()
      .filter((button) => "callback_data" in button && button.callback_data?.startsWith("autopilot:job:"));
    expect(detailsButtons).toHaveLength(10);
    const callbackButtons = page1.keyboard.inline_keyboard
      .flat()
      .filter((button) => "callback_data" in button);
    for (const button of callbackButtons) {
      expect(Buffer.byteLength(button.callback_data, "utf-8")).toBeLessThanOrEqual(64);
    }
    const flat = page1.keyboard.inline_keyboard.flat();
    expect(flat.some((button) => "url" in button && button.url === "https://example.test/pull/1")).toBe(
      true,
    );

    const page2 = buildJobsView(jobs, {
      scope: "current",
      page: 99,
      projectName: "Demo Project",
      nowMs: 2000,
    });
    expect(page2.page).toBe(2);
    expect(page2.text).toContain("Demo Project");
    expect(page2.text).toContain("page 2/2");
    expect(page2.text).toContain("Task 11");

    const empty = buildJobsView([], { scope: "all", page: 1 });
    expect(empty.text).toContain("No Autopilot jobs found");
    expect(empty.totalPages).toBe(1);
  });

  it("sanitizes and formats job details with safe relative paths", () => {
    const job = makeJob(
      {
        jobId: "detail-1",
        status: "failed",
        phase: "failed",
        notify: "compact",
        sessionId: "ses_9",
        instructions: "Fix TOKEN=supersecretvalue with ghp_abcdefghijklmnopqrstuvwx",
        message: "failed with Authorization: Bearer zyxwvutsrqponmlkjihgfedcba",
        elapsedSeconds: 75,
      },
      {
        last_action: "tool: read widget.py",
        report: path.resolve("/etc/passwd"),
      },
    );

    const text = buildJobDetailsText(job, 2000);
    expect(text).toContain("Autopilot job detail-1");
    expect(text).toContain("Status: ❌ Failed");
    expect(text).toContain("Elapsed: 1m 15s");
    expect(text).toContain("Notify: compact");
    expect(text).toContain("Demo Project");
    expect(text).toContain(`Path: ${PROJECT_ROOT}`);
    expect(text).toContain("Branch: local/task");
    expect(text).toContain("Worktree: .autopilot/worktrees/wt");
    expect(text).toContain("PR: https://example.test/pull/7");
    expect(text).toContain("Session: ses_9");
    expect(text).toContain("Report: .autopilot/jobs/detail-1.md");
    expect(text).toContain("Last action: tool: read widget.py");
    expect(text).toContain("Error:");
    expect(text).not.toContain("supersecretvalue");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwx");
    expect(text).not.toContain("zyxwvutsrqponmlkjihgfedcba");
    expect(text).toContain("[redacted]");

    const outside = makeJob({ jobId: "outside-1", report: path.resolve("/etc/passwd") });
    expect(buildJobDetailsText(outside, 2000)).not.toContain("/etc/passwd");
  });

  it("parses callback payloads", () => {
    expect(parseJobsCallbackData("autopilot:jobs:page:all:2")).toEqual({
      kind: "page",
      scope: "all",
      page: 2,
      refresh: false,
    });
    expect(parseJobsCallbackData("autopilot:jobs:refresh:current:1")).toEqual({
      kind: "page",
      scope: "current",
      page: 1,
      refresh: true,
    });
    expect(parseJobsCallbackData("autopilot:job:0123456789abcdef")).toEqual({
      kind: "job",
      hash: "0123456789abcdef",
    });
    expect(parseJobsCallbackData("autopilot:job:not-a-hash")).toBeNull();
    expect(parseJobsCallbackData("autopilot:jobs:page:bad:1")).toBeNull();
    expect(parseJobsCallbackData("other")).toBeNull();
  });
});
