/**
 * Owner-confirmed `/merge` support: argument parsing, project/worktree
 * resolution, runner invocation, environment sanitization, confirmation
 * tokens, per-project concurrency lock, and child-process lifecycle.
 *
 * The service never talks to GitHub itself and never runs raw merge commands;
 * it only invokes the project's approved Autopilot runner entry point with an
 * argv array (no shell interpolation).
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { getGitWorktreeDisplayContext } from "../app/services/worktree-service.js";
import { isPathWithin } from "./job-store.js";
import { sanitizeText } from "./sanitize.js";
import {
  DEFAULT_MERGE_POLL_SECONDS,
  DEFAULT_MERGE_TIMEOUT_MINUTES,
  type AutopilotMergeConfig,
} from "./types.js";

export const MAX_MERGE_TARGET_LENGTH = 200;
export const MAX_MERGE_BASE_LENGTH = 200;
export const MAX_MERGE_OUTPUT_BYTES = 64 * 1024;
export const MAX_MERGE_MESSAGE_LENGTH = 4096;
export const MERGE_SPAWN_TIMEOUT_GRACE_MS = 60_000;
export const MERGE_TOKEN_TTL_MS = 120_000;
export const MERGE_PROGRESS_INTERVAL_MS = 10_000;
export const MERGE_ERROR_TEXT_MAX_LENGTH = 1000;

export const MERGE_CALLBACK_PREFIX = "autopilot:merge:";
export const MERGE_CONFIRM_PREFIX = "autopilot:merge:confirm:";
export const MERGE_CANCEL_PREFIX = "autopilot:merge:cancel:";
export const MERGE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTROL_OR_NEWLINE_PATTERN = /[\x00-\x1f\x7f]/;
const NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;
const TASK_MODE_ENV_KEYS = new Set(["AUTOPILOT_TASK_MODE", "AUTOPILOT_JOB_ID"]);

export interface ParsedMergeFlags {
  base?: string | undefined;
  squash: boolean;
  noWait: boolean;
  timeoutMinutes?: number | undefined;
  pollSeconds?: number | undefined;
}

export interface ParsedMergeArgs {
  target: string;
  flags: ParsedMergeFlags;
}

export type MergeParseError = "usage" | "invalid_target" | "invalid_argument";

export type MergeArgsParseResult =
  | { ok: true; value: ParsedMergeArgs }
  | { ok: false; error: MergeParseError; token?: string | undefined };

function invalidTarget(): MergeArgsParseResult {
  return { ok: false, error: "invalid_target" };
}

function invalidArgument(token?: string): MergeArgsParseResult {
  return { ok: false, error: "invalid_argument", token };
}

export function validateMergeTarget(target: string): boolean {
  if (typeof target !== "string") return false;
  if (target.length === 0 || target.length > MAX_MERGE_TARGET_LENGTH) return false;
  if (CONTROL_OR_NEWLINE_PATTERN.test(target)) return false;
  if (/\s/.test(target)) return false;
  if (target.startsWith("-")) return false;
  return true;
}

function validateBaseValue(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_MERGE_BASE_LENGTH) return false;
  if (CONTROL_OR_NEWLINE_PATTERN.test(value)) return false;
  if (/\s/.test(value)) return false;
  if (value.startsWith("-")) return false;
  return true;
}

function parseNumericFlag(value: string): number | null {
  if (!NUMBER_PATTERN.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * Parse the text after `/merge` into a target and the owner-explicit flags
 * accepted by the local runner. Unknown flags (for example `--admin`),
 * duplicate flags, extra positionals, and unsafe targets are rejected.
 */
