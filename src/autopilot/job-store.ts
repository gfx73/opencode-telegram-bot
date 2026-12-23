/**
 * Discovery, validation, and tailing of runner job files under allowed project
 * roots, plus the bot-side durable delivery state store.
 *
 * Filesystem boundaries are enforced with `lstat` (reject symlinks), filename
 * validation, size caps, and `realpath` containment checks under configured
 * roots. Job content is parsed as data only.
 */
import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { getRuntimePaths } from "../runtime/paths.js";
import { logger } from "../utils/logger.js";
import { isAbsoluteProjectFolder } from "../utils/project-folder-paths.js";
import {
  DEFAULT_NOTIFY_MODE,
  DEFAULT_PROJECT_SCAN_DEPTH,
  DEFAULT_STATE_PRUNE_DAYS,
  JOURNAL_SCHEMA,
  JOB_ID_PATTERN,
  JOB_STATES_FILE_NAME,
  JOB_STATES_SCHEMA,
  MAX_EVENT_LINE_BYTES,
  MAX_JOB_ID_LENGTH,
  MAX_JOB_JSON_BYTES,
  MAX_JOURNAL_READ_BYTES,
  type AutopilotConfig,
  type JobDeliveryState,
  type JobJson,
  type JobProject,
  type JobRecord,
  type JobStateFile,
  type NotifyMode,
} from "./types.js";
import { readJournalEvents, type JournalReadOptions, type JournalReadResult } from "./job-journal.js";
import { resolveJobNotifyMode } from "./sanitize.js";

const SKIP_DIRECTORY_NAMES = new Set(["node_modules", ".git", ".autopilot"]);
const MAX_PROJECT_CONFIG_BYTES = 1024 * 1024;

export function isValidJobId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_JOB_ID_LENGTH &&
    JOB_ID_PATTERN.test(value) &&
    !value.includes("..")
  );
}

export function parseJobIdFromFilename(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  const jobId = fileName.slice(0, -".json".length);
  if (!isValidJobId(jobId)) return null;
  if (fileName.toLowerCase().includes(".tmp")) return null;
  return jobId;
}

export function isPathWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative === "") return true;
  const normalizedRelative = process.platform === "win32" ? relative.toLowerCase() : relative;
  if (normalizedRelative === ".." || normalizedRelative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

async function safeRealpath(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

async function lstatRegularFile(target: string): Promise<{ size: number } | null> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    return { size: stat.size };
  } catch {
    return null;
  }
}

async function lstatDirectoryNoSymlink(target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function newDeliveryState(nowSeconds: number, notify: NotifyMode): JobDeliveryState {
  return {
    lastSeq: 0,
    eventOffset: 0,
    messageIds: {},
    sentHashes: {},
    finalDelivered: false,
    finalMessageId: null,
    synthesizedFinal: false,
    inflight: false,
    createdTs: nowSeconds,
    updatedTs: nowSeconds,
    notify,
  };
}

export function normalizeDeliveryState(
  raw: unknown,
  fallbackNotify: NotifyMode,
  nowSeconds: number,
): JobDeliveryState | null {
  if (!isRecord(raw)) {
    return null;
  }
  const base = newDeliveryState(nowSeconds, resolveJobNotifyMode(raw.notify, fallbackNotify));
  const messageIds: Record<string, number> = {};
  if (isRecord(raw.messageIds)) {
    for (const [key, value] of Object.entries(raw.messageIds)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        messageIds[key] = value;
      }
    }
  }
  const sentHashes: Record<string, string> = {};
  if (isRecord(raw.sentHashes)) {
    for (const [key, value] of Object.entries(raw.sentHashes)) {
      if (typeof value === "string") {
        sentHashes[key] = value;
      }
    }
  }
  return {
    ...base,
    lastSeq:
      typeof raw.lastSeq === "number" && Number.isFinite(raw.lastSeq) && raw.lastSeq >= 0
        ? Math.floor(raw.lastSeq)
        : 0,
    eventOffset:
      typeof raw.eventOffset === "number" && Number.isFinite(raw.eventOffset) && raw.eventOffset >= 0
        ? Math.floor(raw.eventOffset)
        : 0,
    messageIds,
    sentHashes,
    finalDelivered: raw.finalDelivered === true,
    finalMessageId:
      typeof raw.finalMessageId === "number" && Number.isFinite(raw.finalMessageId)
        ? raw.finalMessageId
        : null,
    synthesizedFinal: raw.synthesizedFinal === true,
    inflight: raw.inflight === true,
    createdTs:
      typeof raw.createdTs === "number" && Number.isFinite(raw.createdTs)
        ? raw.createdTs
        : nowSeconds,
    updatedTs:
      typeof raw.updatedTs === "number" && Number.isFinite(raw.updatedTs)
        ? raw.updatedTs
        : nowSeconds,
    ignored: raw.ignored === true ? true : undefined,
    finalPending: raw.finalPending === true ? true : undefined,
    pendingFinalData: isRecord(raw.pendingFinalData)
      ? (raw.pendingFinalData as unknown as JobDeliveryState["pendingFinalData"])
      : undefined,
    pendingFinalSynthesized: raw.pendingFinalSynthesized === true ? true : undefined,
    eventFileId: stringOrUndefined(raw.eventFileId),
    renderState: isRecord(raw.renderState)
      ? (raw.renderState as unknown as JobDeliveryState["renderState"])
      : undefined,
  };
}

