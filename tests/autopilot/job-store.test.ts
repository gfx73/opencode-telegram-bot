import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AutopilotJobsStateStore,
  JobStore,
  isValidJobId,
  jobStateKey,
  parseJobIdFromFilename,
} from "../../src/autopilot/job-store.js";
import { MAX_JOB_JSON_BYTES } from "../../src/autopilot/types.js";
import {
  createProject,
  createTempDir,
  jobJson,
  makeJournalEvent,
  writeJob,
} from "./helpers.js";

describe("Autopilot JobStore discovery and validation", () => {
  it("discovers configured roots and nested projects with physical names", async () => {
    const temp = await createTempDir();
    const root = path.join(temp, "projects");
    const alpha = await createProject(root, "alpha", { name: "Alpha Project" });
    const beta = await createProject(root, "beta", { config: false });
    await fs.mkdir(path.join(root, "not-a-project", "src"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "pkg", ".autopilot", "jobs"), {
      recursive: true,
    });

    const store = new JobStore({ roots: [root], scanDepth: 2 });
    const projects = await store.discoverProjects();
    const roots = projects.map((project) => project.root);
    const realRoot = await fs.realpath(root);
    expect(roots).toContain(await fs.realpath(alpha.root));
    expect(roots).toContain(await fs.realpath(beta.root));
    expect(roots.some((entry) => entry.includes("node_modules"))).toBe(false);
    expect(roots.some((entry) => entry.includes("not-a-project"))).toBe(false);

    const alphaProject = projects.find((project) => project.root === path.join(realRoot, "alpha"));
    const betaProject = projects.find((project) => project.root === path.join(realRoot, "beta"));
    expect(alphaProject?.name).toBe("Alpha Project");
    expect(betaProject?.name).toBe("beta");
  });

  it("ignores symlinked project directories and rejects symlinked/traversal job files", async () => {
    const temp = await createTempDir();
    const root = path.join(temp, "projects");
    const project = await createProject(root, "repo");
    const outside = await createTempDir("autopilot-outside-");
    await fs.writeFile(
      path.join(outside, "secret.json"),
      JSON.stringify(jobJson({ job_id: "outside-job", status: "running" })),
      "utf-8",
    );

    let symlinksSupported = true;
    try {
      await fs.symlink(outside, path.join(root, "escape-link"), "dir");
      await fs.symlink(
        path.join(outside, "secret.json"),
        path.join(project.jobsDir, "linked-job.json"),
        "file",
      );
      await fs.symlink(
        path.join(outside, "secret.json"),
        path.join(project.jobsDir, "linked-events.events.jsonl"),
        "file",
      );
    } catch {
      // Windows without developer mode forbids symlink creation for regular users.
      symlinksSupported = false;
    }
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "valid-job",
      json: jobJson({ status: "running", session_id: "ses_root" }),
      events: [makeJournalEvent("valid-job", { seq: 1, phase: "queued" })],
      repo: project.root,
    });
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "linked-events",
      json: jobJson({ status: "running" }),
      writeEvents: false,
      repo: project.root,
    });

    // Temp/ignored files and traversing names are not jobs.
    await fs.writeFile(
      path.join(project.jobsDir, "valid-job.json.tmp"),
      JSON.stringify(jobJson({})),
      "utf-8",
    );
    await fs.writeFile(
      path.join(project.jobsDir, "bad.tmp.json"),
      JSON.stringify(jobJson({ job_id: "bad.tmp" })),
      "utf-8",
    );
    await fs.writeFile(
      path.join(project.jobsDir, "..evil.json"),
      JSON.stringify(jobJson({})),
      "utf-8",
    );

    const store = new JobStore({ roots: [root] });
    const { projects, jobs } = await store.scanJobs();
    expect(projects).toHaveLength(1);
    expect(jobs.map((job) => job.jobId)).toContain("valid-job");
    if (symlinksSupported) {
      expect(jobs.map((job) => job.jobId)).toEqual(["valid-job"]);
    }
    expect(isValidJobId("valid-job")).toBe(true);
    expect(isValidJobId("../escape")).toBe(false);
    expect(isValidJobId("a..b")).toBe(false);
    expect(isValidJobId("")).toBe(false);
    expect(parseJobIdFromFilename("valid-job.json")).toBe("valid-job");
    expect(parseJobIdFromFilename("valid-job.events.jsonl")).toBeNull();
    expect(parseJobIdFromFilename("bad.tmp.json")).toBeNull();

    if (symlinksSupported) {
      // Event reads for the symlinked events file report missing rather than following it.
      const linkedJob = jobs.find((job) => job.jobId === "linked-events");
      if (linkedJob) {
        const result = await store.readEvents(linkedJob, { eventOffset: 0, lastSeq: 0 });
        expect(result.fileMissing).toBe(true);
      }
    }
  });

  it("validates job JSON shape, schema version, repo containment, and size caps", async () => {
    const temp = await createTempDir();
    const root = path.join(temp, "projects");
    const outside = await createTempDir("autopilot-outside-");
    const project = await createProject(root, "repo");

    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "good-job",
      json: jobJson({
        status: "changed",
        phase: "pr_opened",
        notify: "weird",
      }),
      events: [makeJournalEvent("good-job", { seq: 1, phase: "queued" })],
      repo: project.root,
    });

    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "outside-repo",
      json: jobJson({ status: "running" }),
      repo: path.join(outside, "escape"),
      writeEvents: false,
    });
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "future-schema",
      json: jobJson({ schema: 2, status: "running" }),
      writeEvents: false,
    });
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "mismatch-id",
      json: jobJson({ job_id: "other-id", status: "running" }),
      writeEvents: false,
    });
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "bad-json",
      writeJson: false,
      writeEvents: false,
    });
    await fs.writeFile(path.join(project.jobsDir, "bad-json.json"), "{not json", "utf-8");
    await writeJob({
      jobsDir: project.jobsDir,
      jobId: "too-large",
      json: jobJson({ message: "x".repeat(MAX_JOB_JSON_BYTES + 100), status: "running" }),
      writeEvents: false,
    });

    const store = new JobStore({ roots: [root], defaultNotifyMode: "compact" });
    const jobs = await store.listJobs();
    expect(jobs.map((job) => job.jobId)).toEqual(["good-job"]);
    const good = jobs[0]!;
    expect(good.notify).toBe("compact");
    expect(good.status).toBe("changed");
    expect(good.phase).toBe("pr_opened");
    expect(good.repo).toBe(project.root);
    expect(good.eventsPath.endsWith("good-job.events.jsonl")).toBe(true);
    expect(good.data.events_file).toBeUndefined();
  });

  it("tails events with cursor and dedupes by seq", async () => {
    const temp = await createTempDir();
    const root = path.join(temp, "projects");
    const project = await createProject(root, "repo");
    const events = [
      makeJournalEvent("tail-job", { seq: 1, phase: "queued" }),
      makeJournalEvent("tail-job", {
        seq: 2,
        kind: "block_delta",
        data: { block_kind: "text", block_id: "b1", delta: "hello" },
      }),
    ];
    const paths = await writeJob({
      jobsDir: project.jobsDir,
      jobId: "tail-job",
      json: jobJson({ status: "running" }),
      events,
      repo: project.root,
    });
    const store = new JobStore({ roots: [root] });
    const [job] = await store.listJobs();
    const first = await store.readEvents(job!, { eventOffset: 0, lastSeq: 0 });
    expect(first.events.map((event) => event.seq)).toEqual([1, 2]);

    const duplicate = await store.readEvents(job!, {
      eventOffset: first.nextOffset,
      lastSeq: 2,
    });
    expect(duplicate.events).toEqual([]);

    await fs.appendFile(
      paths.eventsPath,
      `${JSON.stringify(makeJournalEvent("tail-job", { seq: 3, phase: "agent_finished" }))}\n`,
      "utf-8",
    );
    const next = await store.readEvents(job!, {
      eventOffset: first.nextOffset,
      lastSeq: 2,
    });
    expect(next.events.map((event) => event.seq)).toEqual([3]);
  });
});