export function parseMergeArgs(rawArgs: string): MergeArgsParseResult {
  if (typeof rawArgs !== "string") return { ok: false, error: "usage" };
  if (CONTROL_OR_NEWLINE_PATTERN.test(rawArgs)) {
    return invalidTarget();
  }
  const tokens = rawArgs
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return { ok: false, error: "usage" };

  const target = tokens[0] as string;
  if (!validateMergeTarget(target)) return invalidTarget();

  const flags: ParsedMergeFlags = { squash: false, noWait: false };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    switch (token) {
      case "--squash": {
        if (flags.squash) return invalidArgument(token);
        flags.squash = true;
        break;
      }
      case "--no-wait": {
        if (flags.noWait) return invalidArgument(token);
        flags.noWait = true;
        break;
      }
      case "--base": {
        if (flags.base !== undefined || index + 1 >= tokens.length) {
          return invalidArgument(token);
        }
        index += 1;
        const value = tokens[index] as string;
        if (!validateBaseValue(value)) return invalidArgument(token);
        flags.base = value;
        break;
      }
      case "--timeout-minutes": {
        if (flags.timeoutMinutes !== undefined || index + 1 >= tokens.length) {
          return invalidArgument(token);
        }
        index += 1;
        const parsed = parseNumericFlag(tokens[index] as string);
        if (parsed === null) return invalidArgument(token);
        flags.timeoutMinutes = parsed;
        break;
      }
      case "--poll-seconds": {
        if (flags.pollSeconds !== undefined || index + 1 >= tokens.length) {
          return invalidArgument(token);
        }
        index += 1;
        const parsed = parseNumericFlag(tokens[index] as string);
        if (parsed === null) return invalidArgument(token);
        flags.pollSeconds = parsed;
        break;
      }
      default:
        return invalidArgument(token);
    }
  }

  return { ok: true, value: { target, flags } };
}

function formatFlagNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : String(DEFAULT_MERGE_TIMEOUT_MINUTES);
}

export function resolveMergeTimeoutMinutes(
  parsed: ParsedMergeArgs,
  config: AutopilotMergeConfig,
): number {
  return parsed.flags.timeoutMinutes ?? config.timeoutMinutes;
}

/**
 * Build the complete runner flag list, filling timeout/poll defaults from the
 * bot configuration so the runner uses the same configured waits and the
 * spawn timeout matches what the runner will wait for.
 */
export function buildMergeRunnerFlags(
  parsed: ParsedMergeArgs,
  config: AutopilotMergeConfig,
): string[] {
  const flags: string[] = [];
  if (parsed.flags.base) flags.push("--base", parsed.flags.base);
  if (parsed.flags.squash) flags.push("--squash");
  if (parsed.flags.noWait) flags.push("--no-wait");
  flags.push("--timeout-minutes", formatFlagNumber(parsed.flags.timeoutMinutes ?? config.timeoutMinutes));
  flags.push("--poll-seconds", formatFlagNumber(parsed.flags.pollSeconds ?? config.pollSeconds));
  return flags;
}

export function mergeCallbackData(action: "confirm" | "cancel", token: string): string {
  return `${action === "confirm" ? MERGE_CONFIRM_PREFIX : MERGE_CANCEL_PREFIX}${token}`;
}

export function parseMergeCallbackData(
  data: string,
): { action: "confirm" | "cancel"; token: string } | null {
  if (typeof data !== "string") return null;
  let action: "confirm" | "cancel";
  let token: string;
  if (data.startsWith(MERGE_CONFIRM_PREFIX)) {
    action = "confirm";
    token = data.slice(MERGE_CONFIRM_PREFIX.length);
  } else if (data.startsWith(MERGE_CANCEL_PREFIX)) {
    action = "cancel";
    token = data.slice(MERGE_CANCEL_PREFIX.length);
  } else {
    return null;
  }
  if (!MERGE_TOKEN_PATTERN.test(token)) return null;
  return { action, token };
}

export function isMergeTaskModeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (!TASK_MODE_ENV_KEYS.has(key.toUpperCase())) continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/**
 * Inherit the parent environment minus the Automode task/job markers. The
 * runner refuses to merge when either marker is present, and the bot must
 * never set them.
 */