export interface AutopilotJobsStateStoreOptions {
  /** Explicit state file path (tests). Defaults to `<appHome>/autopilot-jobs-state.json`. */
  filePath?: string | undefined;
  appHome?: string | undefined;
  pruneDays?: number | undefined;
  now?: (() => number) | undefined;
}

/**
 * Durable per-bot-app-home delivery state for Autopilot jobs.
 *
 * Stored separately from upstream `settings.json`, mode 600 where supported,
 * with atomic temp+rename writes and a `.bak` backup for recovery.
 */
export class AutopilotJobsStateStore {
  readonly filePath: string;
  readonly backupFilePath: string;
  private readonly pruneDays: number;
  private readonly now: () => number;
  private state: JobStateFile = { schema: JOB_STATES_SCHEMA, jobs: {} };
  private loaded = false;
  private skipNextBackupRotation = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: AutopilotJobsStateStoreOptions = {}) {
    const appHome = options.appHome ?? getRuntimePaths().appHome;
    this.filePath = options.filePath ?? path.join(appHome, JOB_STATES_FILE_NAME);
    this.backupFilePath = `${this.filePath}.bak`;
    this.pruneDays = options.pruneDays ?? DEFAULT_STATE_PRUNE_DAYS;
    this.now = options.now ?? (() => Date.now());
  }

  private nowSeconds(): number {
    return this.now() / 1000;
  }

  private async parseStateFile(filePath: string): Promise<JobStateFile | null> {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const parsed: unknown = JSON.parse(content);
      if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
        return null;
      }
      const schema =
        typeof parsed.schema === "number" && Number.isFinite(parsed.schema)
          ? parsed.schema
          : JOB_STATES_SCHEMA;
      if (schema > JOB_STATES_SCHEMA) {
        logger.warn(
          `[AutopilotJobsState] Ignoring unsupported state schema ${schema} in ${filePath}`,
        );
        return null;
      }
      const jobs: Record<string, JobDeliveryState> = {};
      const nowSeconds = this.nowSeconds();
      for (const [key, rawEntry] of Object.entries(parsed.jobs)) {
        const normalized = normalizeDeliveryState(rawEntry, DEFAULT_NOTIFY_MODE, nowSeconds);
        if (normalized) {
          jobs[key] = normalized;
        }
      }
      return { schema: JOB_STATES_SCHEMA, jobs };
    } catch (error) {
      if (!isNodeErrorWithCode(error, "ENOENT")) {
        logger.warn(
          `[AutopilotJobsState] Cannot read state file ${filePath}: ${
            (error as Error).name || "Error"
          }`,
        );
      } else {
        return null;
      }
      return null;
    }
  }

  async load(): Promise<void> {
    const primary = await this.parseStateFile(this.filePath);
    if (primary) {
      this.state = primary;
      this.loaded = true;
      return;
    }
    const backup = await this.parseStateFile(this.backupFilePath);
    if (backup) {
      this.state = backup;
      this.loaded = true;
      this.skipNextBackupRotation = true;
      logger.warn(`[AutopilotJobsState] Recovered state from backup ${this.backupFilePath}`);
      return;
    }
    this.state = { schema: JOB_STATES_SCHEMA, jobs: {} };
    this.loaded = true;
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.load();
    }
  }

  getState(): JobStateFile {
    return this.state;
  }

  entries(): Array<[string, JobDeliveryState]> {
    return Object.entries(this.state.jobs);
  }

  getEntry(key: string): JobDeliveryState | undefined {
    return this.state.jobs[key];
  }

  hasEntry(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.state.jobs, key);
  }

  setEntry(key: string, entry: JobDeliveryState): void {
    this.state.jobs[key] = entry;
  }

  deleteEntry(key: string): void {
    delete this.state.jobs[key];
  }

  /** Remove entries not updated within `pruneDays`; returns removed keys. */
  prune(nowMs: number = this.now()): string[] {
    const cutoffMs = nowMs - Math.max(0, this.pruneDays) * 24 * 60 * 60 * 1000;
    const removed: string[] = [];
    for (const [key, entry] of Object.entries(this.state.jobs)) {
      const updatedMs = entry.updatedTs > 1e12 ? entry.updatedTs : entry.updatedTs * 1000;
      if (updatedMs < cutoffMs) {
        delete this.state.jobs[key];
        removed.push(key);
      }
    }
    return removed;
  }

  private async writeAtomically(payload: JobStateFile): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tempFilePath = `${this.filePath}.tmp-${process.pid}`;
    try {
      await fs.writeFile(tempFilePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      if (!this.skipNextBackupRotation) {
        try {
          await fs.rename(this.filePath, this.backupFilePath);
        } catch (error) {
          if (!isNodeErrorWithCode(error, "ENOENT")) {
            throw error;
          }
        }
      }
      await fs.rename(tempFilePath, this.filePath);
      try {
        await fs.chmod(this.filePath, 0o600);
      } catch {
        // chmod is best-effort on platforms without POSIX modes.
      }
      this.skipNextBackupRotation = false;
    } catch (error) {
      await fs.rm(tempFilePath, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** Queue an atomic state write; resolves when the queued write finishes. */
  persist(): Promise<void> {
    const snapshot: JobStateFile = {
      schema: JOB_STATES_SCHEMA,
      jobs: JSON.parse(JSON.stringify(this.state.jobs)) as Record<string, JobDeliveryState>,
    };
    this.writeQueue = this.writeQueue
      .catch(() => {
        // Keep the queue usable after a failed write.
      })
      .then(async () => {
        try {
          await this.writeAtomically(snapshot);
        } catch (error) {
          logger.error("[AutopilotJobsState] Failed to persist state", {
            errorName: error instanceof Error ? error.name : "Error",
          });
        }
      });
    return this.writeQueue;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  async mutate<T>(mutator: (state: JobStateFile) => T): Promise<T> {
    await this.ensureLoaded();
    const result = mutator(this.state);
    await this.persist();
    return result;
  }

  resetForTests(): void {
    this.state = { schema: JOB_STATES_SCHEMA, jobs: {} };
    this.loaded = false;
    this.skipNextBackupRotation = false;
    this.writeQueue = Promise.resolve();
  }
}

export interface JobStoreOptions {
  roots?: readonly string[] | undefined;
  config?: AutopilotConfig | undefined;
  scanDepth?: number | undefined;
  defaultNotifyMode?: NotifyMode | undefined;
  secrets?: readonly string[] | undefined;
  maxJobJsonBytes?: number | undefined;
  maxEventLineBytes?: number | undefined;
  maxReadBytes?: number | undefined;
}

export interface JobScanResult {
  projects: JobProject[];
  jobs: JobRecord[];
}

export interface JobStoreCursor {
  eventOffset: number;
  lastSeq: number;
}

export interface JobJsonValidationContext {
  jobId: string;
  projectRoot: string;
  projectName: string;
  jobsDir: string;
  jsonPath: string;
  eventsPath: string;
  mtimeMs: number;
  size: number;
  defaultNotifyMode: NotifyMode;
}

/** Validate the parsed job JSON shape and normalize the fields the bot uses. */
export function validateJobJsonObject(
  raw: unknown,
  context: JobJsonValidationContext,
): JobRecord | null {
  if (!isRecord(raw)) {
    return null;
  }

  const schema = raw.schema;
  if (schema !== undefined) {
    if (typeof schema !== "number" || !Number.isInteger(schema) || schema < 1) {
      return null;
    }
    if (schema > JOURNAL_SCHEMA) {
      return null;
    }
  }

  const declaredJobId = raw.job_id;
  if (declaredJobId !== undefined) {
    if (typeof declaredJobId !== "string" || declaredJobId !== context.jobId) {
      return null;
    }
  }
  if (!isValidJobId(context.jobId)) {
    return null;
  }

  const status = typeof raw.status === "string" && raw.status.trim() ? raw.status : "queued";
  const phase =
    typeof raw.phase === "string" && raw.phase.trim() ? raw.phase : status;
  const notify = resolveJobNotifyMode(raw.notify, context.defaultNotifyMode);
  const data = raw as JobJson;

  return {
    projectRoot: context.projectRoot,
    projectName: context.projectName,
    jobsDir: context.jobsDir,
    jobId: context.jobId,
    jsonPath: context.jsonPath,
    eventsPath: context.eventsPath,
    data,
    notify,
    status,
    phase,
    repo:
      typeof raw.repo === "string" && raw.repo.trim()
        ? raw.repo
        : context.projectRoot,
    sessionId: stringOrUndefined(raw.session_id),
    finalAnswer: stringOrUndefined(raw.final_answer),
    journalFinalWritten: raw.journal_final_written === true,
    finalSeq:
      typeof raw.final_seq === "number" &&
      Number.isInteger(raw.final_seq) &&
      raw.final_seq > 0
        ? raw.final_seq
        : undefined,
    elapsedSeconds: numberOrUndefined(raw.elapsed_seconds),
    url: stringOrUndefined(raw.url),
    branch: stringOrUndefined(raw.branch),
    worktree: stringOrUndefined(raw.worktree),
    report: stringOrUndefined(raw.report),
    instructions: stringOrUndefined(raw.instructions),
    message: stringOrUndefined(raw.message),
    mtimeMs: context.mtimeMs,
    size: context.size,
  };
}

export class JobStore {
  private readonly configuredRoots: string[];
  private readonly scanDepth: number;
  private readonly defaultNotifyMode: NotifyMode;
  private readonly maxJobJsonBytes: number;
  private readonly maxEventLineBytes: number;
  private readonly maxReadBytes: number | undefined;

  constructor(options: JobStoreOptions = {}) {
    const roots = options.roots ?? options.config?.projectRoots ?? [];
    this.configuredRoots = roots.map((root) => path.resolve(root));
    this.scanDepth = Math.max(
      0,
      Math.floor(
        options.scanDepth ??
          options.config?.scanDepth ??
          DEFAULT_PROJECT_SCAN_DEPTH,
      ),
    );
    this.defaultNotifyMode =
      options.defaultNotifyMode ?? options.config?.defaultNotifyMode ?? DEFAULT_NOTIFY_MODE;
    this.maxJobJsonBytes = Math.max(1, Math.floor(options.maxJobJsonBytes ?? MAX_JOB_JSON_BYTES));
    this.maxEventLineBytes = Math.max(
      1,
      Math.floor(options.maxEventLineBytes ?? MAX_EVENT_LINE_BYTES),
    );
    this.maxReadBytes = options.maxReadBytes;
  }

  getConfiguredRoots(): string[] {
    return [...this.configuredRoots];
  }

  async resolveAllowedRoots(): Promise<string[]> {
    const resolved: string[] = [];
    for (const root of this.configuredRoots) {
      const real = await safeRealpath(root);
      if (!real) continue;
      try {
        const stat = await fs.stat(real);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      if (!resolved.includes(real)) {
        resolved.push(real);
      }
    }
    return resolved;
  }

  isWithinAllowedRoots(candidate: string, allowedRoots: string[]): boolean {
    const resolved = path.resolve(candidate);
    return allowedRoots.some((root) => isPathWithin(resolved, path.resolve(root)));
  }

  private async readProjectName(projectRoot: string): Promise<string> {
    const configPath = path.join(projectRoot, "autopilot.config.json");
    const stat = await lstatRegularFile(configPath);
    if (!stat || stat.size > MAX_PROJECT_CONFIG_BYTES) {
      return path.basename(projectRoot);
    }
    try {
      const text = await fs.readFile(configPath, "utf-8");
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const project = parsed.project;
        if (isRecord(project) && typeof project.name === "string" && project.name.trim()) {
          return project.name.trim();
        }
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          return parsed.name.trim();
        }
      }
    } catch {
      // Invalid config falls back to the directory name.
    }
    return path.basename(projectRoot);
  }

  private async isProjectDirectory(dir: string): Promise<boolean> {
    const configStat = await lstatRegularFile(path.join(dir, "autopilot.config.json"));
    if (configStat) return true;
    if (await lstatDirectoryNoSymlink(path.join(dir, ".autopilot"))) {
      return true;
    }
    return false;
  }

  /** Discover configured roots and nested project directories (depth-bounded). */
  async discoverProjects(): Promise<JobProject[]> {
    const projects: JobProject[] = [];
    const seen = new Set<string>();

    const visit = async (dir: string, depth: number, allowedRoot: string): Promise<void> => {
      const realDir = await safeRealpath(dir);
      if (!realDir || !isPathWithin(realDir, allowedRoot) || seen.has(realDir)) {
        return;
      }
      if (!(await lstatDirectoryNoSymlink(realDir))) {
        return;
      }
      seen.add(realDir);

      if (await this.isProjectDirectory(realDir)) {
        const jobsDir = path.join(realDir, ".autopilot", "jobs");
        let jobsDirSafe = true;
        const autopilotDir = path.join(realDir, ".autopilot");
        try {
          const autopilotStat = await fs.lstat(autopilotDir);
          if (autopilotStat.isSymbolicLink()) {
            jobsDirSafe = false;
          } else if (autopilotStat.isDirectory()) {
            try {
              const jobsStat = await fs.lstat(jobsDir);
              if (jobsStat.isSymbolicLink()) {
                jobsDirSafe = false;
              } else if (!jobsStat.isDirectory()) {
                jobsDirSafe = false;
              }
            } catch (error) {
              if (!isNodeErrorWithCode(error, "ENOENT")) jobsDirSafe = false;
            }
          }
        } catch (error) {
          if (!isNodeErrorWithCode(error, "ENOENT")) jobsDirSafe = false;
        }

        if (jobsDirSafe) {
          const name = await this.readProjectName(realDir);
          projects.push({ root: realDir, name, jobsDir });
        }
      }

      if (depth >= this.scanDepth) {
        return;
      }

      let entries: Dirent[];
      try {
        entries = await fs.readdir(realDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          continue;
        }
        if (entry.name.startsWith(".") || SKIP_DIRECTORY_NAMES.has(entry.name)) {
          continue;
        }
        if (entry.name.length === 0) continue;
        await visit(path.join(realDir, entry.name), depth + 1, allowedRoot);
      }
    };

    for (const root of this.configuredRoots) {
      const realRoot = await safeRealpath(root);
      if (!realRoot) continue;
      try {
        const stat = await fs.stat(realRoot);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      await visit(realRoot, 0, realRoot);
    }

    return projects;
  }

  private async isRepoContained(
    repo: string,
    projectRoot: string,
    allowedRoots: string[],
  ): Promise<boolean> {
    if (!repo.trim()) return false;
    if (!isAbsoluteProjectFolder(repo) && !path.isAbsolute(repo)) {
      return false;
    }
    const realRepo = await safeRealpath(repo);
    const candidate = realRepo ?? path.resolve(repo);
    if (isPathWithin(candidate, projectRoot)) {
      return true;
    }
    return this.isWithinAllowedRoots(candidate, allowedRoots);
  }

  private async readJobFile(
    project: JobProject,
    fileName: string,
    allowedRoots: string[],
  ): Promise<JobRecord | null> {
    const jobId = parseJobIdFromFilename(fileName);
    if (!jobId) return null;
    if (fileName.startsWith(".") || fileName.toLowerCase().includes(".tmp")) return null;

    const jsonPath = path.join(project.jobsDir, fileName);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(jsonPath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    if (stat.size <= 0 || stat.size > this.maxJobJsonBytes) {
      return null;
    }

    const realJsonPath = await safeRealpath(jsonPath);
    if (!realJsonPath) return null;
    if (!isPathWithin(realJsonPath, project.root)) return null;
    if (!this.isWithinAllowedRoots(realJsonPath, allowedRoots)) return null;

    let text: string;
    try {
      text = await fs.readFile(realJsonPath, "utf-8");
    } catch {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }

    const eventsPath = path.join(project.jobsDir, `${jobId}.events.jsonl`);
    const record = validateJobJsonObject(raw, {
      jobId,
      projectRoot: project.root,
      projectName: project.name,
      jobsDir: project.jobsDir,
      jsonPath,
      eventsPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      defaultNotifyMode: this.defaultNotifyMode,
    });
    if (!record) return null;

    if (isRecord(raw) && raw.repo !== undefined) {
      if (typeof raw.repo !== "string") return null;
      if (!(await this.isRepoContained(raw.repo, project.root, allowedRoots))) {
        return null;
      }
    }

    // If the event journal already exists, reject a symlinked or escaping file.
    try {
      const eventsStat = await fs.lstat(eventsPath);
      if (eventsStat.isSymbolicLink() || !eventsStat.isFile()) {
        return null;
      }
      const realEventsPath = await safeRealpath(eventsPath);
      if (!realEventsPath) return null;
      if (!isPathWithin(realEventsPath, project.root)) return null;
      if (!isPathWithin(realEventsPath, project.jobsDir)) return null;
      if (!this.isWithinAllowedRoots(realEventsPath, allowedRoots)) return null;
    } catch (error) {
      if (!isNodeErrorWithCode(error, "ENOENT")) return null;
    }
    return record;
  }

  async listJobsInProject(
    project: JobProject,
    allowedRoots?: string[],
  ): Promise<JobRecord[]> {
    const roots = allowedRoots ?? (await this.resolveAllowedRoots());
    const jobsDirReal = await safeRealpath(project.jobsDir);
    if (!jobsDirReal) return [];
    if (!isPathWithin(jobsDirReal, project.root)) return [];
    if (!(await lstatDirectoryNoSymlink(project.jobsDir))) return [];
    if (!this.isWithinAllowedRoots(jobsDirReal, roots)) return [];

    let entries: Dirent[];
    try {
      entries = await fs.readdir(project.jobsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const jobs: JobRecord[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const record = await this.readJobFile(project, entry.name, roots);
      if (record) {
        jobs.push(record);
      }
    }
    jobs.sort((a, b) => a.jobId.localeCompare(b.jobId));
    return jobs;
  }

  async scanJobs(): Promise<JobScanResult> {
    const allowedRoots = await this.resolveAllowedRoots();
    const projects = await this.discoverProjects();
    const jobs: JobRecord[] = [];
    for (const project of projects) {
      const projectJobs = await this.listJobsInProject(project, allowedRoots);
      jobs.push(...projectJobs);
    }
    return { projects, jobs };
  }

  async listJobs(): Promise<JobRecord[]> {
    const { jobs } = await this.scanJobs();
    return jobs;
  }

  private async resolveSafeEventPath(job: JobRecord): Promise<string | null> {
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(job.eventsPath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const realPath = await safeRealpath(job.eventsPath);
    if (!realPath) return null;
    if (!isPathWithin(realPath, job.projectRoot)) return null;
    if (!isPathWithin(realPath, job.jobsDir)) return null;
    const allowedRoots = await this.resolveAllowedRoots();
    if (!this.isWithinAllowedRoots(realPath, allowedRoots)) return null;
    return realPath;
  }

  /** Tail the job's sibling `.events.jsonl` file with bounded, safe reads. */
  async readEvents(
    job: JobRecord,
    cursor: JobStoreCursor,
    options: Omit<JournalReadOptions, "jobId" | "fromOffset" | "lastSeq"> = {},
  ): Promise<JournalReadResult> {
    const safePath = await this.resolveSafeEventPath(job);
    if (!safePath) {
      return {
        events: [],
        nextOffset: Math.max(0, cursor.eventOffset),
        resetDetected: false,
        partialTailBytes: 0,
        corruptLines: 0,
        duplicateEvents: 0,
        skippedUnsupported: 0,
        fileMissing: true,
        fileSize: 0,
        fileId: undefined,
      };
    }
    return readJournalEvents(safePath, {
      jobId: job.jobId,
      fromOffset: cursor.eventOffset,
      lastSeq: cursor.lastSeq,
      maxLineBytes: options.maxLineBytes ?? this.maxEventLineBytes,
      maxReadBytes:
        options.maxReadBytes ??
        this.maxReadBytes ??
        MAX_JOURNAL_READ_BYTES,
    });
  }
}

export function jobStateKey(projectRoot: string, jobId: string): string {
  return `${projectRoot}|${jobId}`;
}

export function getJobStateFilePath(appHome?: string): string {
  const home = appHome ?? getRuntimePaths().appHome;
  return path.join(home, JOB_STATES_FILE_NAME);
}