describe("AutopilotJobsStateStore", () => {
  it("saves atomically with a backup, recovers from backup, and uses mode 600", async () => {
    const dir = await createTempDir();
    const filePath = path.join(dir, "autopilot-jobs-state.json");
    const store = new AutopilotJobsStateStore({ filePath, now: () => 1_700_000_000_000 });
    await store.load();
    const key = jobStateKey("/repo", "job-1");
    store.setEntry(key, {
      lastSeq: 2,
      eventOffset: 128,
      messageIds: { "text:b1": 11 },
      sentHashes: { "text:b1": "sha256:abc" },
      finalDelivered: false,
      finalMessageId: null,
      synthesizedFinal: false,
      inflight: false,
      createdTs: 1_700_000_000,
      updatedTs: 1_700_000_000,
      notify: "full",
    });
    await store.persist();

    const raw = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
      schema: number;
      jobs: Record<string, { lastSeq: number; messageIds: Record<string, number> }>;
    };
    expect(raw.schema).toBe(1);
    expect(raw.jobs[key]!.lastSeq).toBe(2);
    expect(raw.jobs[key]!.messageIds["text:b1"]).toBe(11);
    if (process.platform !== "win32") {
      const mode = (await fs.stat(filePath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Second persist rotates the previous file to .bak.
    store.getEntry(key)!.lastSeq = 5;
    await store.persist();
    await fs.stat(`${filePath}.bak`);

    // Corrupt primary: recover from backup.
    await fs.writeFile(filePath, "{broken", "utf-8");
    const recovered = new AutopilotJobsStateStore({
      filePath,
      now: () => 1_700_000_000_000,
    });
    await recovered.load();
    expect(recovered.getEntry(key)?.lastSeq).toBe(2);
  });

  it("prunes entries older than the configured window", async () => {
    const dir = await createTempDir();
    const filePath = path.join(dir, "state.json");
    const nowMs = 1_700_000_000_000;
    const store = new AutopilotJobsStateStore({ filePath, pruneDays: 14, now: () => nowMs });
    await store.load();
    const oldKey = jobStateKey("/repo", "old");
    const freshKey = jobStateKey("/repo", "fresh");
    const base = {
      eventOffset: 0,
      messageIds: {},
      sentHashes: {},
      finalDelivered: false,
      finalMessageId: null,
      synthesizedFinal: false,
      inflight: false,
      notify: "full" as const,
    };
    store.setEntry(oldKey, {
      ...base,
      lastSeq: 1,
      createdTs: nowMs / 1000 - 30 * 86400,
      updatedTs: nowMs / 1000 - 30 * 86400,
    });
    store.setEntry(freshKey, {
      ...base,
      lastSeq: 2,
      createdTs: nowMs / 1000 - 3600,
      updatedTs: nowMs / 1000 - 3600,
    });
    const removed = store.prune(nowMs);
    expect(removed).toEqual([oldKey]);
    expect(store.getEntry(freshKey)).toBeDefined();
    expect(store.getEntry(oldKey)).toBeUndefined();
  });
});