export function buildMergeChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  extras: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (TASK_MODE_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extras)) {
    if (TASK_MODE_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}

function isExecutableFileSync(candidate: string): boolean {
  try {
    const stats = fs.statSync(candidate);
    if (!stats.isFile()) return false;
    fs.accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExistsSync(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export interface MergeInvocation {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  runner: "wrapper" | "python";
}

export interface BuildMergeInvocationInput {
  projectRoot: string;
  parsed: ParsedMergeArgs;
  config: AutopilotMergeConfig;
  env?: NodeJS.ProcessEnv | undefined;
}

/**
 * Pick the runner entry point: the project wrapper when present/executable,
 * otherwise `python3 -m autopilot_lane.local_runner` with the same PYTHONPATH
 * fallback the wrapper computes.
 */
export function buildMergeInvocation(input: BuildMergeInvocationInput): MergeInvocation {
  const projectRoot = path.resolve(input.projectRoot);
  const config = input.config;
  const flags = buildMergeRunnerFlags(input.parsed, config);
  const baseEnv = input.env ?? process.env;
  const wrapper = path.join(projectRoot, "scripts", "autopilot-local");

  if (isExecutableFileSync(wrapper)) {
    const env = buildMergeChildEnv(baseEnv, { PWD: projectRoot });
    return {
      command: wrapper,
      args: ["merge", input.parsed.target, ...flags],
      cwd: projectRoot,
      env,
      shell: false,
      runner: "wrapper",
    };
  }

  const frameworkRoot = pathExistsSync(path.join(projectRoot, "autopilot", "VERSION"))
    ? path.join(projectRoot, "autopilot")
    : projectRoot;
  const frameworkSrc = path.join(frameworkRoot, "src");
  const env = buildMergeChildEnv(baseEnv, { PWD: projectRoot });
  const existingPythonPath = env.PYTHONPATH?.trim();
  env.PYTHONPATH = existingPythonPath
    ? `${frameworkSrc}${path.delimiter}${existingPythonPath}`
    : frameworkSrc;

  return {
    command: "python3",
    args: [
      "-m",
      "autopilot_lane.local_runner",
      "--repo",
      projectRoot,
      "merge",
      input.parsed.target,
      ...flags,
    ],
    cwd: projectRoot,
    env,
    shell: false,
    runner: "python",
  };
}

export interface MergeCurrentProject {
  worktree?: string | undefined;
  name?: string | undefined;
}

export interface MergeWorktreeInfo {
  mainProjectPath: string;
  isLinkedWorktree: boolean;
}

export interface MergeProject {
  /** Canonical main repository root (linked worktrees resolve to this). */
  root: string;
  name: string;
  activeWorktree: string;
}

export type MergeProjectErrorReason =
  | "disabled"
  | "no_project"
  | "missing_folder"
  | "not_git"
  | "not_allowed";

export type MergeProjectResolution =
  | { ok: true; project: MergeProject }
  | { ok: false; reason: MergeProjectErrorReason };

export interface ResolveMergeProjectOptions {
  projectRoots: readonly string[];
  resolveWorktree?: ((worktree: string) => Promise<MergeWorktreeInfo | null>) | undefined;
  directoryExists?: ((directory: string) => boolean) | undefined;
  realpath?: ((target: string) => string) | undefined;
}

function defaultDirectoryExists(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function defaultRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function normalizeProjectKey(root: string): string {
  const resolved = path.resolve(root).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function resolveMergeProject(
  currentProject: MergeCurrentProject | undefined,
  options: ResolveMergeProjectOptions,
): Promise<MergeProjectResolution> {
  if (options.projectRoots.length === 0) {
    return { ok: false, reason: "disabled" };
  }
  const worktree = currentProject?.worktree?.trim();
  if (!worktree) {
    return { ok: false, reason: "no_project" };
  }
  const directoryExists = options.directoryExists ?? defaultDirectoryExists;
  const realpath = options.realpath ?? defaultRealpath;
  const activeWorktree = path.resolve(worktree);
  if (!directoryExists(activeWorktree)) {
    return { ok: false, reason: "missing_folder" };
  }

  let info: MergeWorktreeInfo | null;
  try {
    info = await (options.resolveWorktree
      ? options.resolveWorktree(activeWorktree)
      : getGitWorktreeDisplayContext(activeWorktree));
  } catch {
    info = null;
  }
  if (!info) {
    return { ok: false, reason: "not_git" };
  }

  const mainPath = path.resolve(info.mainProjectPath || activeWorktree);
  if (!directoryExists(mainPath)) {
    return { ok: false, reason: "missing_folder" };
  }
  const canonicalMain = realpath(mainPath);
  const canonicalRoots = options.projectRoots.map((root) => realpath(root));
  if (!canonicalRoots.some((root) => isPathWithin(canonicalMain, root))) {
    return { ok: false, reason: "not_allowed" };
  }

  const rawName = currentProject?.name?.trim();
  const name =
    rawName && rawName !== worktree ? rawName : path.basename(canonicalMain) || canonicalMain;
  return {
    ok: true,
    project: { root: canonicalMain, name, activeWorktree },
  };
}

export interface MergeChildStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface MergeChildProcess {
  readonly pid?: number | undefined;
  readonly stdout?: MergeChildStream | null | undefined;
  readonly stderr?: MergeChildStream | null | undefined;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface MergeSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  detached: boolean;
  stdio: ["ignore", "pipe", "pipe"];
  windowsHide: boolean;
}

export type MergeSpawn = (
  command: string,
  args: string[],
  options: MergeSpawnOptions,
) => MergeChildProcess;

const defaultSpawn: MergeSpawn = (command, args, options) =>
  nodeSpawn(command, args, options as SpawnOptions) as unknown as MergeChildProcess;

export interface MergeRunHooks {
  onProgress?: ((elapsedSeconds: number) => void | Promise<void>) | undefined;
  progressIntervalMs?: number | undefined;
}

export interface MergeRunRequest {
  projectRoot: string;
  parsed: ParsedMergeArgs;
  projectName?: string | undefined;
  hooks?: MergeRunHooks | undefined;
}

export type MergeRunStatus =
  | "success"
  | "failure"
  | "timeout"
  | "spawn_error"
  | "busy"
  | "aborted";

export interface MergeRunResult {
  status: MergeRunStatus;
  projectRoot: string;
  projectName?: string | undefined;
  target: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  mergeCommit?: string | undefined;
  prUrl?: string | undefined;
  elapsedMs: number;
  errorMessage?: string | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  timedOut: boolean;
}

export interface MergeOutcomeExtraction {
  prUrl?: string | undefined;
  mergeCommit?: string | undefined;
}

export function extractMergeOutcome(output: string): MergeOutcomeExtraction {
  const text = String(output ?? "");
  let prUrl: string | undefined;
  const resultUrlMatch = text.match(/^result:\s*merged PR #\d+\s+(https?:\/\/\S+)/m);
  if (resultUrlMatch?.[1]) {
    prUrl = resultUrlMatch[1].replace(/[),.;]+$/, "");
  } else {
    const mergedUrlMatch = text.match(/merged PR #\d+:\s*(https?:\/\/\S+)/i);
    if (mergedUrlMatch?.[1]) {
      prUrl = mergedUrlMatch[1].replace(/[),.;]+$/, "");
    } else {
      const anyUrl = text.match(/https?:\/\/[^\s<>"']+/);
      if (anyUrl?.[0]) prUrl = anyUrl[0].replace(/[),.;]+$/, "");
    }
  }

  let mergeCommit: string | undefined;
  const commitMatch =
    text.match(/^commit:\s*([0-9a-fA-F]{7,40})\b/m) ??
    text.match(/^merge commit:\s*([0-9a-fA-F]{7,40})\b/im);
  if (commitMatch?.[1]) {
    mergeCommit = commitMatch[1];
  }
  return { prUrl, mergeCommit };
}

export function extractMergeFailureMessage(stdout: string, stderr: string): string | undefined {
  const combined = `${stderr}\n${stdout}`;
  const errorLine = combined.match(/^autopilot-local:\s*error:\s*(.+)$/m);
  if (errorLine?.[1]?.trim()) {
    return errorLine[1].trim();
  }
  for (const source of [stderr, stdout]) {
    for (const rawLine of source.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line) return line;
    }
  }
  return undefined;
}

function appendBoundedOutput(current: string, chunk: Buffer | string, maxBytes: number): string {
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  if (!text) return current;
  const combined = current + text;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) return combined;
  const buffer = Buffer.from(combined, "utf8");
  return buffer.subarray(buffer.length - maxBytes).toString("utf8");
}

function combineOutput(stdout: string, stderr: string): string {
  return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
}

export function killMergeProcessTree(
  child: MergeChildProcess,
  options: { isWindows?: boolean | undefined } = {},
): void {
  const isWindows = options.isWindows ?? process.platform === "win32";
  const pid = child.pid;
  if (isWindows) {
    if (typeof pid === "number" && pid > 0) {
      try {
        const killer = nodeSpawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => {
          try {
            child.kill("SIGTERM");
          } catch {
            // Process already gone.
          }
        });
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // Process already gone.
        }
      }
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already gone.
      }
    }
    return;
  }

  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Group may not exist yet; fall back to the direct child below.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Process already gone.
  }
  if (typeof pid === "number" && pid > 0) {
    const killTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process already gone.
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
    }, 2000);
    killTimer.unref?.();
  }
}

