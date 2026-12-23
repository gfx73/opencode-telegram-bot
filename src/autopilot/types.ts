/**
 * Autopilot job journal schema constants and shared TypeScript types.
 *
 * The schema/version numbers live only here so the runner contract
 * (`JOB_JOURNAL.md`, schema v1) has a single TypeScript source of truth.
 */

export const JOURNAL_SCHEMA = 1;
export const SUPPORTED_JOURNAL_SCHEMAS: readonly number[] = [1];

export const NOTIFY_MODES = ["full", "compact", "slim", "off"] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];
export const DEFAULT_NOTIFY_MODE: NotifyMode = "full";

export const DEFAULT_HEARTBEAT_SECONDS = 45;
export const DEFAULT_POLL_MS = 1000;
export const MIN_POLL_MS = 250;
export const MAX_POLL_MS = 5000;
export const DEFAULT_CATCHUP_MINUTES = 60;
export const DEFAULT_STATE_PRUNE_DAYS = 14;
export const DEFAULT_PROJECT_SCAN_DEPTH = 2;
export const DEFAULT_MERGE_TIMEOUT_MINUTES = 25;
export const DEFAULT_MERGE_POLL_SECONDS = 15;
export const DEFAULT_FINAL_SYNTHESIS_GRACE_MS = 5000;
export const DEFAULT_MAX_CONCURRENT_JOBS = 3;

export const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_JOB_ID_LENGTH = 160;

export const MAX_JOB_JSON_BYTES = 1024 * 1024;
export const MAX_EVENT_LINE_BYTES = 64 * 1024;
export const MAX_JOURNAL_READ_BYTES = 512 * 1024;

export const MAX_TEXT_CHARS = 4096;
/** Headroom for Telegram plain text payloads. */
export const PLAIN_TEXT_BUDGET = 3800;
export const TEXT_EVENT_MAX_LENGTH = 3896;
export const MAX_TOOL_LINE_LENGTH = 160;
export const MAX_LOG_LINES = 3;
export const MAX_LOG_LINE_LENGTH = 160;
export const FINAL_ANSWER_MAX_LENGTH = 4096;
export const MAX_FINAL_SUMMARY_LENGTH = 600;
export const MAX_FINAL_ERROR_LENGTH = 400;
export const MAX_FINAL_URL_LENGTH = 500;
export const MAX_HEADER_LINE_LENGTH = 100;
export const MAX_TOOL_GROUP_CHARS = MAX_TEXT_CHARS;

export const JOB_STATES_FILE_NAME = "autopilot-jobs-state.json";
export const JOB_STATES_SCHEMA = 1;

export const ACTIVE_JOB_STATUSES = new Set([
  "queued",
  "pending",
  "starting",
  "running",
  "detached",
  "in_progress",
]);

export const TERMINAL_JOB_STATUSES = new Set([
  "changed",
  "noop",
  "blocked",
  "failed",
  "timeout",
  "timed_out",
  "dry_run",
  "dry-run",
  "issue_created",
  "completed",
  "complete",
  "success",
  "succeeded",
  "cancelled",
  "canceled",
  "error",
]);

export type JobStatus = string;

export interface JobJson {
  schema?: number | undefined;
  job_id?: string | undefined;
  repo?: string | undefined;
  kind?: string | undefined;
  status?: string | undefined;
  phase?: string | undefined;
  notify?: string | undefined;
  elapsed_seconds?: number | undefined;
  url?: string | undefined;
  branch?: string | undefined;
  worktree?: string | undefined;
  final_answer?: string | undefined;
  journal_final_written?: boolean | undefined;
  final_seq?: number | undefined;
  message?: string | undefined;
  report?: string | undefined;
  events_file?: string | undefined;
  session_id?: string | undefined;
  instructions?: string | undefined;
  last_action?: string | undefined;
  detail?: string | undefined;
  step?: number | undefined;
  created_at?: string | undefined;
  created_ts?: number | undefined;
  started_at?: string | undefined;
  started_ts?: number | undefined;
  finished_at?: string | undefined;
  updated_at?: string | undefined;
  issue_number?: number | string | undefined;
  base_ref?: string | undefined;
  pid?: number | undefined;
  [key: string]: unknown;
}

export interface JobEventData {
  [key: string]: unknown;
}

