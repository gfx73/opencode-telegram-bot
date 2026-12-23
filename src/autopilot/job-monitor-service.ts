/**
 * Watches configured project roots for Autopilot job journals and drives the
 * per-job renderer with serialized Telegram operations.
 */
import { realpathSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { logger } from "../utils/logger.js";
import {
  DEFAULT_FINAL_SYNTHESIS_GRACE_MS,
  DEFAULT_MAX_CONCURRENT_JOBS,
  isTerminalJobStatus,
  type AutopilotConfig,
  type JobDeliveryState,
  type JobJournalEvent,
  type JobProject,
  type JobRecord,
  type NotifyMode,
} from "./types.js";
import {
  AutopilotJobsStateStore,
  JobStore,
  jobStateKey,
  type JobScanResult,
} from "./job-store.js";
import { resolveJobNotifyMode } from "./sanitize.js";
import {
  JobRenderer,
  type JobRendererApi,
} from "./job-renderer.js";
import {
  registerAutopilotJobSessionsFromEvent,
  registerAutopilotJobSessionsFromJob,
} from "./job-session-registry.js";

const JOB_STATE_WRITE_DEBOUNCE_MS = 500;
const WATCH_DEBOUNCE_MS = 250;
const MAX_REPLAY_CHUNKS = 100;

export interface JobMonitorFilters {
  /** Project names, basenames, or absolute roots accepted by this monitor. */
  projects?: readonly string[] | undefined;
  /** Only deliver when this matches the monitor's target chat id. */
  chatId?: number | undefined;
  /** Only process jobs whose effective notification preset is listed. */
  modes?: readonly NotifyMode[] | undefined;
}

export interface JobMonitorServiceOptions {
  config: AutopilotConfig;
  api?: JobRendererApi | undefined;
  chatId?: number | undefined;
  stateStore?: AutopilotJobsStateStore | undefined;
  jobStore?: JobStore | undefined;
  filters?: JobMonitorFilters | undefined;
  now?: (() => number) | undefined;
  heartbeatSeconds?: number | undefined;
  catchupMinutes?: number | undefined;
  pollIntervalMs?: number | undefined;
  synthesisGraceMs?: number | undefined;
  maxConcurrentJobs?: number | undefined;
  retryFallbackDelayMs?: number | undefined;
  maxRetries?: number | undefined;
  secrets?: readonly string[] | undefined;
  watchEnabled?: boolean | undefined;
  /** Global kill switch from `/settings`; per-job `notify` still applies when enabled. */
  isNotificationsSuppressed?: (() => boolean) | undefined;
}

interface ReadAllResult {
  events: JobJournalEvent[];
  nextOffset: number;
  lastSeq: number;
  resetDetected: boolean;
  fileId: string | undefined;
  fileMissing: boolean;
  fileSize: number;
}

function errorName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  return "Error";
}

function timestampToMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function getJobStartedAtMs(job: JobRecord): number | undefined {
  const data = job.data;
  return (
    timestampToMs(data.started_ts) ??
    timestampToMs(data.created_ts) ??
    timestampToMs(data.started_at) ??
    timestampToMs(data.created_at)
  );
}

export function getJobFinishedAtMs(job: JobRecord): number {
  const data = job.data;
  return (
    timestampToMs(data.finished_at) ??
    timestampToMs(data.updated_at) ??
    job.mtimeMs
  );
}

function newDeliveryState(nowMs: number, notify: NotifyMode): JobDeliveryState {
  const nowSeconds = nowMs / 1000;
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

function normalizeProjectFilterEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return "";
  try {
    return realpathSync(trimmed);
  } catch {
    try {
      return path.resolve(trimmed);
    } catch {
      return trimmed;
    }
  }
}

function isSamePath(a: string, b: string): boolean {
  const left = process.platform === "win32" ? a.toLowerCase() : a;
  const right = process.platform === "win32" ? b.toLowerCase() : b;
  return left === right;
}