export type MergeConfirmationState =
  | "pending"
  | "confirmed"
  | "cancelled"
  | "expired"
  | "superseded";

export interface MergePendingConfirmation {
  token: string;
  chatId: number;
  userId: number;
  projectRoot: string;
  projectName: string;
  activeWorktree?: string | undefined;
  target: string;
  parsed: ParsedMergeArgs;
  flags: string[];
  createdAt: number;
  expiresAt: number;
  state: MergeConfirmationState;
  messageId?: number | undefined;
}

export interface CreateMergeConfirmationInput {
  chatId: number;
  userId: number;
  projectRoot: string;
  projectName: string;
  activeWorktree?: string | undefined;
  target: string;
  parsed: ParsedMergeArgs;
  flags: string[];
}

export type MergeConfirmationConsumeResult =
  | { ok: true; pending: MergePendingConfirmation }
  | { ok: false; reason: "unknown" | "expired" | "used" | "foreign" };

export interface MergeConfirmationStoreOptions {
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  tokenFactory?: (() => string) | undefined;
}

/**
 * In-memory pending-confirmation store scoped to chat + user with expiry and
 * single-use tokens. Only one pending confirmation exists per chat + project;
 * issuing a new one supersedes the old token.
 */
export class MergeConfirmationStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly tokenFactory: () => string;
  private readonly pending = new Map<string, MergePendingConfirmation>();

  constructor(options: MergeConfirmationStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? MERGE_TOKEN_TTL_MS;
    this.tokenFactory = options.tokenFactory ?? randomUUID;
  }

  create(input: CreateMergeConfirmationInput): MergePendingConfirmation {
    const now = this.now();
    for (const existing of this.pending.values()) {
      if (
        existing.state === "pending" &&
        existing.chatId === input.chatId &&
        existing.projectRoot === input.projectRoot
      ) {
        existing.state = "superseded";
      }
      if (existing.state === "pending" && now >= existing.expiresAt) {
        existing.state = "expired";
      }
    }
    let token = this.tokenFactory();
    for (let attempt = 0; attempt < 5 && this.pending.has(token); attempt += 1) {
      token = this.tokenFactory();
    }
    const pending: MergePendingConfirmation = {
      token,
      chatId: input.chatId,
      userId: input.userId,
      projectRoot: input.projectRoot,
      projectName: input.projectName,
      activeWorktree: input.activeWorktree,
      target: input.target,
      parsed: input.parsed,
      flags: [...input.flags],
      createdAt: now,
      expiresAt: now + this.ttlMs,
      state: "pending",
    };
    this.pending.set(token, pending);
    this.prune(now);
    return pending;
  }

  get(token: string): MergePendingConfirmation | undefined {
    return this.pending.get(token);
  }

  consume(
    token: string,
    action: "confirm" | "cancel",
    context: { chatId: number; userId: number },
  ): MergeConfirmationConsumeResult {
    const pending = this.pending.get(token);
    if (!pending) return { ok: false, reason: "unknown" };
    if (pending.chatId !== context.chatId || pending.userId !== context.userId) {
      return { ok: false, reason: "foreign" };
    }
    const now = this.now();
    if (pending.state === "pending" && now >= pending.expiresAt) {
      pending.state = "expired";
    }
    if (pending.state === "expired") return { ok: false, reason: "expired" };
    if (pending.state !== "pending") return { ok: false, reason: "used" };
    pending.state = action === "confirm" ? "confirmed" : "cancelled";
    return { ok: true, pending };
  }

  clear(): void {
    this.pending.clear();
  }

  size(): number {
    return this.pending.size;
  }

  private prune(now: number): void {
    if (this.pending.size <= 200) return;
    for (const [token, pending] of this.pending) {
      if (pending.state !== "pending" || now >= pending.expiresAt) {
        this.pending.delete(token);
      }
      if (this.pending.size <= 100) break;
    }
  }
}