export interface JobJournalEvent {
  schema: number;
  seq: number;
  id: string;
  time: string;
  ts: number;
  job_id: string;
  kind: string;
  data: JobEventData;
  session_id?: string | undefined;
  subagent_id?: string | undefined;
  phase?: string | undefined;
  status?: string | undefined;
  elapsed_seconds?: number | undefined;
  detail?: string | undefined;
  action?: string | undefined;
  url?: string | undefined;
}

export interface JobProject {
  /** Canonical real path of the project root. */
  root: string;
  name: string;
  jobsDir: string;
}

export interface JobRecord {
  projectRoot: string;
  projectName: string;
  jobsDir: string;
  jobId: string;
  jsonPath: string;
  eventsPath: string;
  data: JobJson;
  notify: NotifyMode;
  status: string;
  phase: string;
  repo: string;
  sessionId: string | undefined;
  finalAnswer: string | undefined;
  journalFinalWritten: boolean;
  finalSeq: number | undefined;
  elapsedSeconds: number | undefined;
  url: string | undefined;
  branch: string | undefined;
  worktree: string | undefined;
  report: string | undefined;
  instructions: string | undefined;
  message: string | undefined;
  mtimeMs: number;
  size: number;
}

export interface AutopilotMergeConfig {
  timeoutMinutes: number;
  pollSeconds: number;
  confirmation: boolean;
}

export interface AutopilotConfig {
  /** True only when monitoring is enabled and at least one project root is configured. */
  enabled: boolean;
  projectRoots: string[];
  scanDepth: number;
  defaultNotifyMode: NotifyMode;
  heartbeatSeconds: number;
  pollIntervalMs: number;
  catchupMinutes: number;
  statePruneDays: number;
  merge: AutopilotMergeConfig;
}

export interface PersistedBlockState {
  kind: "text" | "reasoning";
  blockId: string;
  streamKey: string;
  text: string;
  messageKey: string;
  ended: boolean;
  plainFallback?: boolean | undefined;
}

export interface PersistedToolGroupState {
  streamKey: string;
  messageKey: string;
  entries: Array<{ key: string; line: string }>;
  state: "running" | "completed" | "error" | string;
  open: boolean;
}

export interface PersistedSubagentState {
  subagentId: string;
  label: string;
  description: string;
  agent: string | undefined;
  model: string | undefined;
  parentSessionId: string | undefined;
  rootSessionId: string | undefined;
  depth: number | undefined;
  status: "running" | "completed" | "error" | "interrupted";
  error: string | undefined;
  elapsedSeconds: number | undefined;
}

export interface PersistedJobRenderState {
  blocks: Record<string, PersistedBlockState>;
  activeBlockByStream: Record<string, string>;
  toolGroups: Record<string, PersistedToolGroupState>;
  activeToolStreamKey: string | null;
  subagents: Record<string, PersistedSubagentState>;
  lastRootText: string;
  lastActivityTs: number;
  startedAtMs: number | undefined;
  lastError?: string | undefined;
}

export interface JobFinalData {
  status?: string | undefined;
  phase?: string | undefined;
  elapsed_seconds?: number | undefined;
  summary?: string | undefined;
  answer?: string | undefined;
  url?: string | undefined;
  error?: string | undefined;
  log_lines?: string[] | undefined;
  branch?: string | undefined;
  worktree?: string | undefined;
  report?: string | undefined;
  issue_number?: number | string | undefined;
  session_id?: string | undefined;
}

export interface JobDeliveryState {
  lastSeq: number;
  eventOffset: number;
  messageIds: Record<string, number>;
  sentHashes: Record<string, string>;
  finalDelivered: boolean;
  finalMessageId: number | null;
  synthesizedFinal: boolean;
  inflight: boolean;
  createdTs: number;
  updatedTs: number;
  notify: NotifyMode;
  ignored?: boolean | undefined;
  finalPending?: boolean | undefined;
  pendingFinalData?: JobFinalData | undefined;
  pendingFinalSynthesized?: boolean | undefined;
  eventFileId?: string | undefined;
  renderState?: PersistedJobRenderState | undefined;
}

export interface JobStateFile {
  schema: number;
  jobs: Record<string, JobDeliveryState>;
}

export function isTerminalJobStatus(status: unknown): boolean {
  if (typeof status !== "string") {
    return false;
  }
  const normalized = status.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (ACTIVE_JOB_STATUSES.has(normalized)) {
    return false;
  }
  return TERMINAL_JOB_STATUSES.has(normalized) || !ACTIVE_JOB_STATUSES.has(normalized);
}