export class JobMonitorService {
  readonly config: AutopilotConfig;

  private readonly jobStore: JobStore;
  private readonly stateStore: AutopilotJobsStateStore;
  private readonly now: () => number;
  private readonly heartbeatSeconds: number;
  private readonly catchupMinutes: number;
  private readonly pollIntervalMs: number;
  private readonly synthesisGraceMs: number;
  private readonly maxConcurrentJobs: number;
  private readonly retryFallbackDelayMs: number | undefined;
  private readonly maxRetries: number | undefined;
  private readonly secrets: readonly string[] | undefined;
  private readonly watchEnabled: boolean;
  private readonly isNotificationsSuppressed: (() => boolean) | undefined;

  private api: JobRendererApi | undefined;
  private chatId: number | undefined;
  private filters: JobMonitorFilters | undefined;
  private initialized = false;
  private stopped = false;
  private timersStarted = false;
  private startedAtMs: number | undefined;
  private stateDirty = false;
  private stateDirtyTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly renderers = new Map<string, JobRenderer>();
  private readonly jobQueues = new Map<string, Promise<void>>();
  private activeSlots = 0;
  private readonly slotWaiters: Array<() => void> = [];

  constructor(options: JobMonitorServiceOptions) {
    this.config = options.config;
    const now = options.now ?? (() => Date.now());
    this.now = now;
    this.api = options.api;
    this.chatId = options.chatId;
    this.filters = options.filters;
    this.heartbeatSeconds = Math.max(
      0.001,
      options.heartbeatSeconds ?? options.config.heartbeatSeconds,
    );
    this.catchupMinutes = Math.max(
      0,
      options.catchupMinutes ?? options.config.catchupMinutes,
    );
    this.pollIntervalMs = Math.max(
      250,
      Math.min(5000, Math.floor(options.pollIntervalMs ?? options.config.pollIntervalMs)),
    );
    this.synthesisGraceMs = Math.max(0, options.synthesisGraceMs ?? DEFAULT_FINAL_SYNTHESIS_GRACE_MS);
    this.maxConcurrentJobs = Math.max(
      1,
      Math.floor(options.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS),
    );
    this.retryFallbackDelayMs = options.retryFallbackDelayMs;
    this.maxRetries = options.maxRetries;
    this.secrets = options.secrets;
    this.watchEnabled = options.watchEnabled !== false;
    this.isNotificationsSuppressed = options.isNotificationsSuppressed;
    this.jobStore =
      options.jobStore ??
      new JobStore({
        config: options.config,
        secrets: options.secrets,
      });
    this.stateStore =
      options.stateStore ??
      new AutopilotJobsStateStore({
        pruneDays: options.config.statePruneDays,
        now,
      });
  }

  setTelegramContext(api: JobRendererApi, chatId: number): void {
    this.api = api;
    this.chatId = chatId;
  }

  setFilters(filters: JobMonitorFilters | undefined): void {
    this.filters = filters;
  }

  private markStateDirty(): void {
    this.stateDirty = true;
    if (this.stopped) return;
    if (this.stateDirtyTimer) return;
    this.stateDirtyTimer = setTimeout(() => {
      this.stateDirtyTimer = null;
      void this.flushState().catch((error) => {
        logger.warn(
          `[AutopilotJobMonitor] Failed to flush job state: ${errorName(error)}`,
        );
      });
    }, JOB_STATE_WRITE_DEBOUNCE_MS);
    this.stateDirtyTimer.unref?.();
  }

  async flushState(force = false): Promise<void> {
    if (this.stateDirtyTimer) {
      clearTimeout(this.stateDirtyTimer);
      this.stateDirtyTimer = null;
    }
    if (!this.stateDirty && !force) {
      return;
    }
    this.stateDirty = false;
    await this.stateStore.persist();
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.stateStore.load();
    const nowMs = this.now();
    if (this.startedAtMs === undefined) {
      this.startedAtMs = nowMs;
    }
    const removed = this.stateStore.prune(nowMs);
    if (removed.length > 0) {
      for (const key of removed) {
        this.renderers.delete(key);
      }
      this.markStateDirty();
    }
    this.initialized = true;
  }