export interface MergeServiceOptions {
  config: AutopilotMergeConfig;
  projectRoots: readonly string[];
  spawn?: MergeSpawn | undefined;
  getEnv?: (() => NodeJS.ProcessEnv) | undefined;
  now?: (() => number) | undefined;
  resolveWorktree?: ((worktree: string) => Promise<MergeWorktreeInfo | null>) | undefined;
  directoryExists?: ((directory: string) => boolean) | undefined;
  realpath?: ((target: string) => string) | undefined;
  confirmations?: MergeConfirmationStore | undefined;
}

interface ActiveMergeRun {
  abort: (reason: string) => void;
}

function createBaseResult(
  request: MergeRunRequest,
  elapsedMs: number,
): MergeRunResult {
  return {
    status: "failure",
    projectRoot: request.projectRoot,
    projectName: request.projectName,
    target: request.parsed.target,
    exitCode: null,
    stdout: "",
    stderr: "",
    output: "",
    elapsedMs,
    timedOut: false,
  };
}

export class MergeService {
  readonly config: AutopilotMergeConfig;
  readonly projectRoots: readonly string[];
  readonly confirmations: MergeConfirmationStore;
  private readonly spawn: MergeSpawn;
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly resolveWorktree:
    | ((worktree: string) => Promise<MergeWorktreeInfo | null>)
    | undefined;
  private readonly directoryExists: ((directory: string) => boolean) | undefined;
  private readonly realpath: ((target: string) => string) | undefined;
  private readonly running = new Set<string>();
  private readonly activeRuns = new Map<string, ActiveMergeRun>();

