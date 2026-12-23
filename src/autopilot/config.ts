/**
 * Autopilot job monitoring configuration parsed from environment variables.
 *
 * The integration is inert unless at least one project root is configured.
 */
import os from "node:os";
import path from "node:path";
import { isAbsoluteProjectFolder } from "../utils/project-folder-paths.js";
import {
  DEFAULT_CATCHUP_MINUTES,
  DEFAULT_HEARTBEAT_SECONDS,
  DEFAULT_MERGE_POLL_SECONDS,
  DEFAULT_MERGE_TIMEOUT_MINUTES,
  DEFAULT_NOTIFY_MODE,
  DEFAULT_POLL_MS,
  DEFAULT_PROJECT_SCAN_DEPTH,
  DEFAULT_STATE_PRUNE_DAYS,
  MAX_POLL_MS,
  MIN_POLL_MS,
  type AutopilotConfig,
  type NotifyMode,
} from "./types.js";
import { normalizeNotifyMode } from "./sanitize.js";

function readEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseBoolean(value: string, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function parseNonNegativeNumber(value: string, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parsePositiveNumber(value: string, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseNonNegativeInt(value: string, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parsePositiveInt(value: string, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseNotifyMode(value: string, fallback: NotifyMode): NotifyMode {
  if (!value) return fallback;
  // Strict validation for explicit configuration: legacy Python values
  // ("messages", "quiet", ...) must not silently select a mode.
  return normalizeNotifyMode(value, fallback);
}

function expandHome(entry: string): string {
  if (entry === "~") return os.homedir();
  if (entry.startsWith("~/") || entry.startsWith("~\\")) {
    return path.join(os.homedir(), entry.slice(2));
  }
  return entry;
}

function parseRootList(raw: string | undefined, variable: string): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const expanded = expandHome(entry);
    if (!isAbsoluteProjectFolder(expanded)) {
      throw new Error(`Invalid ${variable} path: ${entry}. Expected an absolute path.`);
    }
    const resolved = path.resolve(expanded);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

export interface ParseAutopilotConfigOptions {
  /** Already-validated PROJECT_FOLDERS_INCLUDE entries from upstream config. */
  fallbackRoots?: readonly string[] | undefined;
}

export function parseAutopilotConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ParseAutopilotConfigOptions = {},
): AutopilotConfig {
  const explicitRoots = readEnv(env, "AUTOPILOT_PROJECT_ROOTS");
  let projectRoots: string[];
  if (explicitRoots) {
    projectRoots = parseRootList(explicitRoots, "AUTOPILOT_PROJECT_ROOTS");
  } else if (options.fallbackRoots && options.fallbackRoots.length > 0) {
    projectRoots = [...options.fallbackRoots];
  } else {
    const include = env.PROJECT_FOLDERS_INCLUDE;
    projectRoots = include ? parseRootList(include, "PROJECT_FOLDERS_INCLUDE") : [];
  }

  const explicitlyEnabled = parseBoolean(readEnv(env, "AUTOPILOT_ENABLED"), true);
  const pollRaw = parsePositiveInt(readEnv(env, "AUTOPILOT_POLL_MS"), DEFAULT_POLL_MS);
  const pollIntervalMs = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, pollRaw));
  const scanDepthRaw = parseNonNegativeInt(
    readEnv(env, "AUTOPILOT_PROJECT_SCAN_DEPTH"),
    DEFAULT_PROJECT_SCAN_DEPTH,
  );

  const mergeTimeoutMinutes = parsePositiveInt(
    readEnv(env, "AUTOPILOT_MERGE_TIMEOUT_MINUTES"),
    DEFAULT_MERGE_TIMEOUT_MINUTES,
  );
  const mergePollSeconds = parsePositiveInt(
    readEnv(env, "AUTOPILOT_MERGE_POLL_SECONDS"),
    DEFAULT_MERGE_POLL_SECONDS,
  );

  return {
    enabled: explicitlyEnabled && projectRoots.length > 0,
    projectRoots,
    scanDepth: Math.min(8, scanDepthRaw),
    defaultNotifyMode: parseNotifyMode(
      readEnv(env, "AUTOPILOT_NOTIFY_MODE"),
      DEFAULT_NOTIFY_MODE,
    ),
    heartbeatSeconds: parsePositiveNumber(
      readEnv(env, "AUTOPILOT_HEARTBEAT_SECONDS"),
      DEFAULT_HEARTBEAT_SECONDS,
    ),
    pollIntervalMs,
    catchupMinutes: parseNonNegativeNumber(
      readEnv(env, "AUTOPILOT_JOB_CATCHUP_MINUTES"),
      DEFAULT_CATCHUP_MINUTES,
    ),
    statePruneDays: parseNonNegativeNumber(
      readEnv(env, "AUTOPILOT_STATE_PRUNE_DAYS"),
      DEFAULT_STATE_PRUNE_DAYS,
    ),
    merge: {
      timeoutMinutes: Math.min(24 * 60, Math.max(1, mergeTimeoutMinutes)),
      pollSeconds: Math.min(3600, Math.max(1, mergePollSeconds)),
      confirmation: parseBoolean(readEnv(env, "AUTOPILOT_MERGE_CONFIRMATION"), true),
    },
  };
}

export function createDisabledAutopilotConfig(): AutopilotConfig {
  return {
    enabled: false,
    projectRoots: [],
    scanDepth: DEFAULT_PROJECT_SCAN_DEPTH,
    defaultNotifyMode: DEFAULT_NOTIFY_MODE,
    heartbeatSeconds: DEFAULT_HEARTBEAT_SECONDS,
    pollIntervalMs: DEFAULT_POLL_MS,
    catchupMinutes: DEFAULT_CATCHUP_MINUTES,
    statePruneDays: DEFAULT_STATE_PRUNE_DAYS,
    merge: {
      timeoutMinutes: DEFAULT_MERGE_TIMEOUT_MINUTES,
      pollSeconds: DEFAULT_MERGE_POLL_SECONDS,
      confirmation: true,
    },
  };
}