  private matchesFilters(job: JobRecord, mode: NotifyMode): boolean {
    const filters = this.filters;
    if (!filters) return true;
    if (filters.chatId !== undefined) {
      if (typeof this.chatId !== "number" || filters.chatId !== this.chatId) {
        return false;
      }
    }
    if (filters.projects && filters.projects.length > 0) {
      const wanted = filters.projects.map((entry) => entry.trim()).filter(Boolean);
      const root = path.resolve(job.projectRoot);
      const base = path.basename(job.projectRoot);
      const matched = wanted.some((entry) => {
        if (entry === job.projectName || entry === base) return true;
        const resolved = normalizeProjectFilterEntry(entry);
        return isSamePath(resolved, root);
      });
      if (!matched) return false;
    }
    if (filters.modes && filters.modes.length > 0 && !filters.modes.includes(mode)) {
      return false;
    }
    return true;
  }

  private createRenderer(
    job: JobRecord,
    entry: JobDeliveryState,
    mode: NotifyMode,
    silentReplay: boolean,
  ): JobRenderer {
    const key = jobStateKey(job.projectRoot, job.jobId);
    const renderer = new JobRenderer({
      api: this.api as JobRendererApi,
      chatId: this.chatId as number,
      projectRoot: job.projectRoot,
      projectName: job.projectName,
      jobId: job.jobId,
      mode,
      state: entry,
      finalAnswer: job.finalAnswer,
      secrets: this.secrets,
      now: this.now,
      heartbeatSeconds: this.heartbeatSeconds,
      startedAtMs: getJobStartedAtMs(job),
      onStateChange: () => {
        this.markStateDirty();
      },
      silentReplay,
      retryFallbackDelayMs: this.retryFallbackDelayMs,
      maxRetries: this.maxRetries,
    });
    this.renderers.set(key, renderer);
    return renderer;
  }

  private async readAllEvents(
    job: JobRecord,
    fromOffset: number,
    lastSeq: number,
  ): Promise<ReadAllResult> {
    const events: JobJournalEvent[] = [];
    let offset = Math.max(0, fromOffset);
    let seq = Math.max(0, lastSeq);
    let resetDetected = false;
    let fileId: string | undefined;
    let fileMissing = false;
    let fileSize = 0;

    for (let iteration = 0; iteration < MAX_REPLAY_CHUNKS; iteration += 1) {
      const result = await this.jobStore.readEvents(job, { eventOffset: offset, lastSeq: seq });
      if (result.fileMissing) {
        if (iteration === 0) fileMissing = true;
        break;
      }
      fileSize = result.fileSize;
      fileId = result.fileId ?? fileId;
      if (result.resetDetected) {
        resetDetected = true;
        events.length = 0;
        seq = 0;
        offset = 0;
      }
      const previousOffset = offset;
      const previousSeq = seq;
      for (const event of result.events) {
        events.push(event);
        if (event.seq > seq) {
          seq = event.seq;
        }
      }
      offset = result.nextOffset;
      if (offset >= result.fileSize) {
        break;
      }
      if (offset === previousOffset && seq === previousSeq && result.events.length === 0) {
        break;
      }
      if (result.events.length === 0 && offset <= previousOffset) {
        break;
      }
    }

    return {
      events,
      nextOffset: offset,
      lastSeq: seq,
      resetDetected,
      fileId,
      fileMissing,
      fileSize,
    };
  }

  private shouldDeliverCatchUp(finishedAtMs: number, nowMs: number): boolean {
    const startedAt = this.startedAtMs ?? nowMs;
    if (finishedAtMs >= startedAt) {
      return true;
    }
    const catchupMs = this.catchupMinutes * 60 * 1000;
    if (catchupMs <= 0) {
      return false;
    }
    return nowMs - finishedAtMs <= catchupMs;
  }