  constructor(options: MergeServiceOptions) {
    this.config = {
      timeoutMinutes: options.config.timeoutMinutes ?? DEFAULT_MERGE_TIMEOUT_MINUTES,
      pollSeconds: options.config.pollSeconds ?? DEFAULT_MERGE_POLL_SECONDS,
      confirmation: options.config.confirmation,
    };
    this.projectRoots = [...options.projectRoots];
    this.spawn = options.spawn ?? defaultSpawn;
    this.getEnv = options.getEnv ?? (() => process.env);
    this.now = options.now ?? Date.now;
    this.resolveWorktree = options.resolveWorktree;
    this.directoryExists = options.directoryExists;
    this.realpath = options.realpath;
    this.confirmations = options.confirmations ?? new MergeConfirmationStore({ now: this.now });
  }

  resolveProject(
    currentProject: MergeCurrentProject | undefined,
  ): Promise<MergeProjectResolution> {
    return resolveMergeProject(currentProject, {
      projectRoots: this.projectRoots,
      resolveWorktree: this.resolveWorktree,
      directoryExists: this.directoryExists,
      realpath: this.realpath,
    });
  }

  isRunning(projectRoot: string): boolean {
    return this.running.has(normalizeProjectKey(projectRoot));
  }

  buildRunnerFlags(parsed: ParsedMergeArgs): string[] {
    return buildMergeRunnerFlags(parsed, this.config);
  }

  shutdown(reason = "shutdown"): void {
    this.confirmations.clear();
    for (const run of [...this.activeRuns.values()]) {
      run.abort(reason);
    }
  }

  dispose(): void {
    this.shutdown("dispose");
  }

