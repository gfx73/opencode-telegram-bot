/**
 * Parsing, lookup, formatting, and callback helpers for the M3a Autopilot
 * read/UX commands (`/jobs`, `/job`, status active count).
 *
 * All job data is treated as untrusted input: every displayed field goes
 * through `sanitizeText`, is truncated to a bounded length, and paths are only
 * shown relative to the project root when they stay inside it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { InlineKeyboard } from "grammy";
import { t } from "../i18n/index.js";
import {
  formatElapsed,
  phaseEmoji,
  phaseLabel,
  sanitizeText,
  shortTitle,
} from "./sanitize.js";
import { isPathWithin } from "./job-store.js";
import {
  ACTIVE_JOB_STATUSES,
  DEFAULT_NOTIFY_MODE,
  MAX_FINAL_ERROR_LENGTH,
  MAX_FINAL_SUMMARY_LENGTH,
  MAX_FINAL_URL_LENGTH,
  PLAIN_TEXT_BUDGET,
  type JobJson,
  type JobRecord,
} from "./types.js";

export const JOBS_PAGE_SIZE = 10;
export const AUTOPILOT_CALLBACK_PREFIX = "autopilot:";
export const AUTOPILOT_JOB_DETAIL_PREFIX = "autopilot:job:";
export const AUTOPILOT_JOBS_PAGE_PREFIX = "autopilot:jobs:page:";
export const AUTOPILOT_JOBS_REFRESH_PREFIX = "autopilot:jobs:refresh:";

export type JobsScope = "current" | "all";

export interface ParsedJobsArgs {
  scope: JobsScope;
  page: number;
}

export interface ParsedJobsArgsError {
  error: "usage";
}

export interface JobsViewOptions {
  scope: JobsScope;
  page: number;
  projectName?: string | undefined;
  nowMs?: number | undefined;
}

export interface JobsView {
  text: string;
  keyboard: InlineKeyboard;
  page: number;
  totalPages: number;
  totalJobs: number;
}

export interface JobLookupResult {
  kind: "exact" | "unique" | "ambiguous" | "not_found";
  job?: JobRecord | undefined;
  matches: JobRecord[];
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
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

/** Extract the trimmed argument text after a `/command[@bot]` token. */
export function parseCommandArguments(rawText: string | undefined, commandName: string): string {
  if (!rawText) return "";
  const trimmed = rawText.trim();
  const match = trimmed.match(/^\/([A-Za-z0-9_]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return "";
  if ((match[1] ?? "").toLowerCase() !== commandName.toLowerCase()) return "";
  return (match[2] ?? "").trim();
}

export function parseJobsCommandArgs(args: string): ParsedJobsArgs | ParsedJobsArgsError {
  const tokens = args
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  let scope: JobsScope = "current";
  let sawAll = false;
  let page = 1;
  let sawPage = false;

  for (const token of tokens) {
    if (token.toLowerCase() === "all" && !sawAll) {
      scope = "all";
      sawAll = true;
      continue;
    }
    if (/^\d+$/.test(token) && !sawPage) {
      const parsed = Number.parseInt(token, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        page = parsed;
        sawPage = true;
        continue;
      }
    }
    return { error: "usage" };
  }

  return { scope, page };
}

export function parseJobIdArgument(args: string): string | null {
  const trimmed = args.trim();
  if (!trimmed) return null;
  const token = trimmed.split(/\s+/)[0];
  return token && token.length > 0 ? token : null;
}

export function jobLookupHash(projectRoot: string, jobId: string): string {
  return createHash("sha256")
    .update(`${projectRoot}\u0000${jobId}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function jobDetailCallbackData(job: JobRecord): string {
  return `${AUTOPILOT_JOB_DETAIL_PREFIX}${jobLookupHash(job.projectRoot, job.jobId)}`;
}

export function jobsPageCallbackData(
  scope: JobsScope,
  page: number,
  refresh = false,
): string {
  const prefix = refresh ? AUTOPILOT_JOBS_REFRESH_PREFIX : AUTOPILOT_JOBS_PAGE_PREFIX;
  return `${prefix}${scope}:${page}`;
}

export function isSafeJobUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizeText(raw, { maxLength: MAX_FINAL_URL_LENGTH });
  if (!cleaned || !/^https?:\/\//i.test(cleaned) || /[\s\x00-\x1f]/.test(cleaned)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return cleaned;
  } catch {
    return null;
  }
}

export function isActiveJobStatus(status: unknown): boolean {
  if (typeof status !== "string") return false;
  return ACTIVE_JOB_STATUSES.has(status.trim().toLowerCase());
}

export function countActiveJobs(jobs: readonly JobRecord[]): number {
  return jobs.filter((job) => isActiveJobStatus(job.status)).length;
}

export function getJobElapsedSeconds(job: JobRecord, nowMs: number = Date.now()): number | undefined {
  if (typeof job.elapsedSeconds === "number" && Number.isFinite(job.elapsedSeconds)) {
    return Math.max(0, job.elapsedSeconds);
  }
  const data = job.data;
  const startedMs =
    timestampToMs(data.started_ts) ??
    timestampToMs(data.created_ts) ??
    timestampToMs(data.started_at) ??
    timestampToMs(data.created_at);
  if (startedMs === undefined) return undefined;
  const endMs = isActiveJobStatus(job.status)
    ? nowMs
    : (timestampToMs(data.finished_at) ?? timestampToMs(data.updated_at) ?? job.mtimeMs);
  return Math.max(0, (endMs - startedMs) / 1000);
}

export function getJobTitleSource(job: JobRecord): string {
  const data = job.data;
  return (
    job.instructions ??
    stringField(data.title) ??
    job.message ??
    stringField(data.last_action) ??
    stringField(data.detail) ??
    "Autopilot task"
  );
}

function isFailureStatus(status: string): boolean {
  return ["failed", "error", "timeout", "timed_out"].includes(status.trim().toLowerCase());
}

function getJobSummaryAndError(job: JobRecord): {
  summary: string | undefined;
  error: string | undefined;
} {
  const data = job.data;
  const declaredSummary = stringField(data.summary);
  const declaredError = stringField(data.error);
  const failed = isFailureStatus(job.status);
  const error = declaredError ?? (failed ? job.message : undefined);
  const summary =
    declaredSummary ??
    (failed
      ? undefined
      : (job.message ?? job.finalAnswer));
  return { summary, error };
}

export function sortJobsRecent(jobs: readonly JobRecord[]): JobRecord[] {
  return [...jobs].sort((left, right) => {
    const timeDiff = right.mtimeMs - left.mtimeMs;
    if (timeDiff !== 0) return timeDiff;
    const idDiff = left.jobId.localeCompare(right.jobId);
    if (idDiff !== 0) return idDiff;
    return left.projectRoot.localeCompare(right.projectRoot);
  });
}

async function canonicalPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function filterJobsForProject(
  jobs: readonly JobRecord[],
  projectPath: string,
): Promise<JobRecord[]> {
  const canonicalProject = await canonicalPath(projectPath);
  const result: JobRecord[] = [];
  for (const job of jobs) {
    const jobRoot = await canonicalPath(job.projectRoot);
    if (samePath(jobRoot, canonicalProject)) {
      result.push(job);
      continue;
    }
    if (job.repo && path.isAbsolute(job.repo)) {
      const jobRepo = await canonicalPath(job.repo);
      if (samePath(jobRepo, canonicalProject)) {
        result.push(job);
      }
    }
  }
  return result;
}

export function resolveJobQuery(jobs: readonly JobRecord[], query: string): JobLookupResult {
  const exactMatches = jobs.filter((job) => job.jobId === query);
  if (exactMatches.length === 1) {
    return { kind: "exact", job: exactMatches[0], matches: exactMatches };
  }
  if (exactMatches.length > 1) {
    return { kind: "ambiguous", matches: exactMatches };
  }
  const prefixMatches = jobs.filter((job) => job.jobId.startsWith(query));
  if (prefixMatches.length === 1) {
    return { kind: "unique", job: prefixMatches[0], matches: prefixMatches };
  }
  if (prefixMatches.length > 1) {
    return { kind: "ambiguous", matches: prefixMatches };
  }
  return { kind: "not_found", matches: [] };
}

function sanitizePathComponent(value: string, maxLength = 200): string {
  return sanitizeText(value, { maxLength });
}

/**
 * Display a path relative to the project root, but only when it resolves inside
 * that root. Absolute paths outside the project and `..` traversals are hidden.
 */
export function toProjectRelativePath(
  raw: string | undefined,
  projectRoot: string,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    const resolvedRoot = path.resolve(projectRoot);
    const resolved = path.resolve(trimmed);
    if (!isPathWithin(resolved, resolvedRoot)) return undefined;
    const relative = path.relative(resolvedRoot, resolved);
    if (!relative || relative === "." || relative.startsWith(`..${path.sep}`)) {
      return undefined;
    }
    return sanitizePathComponent(relative.split(path.sep).join("/"));
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) return undefined;
  return sanitizePathComponent(trimmed);
}

function shortJobId(jobId: string): string {
  const cleaned = sanitizeText(jobId, { maxLength: 80 });
  return cleaned.length > 12 ? `${cleaned.slice(0, 12)}…` : cleaned;
}

function formatStatusLine(job: JobRecord): string {
  const phase = job.phase || job.status;
  const emoji = phaseEmoji(phase);
  const label = phaseLabel(phase);
  const status = sanitizeText(job.status, { maxLength: 40 });
  const statusSuffix =
    status && status.toLowerCase() !== String(phase).toLowerCase() ? ` (${status})` : "";
  return `${emoji} ${sanitizeText(label, { maxLength: 80 })}${statusSuffix}`;
}

function clampPage(page: number, totalPages: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.floor(page)), totalPages);
}

export function buildJobsView(
  jobs: readonly JobRecord[],
  options: JobsViewOptions,
): JobsView {
  const nowMs = options.nowMs ?? Date.now();
  const totalJobs = jobs.length;
  const totalPages = Math.max(1, Math.ceil(totalJobs / JOBS_PAGE_SIZE));
  const page = clampPage(options.page, totalPages);
  const start = (page - 1) * JOBS_PAGE_SIZE;
  const pageJobs = jobs.slice(start, start + JOBS_PAGE_SIZE);

  const header =
    options.scope === "all"
      ? t("autopilot.jobs.header.all", { page, pages: totalPages })
      : t("autopilot.jobs.header.current", {
          project: sanitizeText(options.projectName ?? "", { maxLength: 80 }),
          page,
          pages: totalPages,
        });
  const lines: string[] = [header];

  if (pageJobs.length === 0) {
    lines.push("", t("autopilot.jobs.empty"));
  } else {
    lines.push("");
    for (const job of pageJobs) {
      const elapsed = formatElapsed(getJobElapsedSeconds(job, nowMs));
      const snippet = shortTitle(getJobTitleSource(job), 60);
      const rowLines = [
        `${formatStatusLine(job)} · ${shortJobId(job.jobId)} · ${elapsed}`,
        `   ${snippet}`,
      ];
      if (options.scope === "all") {
        rowLines.push(`   📁 ${sanitizeText(job.projectName, { maxLength: 60 })}`);
      }
      lines.push(...rowLines);
    }
  }

  const text = sanitizeText(lines.join("\n"), {
    maxLength: PLAIN_TEXT_BUDGET,
    preserveWhitespace: true,
  });

  const keyboard = new InlineKeyboard();
  for (const job of pageJobs) {
    keyboard.row().text(t("autopilot.jobs.button.details"), jobDetailCallbackData(job));
    const url = isSafeJobUrl(job.url);
    if (url) {
      keyboard.url(t("autopilot.jobs.button.open_pr"), url);
    }
  }

  const pageControl = new InlineKeyboard();
  if (page > 1) {
    pageControl.text(
      t("autopilot.jobs.button.prev"),
      jobsPageCallbackData(options.scope, page - 1),
    );
  }
  pageControl.text(
    t("autopilot.jobs.button.refresh"),
    jobsPageCallbackData(options.scope, page, true),
  );
  if (page < totalPages) {
    pageControl.text(
      t("autopilot.jobs.button.next"),
      jobsPageCallbackData(options.scope, page + 1),
    );
  }
  const controlRows = pageControl.inline_keyboard;
  for (const row of controlRows) {
    keyboard.row();
    for (const button of row) {
      if ("url" in button && button.url) {
        keyboard.url(button.text, button.url);
      } else if ("callback_data" in button && button.callback_data) {
        keyboard.text(button.text, button.callback_data);
      }
    }
  }

  return { text, keyboard, page, totalPages, totalJobs };
}

export function buildJobDisambiguationView(
  matches: readonly JobRecord[],
  query: string,
): { text: string; keyboard: InlineKeyboard } {
  const safeQuery = sanitizeText(query, { maxLength: 80 });
  const lines: string[] = [t("autopilot.job.ambiguous", { id: safeQuery }), ""];
  const keyboard = new InlineKeyboard();
  for (const job of matches) {
    const project = sanitizeText(job.projectName, { maxLength: 60 });
    lines.push(`• ${sanitizeText(job.jobId, { maxLength: 120 })} — ${project}`);
    const label = `${shortJobId(job.jobId)} · ${project}`;
    keyboard
      .row()
      .text(sanitizeText(label, { maxLength: 48 }), jobDetailCallbackData(job));
  }
  return {
    text: sanitizeText(lines.join("\n"), {
      maxLength: PLAIN_TEXT_BUDGET,
      preserveWhitespace: true,
    }),
    keyboard,
  };
}

export function buildJobDetailsText(job: JobRecord, nowMs: number = Date.now()): string {
  const data: JobJson = job.data;
  const lines: string[] = [
    t("autopilot.job.header", { id: sanitizeText(job.jobId, { maxLength: 120 }) }),
    t("autopilot.job.line.title", {
      title: shortTitle(getJobTitleSource(job), 200),
    }),
    t("autopilot.job.line.status", { status: formatStatusLine(job) }),
    t("autopilot.job.line.elapsed", {
      elapsed: formatElapsed(getJobElapsedSeconds(job, nowMs)),
    }),
    t("autopilot.job.line.notify", {
      notify: sanitizeText(job.notify || DEFAULT_NOTIFY_MODE, { maxLength: 16 }),
    }),
    t("autopilot.job.line.project", {
      project: sanitizeText(job.projectName, { maxLength: 120 }),
    }),
    t("autopilot.job.line.path", {
      path: sanitizeText(job.projectRoot, { maxLength: 300 }),
    }),
  ];

  if (job.branch) {
    lines.push(
      t("autopilot.job.line.branch", {
        branch: sanitizeText(job.branch, { maxLength: 200 }),
      }),
    );
  }
  const worktree = toProjectRelativePath(job.worktree, job.projectRoot);
  if (worktree) {
    lines.push(t("autopilot.job.line.worktree", { worktree }));
  }
  const prUrl = isSafeJobUrl(job.url);
  if (prUrl) {
    lines.push(t("autopilot.job.line.pr", { url: prUrl }));
  }
  if (job.sessionId) {
    lines.push(
      t("autopilot.job.line.session", {
        session: sanitizeText(job.sessionId, { maxLength: 160 }),
      }),
    );
  }
  const report = toProjectRelativePath(job.report, job.projectRoot);
  if (report) {
    lines.push(t("autopilot.job.line.report", { report }));
  }
  const lastAction =
    stringField(data.last_action) ?? stringField(data.detail);
  if (lastAction) {
    lines.push(
      t("autopilot.job.line.last_action", {
        action: sanitizeText(lastAction, { maxLength: 300 }),
      }),
    );
  }
  const { summary, error } = getJobSummaryAndError(job);
  if (summary) {
    lines.push(
      t("autopilot.job.line.summary", {
        summary: sanitizeText(summary, { maxLength: MAX_FINAL_SUMMARY_LENGTH }),
      }),
    );
  }
  if (error) {
    lines.push(
      t("autopilot.job.line.error", {
        error: sanitizeText(error, { maxLength: MAX_FINAL_ERROR_LENGTH }),
      }),
    );
  }

  return sanitizeText(lines.join("\n"), {
    maxLength: PLAIN_TEXT_BUDGET,
    preserveWhitespace: true,
  });
}

export function parseJobsCallbackData(
  data: string,
):
  | { kind: "page"; scope: JobsScope; page: number; refresh: boolean }
  | { kind: "job"; hash: string }
  | null {
  if (data.startsWith(AUTOPILOT_JOB_DETAIL_PREFIX)) {
    const hash = data.slice(AUTOPILOT_JOB_DETAIL_PREFIX.length);
    if (!/^[0-9a-f]{16}$/.test(hash)) return null;
    return { kind: "job", hash };
  }
  const refresh = data.startsWith(AUTOPILOT_JOBS_REFRESH_PREFIX);
  const prefix = refresh ? AUTOPILOT_JOBS_REFRESH_PREFIX : AUTOPILOT_JOBS_PAGE_PREFIX;
  if (!data.startsWith(prefix)) return null;
  const rest = data.slice(prefix.length);
  const match = rest.match(/^(all|current):(\d+)$/);
  if (!match) return null;
  const scope = match[1] as JobsScope;
  const page = Number.parseInt(match[2] ?? "1", 10);
  if (!Number.isFinite(page) || page < 1) return null;
  return { kind: "page", scope, page, refresh };
}

export function findJobByHash(
  jobs: readonly JobRecord[],
  hash: string,
): JobRecord | undefined {
  return jobs.find((job) => jobLookupHash(job.projectRoot, job.jobId) === hash);
}

export function formatJobNotFound(id: string): string {
  return t("autopilot.job.not_found", { id: sanitizeText(id, { maxLength: 80 }) });
}