  private async processNewJob(
    job: JobRecord,
    entry: JobDeliveryState,
    mode: NotifyMode,
    nowMs: number,
  ): Promise<void> {
    const key = jobStateKey(job.projectRoot, job.jobId);
    const renderer = this.createRenderer(job, entry, mode, true);
    const read = await this.readAllEvents(job, 0, 0);
    for (const event of read.events) {
      registerAutopilotJobSessionsFromEvent(event);
      await renderer.applyEvent(event, nowMs);
    }
    entry.lastSeq = read.lastSeq;
    entry.eventOffset = read.nextOffset;
    entry.eventFileId = read.fileId;
    entry.updatedTs = this.now() / 1000;
    this.markStateDirty();

    const terminal = isTerminalJobStatus(job.status);
    if (mode === "off") {
      if (terminal || renderer.isFinished()) {
        if (!renderer.isFinished()) {
          renderer.ignorePendingFinal();
        }
        entry.ignored = true;
        entry.finalPending = false;
        delete entry.pendingFinalData;
        delete entry.pendingFinalSynthesized;
      }
      this.renderers.delete(key);
      return;
    }

    if (terminal || renderer.hasPendingFinal()) {
      if (terminal && !renderer.hasPendingFinal()) {
        // A terminal job without a final event waits for a quiet grace period
        // before synthesizing its final from job JSON.
        if (nowMs - job.mtimeMs < this.synthesisGraceMs) {
          this.renderers.delete(key);
          return;
        }
      }
      const finishedAtMs = getJobFinishedAtMs(job);
      if (!this.shouldDeliverCatchUp(finishedAtMs, nowMs)) {
        renderer.ignorePendingFinal();
        entry.ignored = true;
        this.renderers.delete(key);
        return;
      }
      if (!renderer.hasPendingFinal()) {
        await renderer.queueSynthesizedFinal(job, nowMs);
      }
      renderer.setSilentReplay(false);
      if (renderer.hasPendingFinal()) {
        await renderer.deliverPendingFinal(nowMs);
      }
      if (entry.finalDelivered) {
        this.renderers.delete(key);
      }
      return;
    }

    await renderer.sendActiveSnapshots(nowMs);
    if (!renderer.isFinished()) {
      await renderer.tick(nowMs);
    }
  }