  runMerge(request: MergeRunRequest): Promise<MergeRunResult> {
    const key = normalizeProjectKey(request.projectRoot);
    const startedAt = this.now();
    if (this.running.has(key)) {
      return Promise.resolve({ ...createBaseResult(request, 0), status: "busy" });
    }
    this.running.add(key);

    return new Promise<MergeRunResult>((resolve) => {
      let settled = false;
      let abortedReason: string | undefined;
      let child: MergeChildProcess | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let invocation: MergeInvocation | undefined;

      const clearTimers = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (progressTimer !== undefined) {
          clearTimeout(progressTimer);
          progressTimer = undefined;
        }
      };

      const finish = (
        partial: Partial<MergeRunResult> & Pick<MergeRunResult, "status" | "exitCode">,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        this.activeRuns.delete(key);
        this.running.delete(key);
        const elapsedMs = Math.max(0, this.now() - startedAt);
        const base = createBaseResult(request, elapsedMs);
        const safeErrorMessage =
          partial.errorMessage === undefined
            ? undefined
            : sanitizeText(partial.errorMessage, {
                maxLength: MERGE_ERROR_TEXT_MAX_LENGTH,
              });
        resolve({
          ...base,
          stdout,
          stderr,
          output: combineOutput(stdout, stderr),
          timedOut,
          command: invocation?.command,
          args: invocation?.args ? [...invocation.args] : undefined,
          ...partial,
          errorMessage: safeErrorMessage,
        });
      };

      const abort = (reason: string): void => {
        if (settled) return;
        abortedReason = reason;
        clearTimers();
        if (child) killMergeProcessTree(child);
        finish({
          status: "aborted",
          exitCode: null,
          errorMessage: reason,
        });
      };
      this.activeRuns.set(key, { abort });

      const hooks = request.hooks;
      const progressIntervalMs = hooks?.progressIntervalMs ?? MERGE_PROGRESS_INTERVAL_MS;
      const scheduleProgress = (): void => {
        const onProgress = hooks?.onProgress;
        if (!onProgress || settled || progressIntervalMs <= 0) return;
        progressTimer = setTimeout(() => {
          progressTimer = undefined;
          if (settled) return;
          const elapsedSeconds = Math.max(0, Math.floor((this.now() - startedAt) / 1000));
          void Promise.resolve()
            .then(() => onProgress(elapsedSeconds))
            .catch(() => {})
            .finally(() => {
              if (!settled) scheduleProgress();
            });
        }, progressIntervalMs);
      };

      void Promise.resolve()
        .then(() => {
          if (settled) return;
          invocation = buildMergeInvocation({
            projectRoot: request.projectRoot,
            parsed: request.parsed,
            config: this.config,
            env: this.getEnv(),
          });
          if (settled) return;
          const timeoutMinutes = resolveMergeTimeoutMinutes(request.parsed, this.config);
          const timeoutMs =
            Math.max(0, timeoutMinutes) * 60_000 + MERGE_SPAWN_TIMEOUT_GRACE_MS;
          timeoutTimer = setTimeout(() => {
            timeoutTimer = undefined;
            if (settled) return;
            timedOut = true;
            if (child) killMergeProcessTree(child);
            finish({
              status: "timeout",
              exitCode: null,
              errorMessage: `merge timed out after ${formatFlagNumber(timeoutMinutes)}m`,
            });
          }, timeoutMs);

          scheduleProgress();

          try {
            child = this.spawn(invocation.command, invocation.args, {
              cwd: invocation.cwd,
              env: invocation.env,
              shell: false,
              detached: process.platform !== "win32",
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            });
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            const message =
              code === "ENOENT"
                ? `command not found: ${invocation.command}`
                : error instanceof Error
                  ? error.message
                  : String(error);
            finish({ status: "spawn_error", exitCode: null, errorMessage: message });
            return;
          }

          if (abortedReason) {
            killMergeProcessTree(child);
            finish({ status: "aborted", exitCode: null, errorMessage: abortedReason });
            return;
          }

          child.stdout?.on("data", (chunk) => {
            stdout = appendBoundedOutput(stdout, chunk, MAX_MERGE_OUTPUT_BYTES);
          });
          child.stderr?.on("data", (chunk) => {
            stderr = appendBoundedOutput(stderr, chunk, MAX_MERGE_OUTPUT_BYTES);
          });
          child.on("error", (error) => {
            if (settled) return;
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            const message =
              code === "ENOENT"
                ? `command not found: ${invocation?.command ?? "runner"}`
                : error.message || "failed to start merge runner";
            finish({ status: "spawn_error", exitCode: null, errorMessage: message });
          });
          child.on("close", (code, signal) => {
            if (settled) return;
            const exitCode = typeof code === "number" ? code : null;
            if (exitCode === 0) {
              const outcome = extractMergeOutcome(combineOutput(stdout, stderr));
              finish({
                status: "success",
                exitCode,
                prUrl: outcome.prUrl,
                mergeCommit: outcome.mergeCommit,
              });
              return;
            }
            const message =
              extractMergeFailureMessage(stdout, stderr) ??
              (signal
                ? `runner terminated by signal ${signal}`
                : `runner exited with code ${exitCode ?? "unknown"}`);
            finish({
              status: "failure",
              exitCode,
              errorMessage: message,
            });
          });
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          finish({ status: "spawn_error", exitCode: null, errorMessage: message });
        });
    });
  }
}