  private async processExistingJob(
    job: JobRecord,
    entry: JobDeliveryState,
    mode: NotifyMode,
    nowMs: number,
  ): Promise<void> {
    const key = jobStateKey(job.projectRoot, job.jobId);
    let renderer = this.renderers.get(key);
    if (renderer && renderer.mode !== mode) {
      this.renderers.delete(key);
      renderer = undefined;
    }

    if (!renderer) {
      if (entry.lastSeq > 0 && !entry.renderState) {
        // Legacy state without persisted renderer details: rebuild block text
        // silently by replaying up to the saved cursor, then continue live.
        renderer = this.createRenderer(job, entry, mode, true);
        const replay = await this.readAllEvents(job, 0, 0);
        for (const event of replay.events) {
          if (event.seq > entry.lastSeq) continue;
          registerAutopilotJobSessionsFromEvent(event);
          await renderer.applyEvent(event, nowMs);
        }
        renderer.setSilentReplay(false);
      } else {
        renderer = this.createRenderer(job, entry, mode, false);
      }
    }

    if (entry.finalPending && renderer.hasPendingFinal()) {
      const delivered = await renderer.deliverPendingFinal(nowMs);
      entry.updatedTs = this.now() / 1000;
      this.markStateDirty();
      if (delivered && entry.finalDelivered) {
        this.renderers.delete(key);
      }
      return;
    }

    let read = await this.readAllEvents(job, entry.eventOffset, entry.lastSeq);
    const fileIdChanged =
      Boolean(entry.eventFileId) &&
      Boolean(read.fileId) &&
      entry.eventFileId !== read.fileId &&
      entry.eventOffset > 0;

    const reset = read.resetDetected || fileIdChanged;
    if (fileIdChanged && !read.resetDetected) {
      read = await this.readAllEvents(job, 0, 0);
    }
    if (reset) {
      entry.eventOffset = 0;
      entry.lastSeq = 0;
      entry.eventFileId = read.fileId;
      delete entry.renderState;
      this.renderers.delete(key);
      renderer = this.createRenderer(job, entry, mode, false);
    }

    for (const event of read.events) {
      registerAutopilotJobSessionsFromEvent(event);
      await renderer.applyEvent(event, nowMs);
    }

    if (
      reset ||
      read.events.length > 0 ||
      read.nextOffset !== entry.eventOffset ||
      read.lastSeq !== entry.lastSeq
    ) {
      entry.lastSeq = Math.max(entry.lastSeq, read.lastSeq);
      entry.eventOffset = read.nextOffset;
      entry.eventFileId = read.fileId ?? entry.eventFileId;
      entry.updatedTs = this.now() / 1000;
      this.markStateDirty();
    }

    if (entry.finalDelivered) {
      this.renderers.delete(key);
      return;
    }
    if (entry.finalPending) {
      return;
    }

    if (isTerminalJobStatus(job.status) && !renderer.isFinished()) {
      if (nowMs - job.mtimeMs >= this.synthesisGraceMs) {
        const delivered = await renderer.queueSynthesizedFinal(job, nowMs);
        entry.updatedTs = this.now() / 1000;
        this.markStateDirty();
        if (delivered) {
          this.renderers.delete(key);
          return;
        }
        if (entry.finalPending) {
          return;
        }
      }
    }

    if (!renderer.isFinished()) {
      await renderer.tick(nowMs);
    }
  }

  private async processJob(job: JobRecord, nowMs: number): Promise<void> {
    const key = jobStateKey(job.projectRoot, job.jobId);
    const mode = resolveJobNotifyMode(job.data.notify, this.config.defaultNotifyMode);
    if (!this.matchesFilters(job, mode)) {
      return;
    }
    registerAutopilotJobSessionsFromJob(job);
    if (this.isNotificationsSuppressed?.() === true) {
      // Global `/settings` switch: keep scanning/session suppression but pause
      // all Telegram delivery. Per-job `notify: off` is still handled below.
      return;
    }

    let entry = this.stateStore.getEntry(key);
    const isNew = entry === undefined;
    if (!entry) {
      entry = newDeliveryState(nowMs, mode);
      this.stateStore.setEntry(key, entry);
      this.markStateDirty();
    } else if (entry.notify !== mode) {
      entry.notify = mode;
      this.markStateDirty();
    }
    if (entry.finalDelivered || entry.ignored === true) {
      return;
    }

    if (isNew) {
      await this.processNewJob(job, entry, mode, nowMs);
    } else {
      await this.processExistingJob(job, entry, mode, nowMs);
    }
    entry.updatedTs = this.now() / 1000;
    this.markStateDirty();
  }

  private async acquireSlot(): Promise<void> {
    while (this.activeSlots >= this.maxConcurrentJobs) {
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve);
      });
    }
    this.activeSlots += 1;
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    const next = this.slotWaiters.shift();
    next?.();
  }

  private enqueueJob(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.jobQueues.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(task)
      .catch((error) => {
        logger.warn(
          `[AutopilotJobMonitor] Job queue failed: ${errorName(error)}`,
        );
      });
    this.jobQueues.set(key, next);
    void next.finally(() => {
      if (this.jobQueues.get(key) === next) {
        this.jobQueues.delete(key);
      }
    }).catch(() => {});
    return next;
  }

  private closeStaleWatchers(activeDirs: Set<string>): void {
    for (const [dir, watcher] of this.watchers) {
      if (!activeDirs.has(dir)) {
        try {
          watcher.close();
        } catch {
          // Best-effort close.
        }
        this.watchers.delete(dir);
      }
    }
  }

  private refreshWatchers(projects: JobProject[]): void {
    if (!this.watchEnabled || !this.timersStarted || this.stopped) {
      return;
    }
    const activeDirs = new Set<string>();
    for (const project of projects) {
      const dir = project.jobsDir;
      activeDirs.add(dir);
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, () => {
          this.scheduleWatchTick();
        });
        watcher.on("error", () => {
          // Directory may disappear or be replaced; reconcile polling recovers.
        });
        this.watchers.set(dir, watcher);
      } catch {
        // Directory might not exist yet; the next tick retries.
      }
    }
    this.closeStaleWatchers(activeDirs);
  }

  private scheduleWatchTick(): void {
    if (this.stopped || this.watchDebounceTimer) return;
    this.watchDebounceTimer = setTimeout(() => {
      this.watchDebounceTimer = null;
      void this.tick().catch((error) => {
        logger.warn(
          `[AutopilotJobMonitor] Watch-triggered tick failed: ${errorName(error)}`,
        );
      });
    }, WATCH_DEBOUNCE_MS);
    this.watchDebounceTimer.unref?.();
  }

  private startTimers(): void {
    if (this.timersStarted) return;
    this.timersStarted = true;
    this.pollTimer = setInterval(() => {
      void this.tick().catch((error) => {
        logger.warn(
          `[AutopilotJobMonitor] Poll tick failed: ${errorName(error)}`,
        );
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopTimers(): void {
    this.timersStarted = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Best-effort close.
      }
    }
    this.watchers.clear();
  }

  async start(api?: JobRendererApi, chatId?: number): Promise<void> {
    if (api) this.api = api;
    if (typeof chatId === "number") this.chatId = chatId;
    this.stopped = false;
    await this.ensureInitialized();
    if (!this.api || typeof this.chatId !== "number" || !Number.isFinite(this.chatId)) {
      logger.debug("[AutopilotJobMonitor] Telegram context is not ready; monitor idle");
      return;
    }
    this.startTimers();
    await this.tick().catch((error) => {
      logger.warn(`[AutopilotJobMonitor] Initial tick failed: ${errorName(error)}`);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopTimers();
    await Promise.allSettled([...this.jobQueues.values()]);
    await this.flushState();
    this.renderers.clear();
  }

  async tick(): Promise<void> {
    await this.ensureInitialized();
    if (!this.api || typeof this.chatId !== "number" || !Number.isFinite(this.chatId)) {
      return;
    }
    const nowMs = this.now();
    if (this.startedAtMs === undefined) {
      this.startedAtMs = nowMs;
    }

    const removed = this.stateStore.prune(nowMs);
    if (removed.length > 0) {
      for (const key of removed) {
        this.renderers.delete(key);
      }
      this.markStateDirty();
    }

    let scan: JobScanResult;
    try {
      scan = await this.jobStore.scanJobs();
    } catch (error) {
      logger.warn(`[AutopilotJobMonitor] Project scan failed: ${errorName(error)}`);
      return;
    }
    this.refreshWatchers(scan.projects);

    const uniqueJobs = new Map<string, JobRecord>();
    for (const job of scan.jobs) {
      uniqueJobs.set(jobStateKey(job.projectRoot, job.jobId), job);
    }

    const tasks: Promise<void>[] = [];
    for (const [key, job] of uniqueJobs) {
      tasks.push(
        this.enqueueJob(key, async () => {
          await this.acquireSlot();
          try {
            await this.processJob(job, nowMs);
          } finally {
            this.releaseSlot();
          }
        }),
      );
    }
    await Promise.allSettled(tasks);
    await this.flushState();
  }

  /** Expose the underlying store for M3 commands and tests. */
  getJobStore(): JobStore {
    return this.jobStore;
  }

  getStateStore(): AutopilotJobsStateStore {
    return this.stateStore;
  }
}
