import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  JOURNAL_SCHEMA,
  type JobJson,
} from "../../src/autopilot/types.js";
import type {
  JobRendererApi,
  JobRendererApiOptions,
} from "../../src/autopilot/job-renderer.js";

export interface FakeTelegramCall {
  method: "sendMessage" | "editMessageText";
  chatId: number;
  messageId?: number;
  text: string;
  options: JobRendererApiOptions | undefined;
}

interface FailureRule {
  method?: "sendMessage" | "editMessageText" | undefined;
  error: unknown;
  remaining: number;
}

export class FakeTelegramApi implements JobRendererApi {
  readonly calls: FakeTelegramCall[] = [];
  readonly failedAttempts: Array<{ method: string; text: string }> = [];
  private nextMessageId: number;
  private readonly failures: FailureRule[] = [];

  constructor(startMessageId = 1000) {
    this.nextMessageId = startMessageId;
  }

  failNext(error: unknown, options: { method?: "sendMessage" | "editMessageText"; times?: number } = {}): void {
    this.failures.push({
      method: options.method,
      error,
      remaining: options.times ?? 1,
    });
  }

  sendMessage = async (
    chatId: number,
    text: string,
    options?: JobRendererApiOptions,
  ): Promise<{ message_id: number }> => {
    this.maybeThrow("sendMessage", text);
    const messageId = this.nextMessageId++;
    this.calls.push({ method: "sendMessage", chatId, messageId, text, options });
    return { message_id: messageId };
  };

  editMessageText = async (
    chatId: number,
    messageId: number,
    text: string,
    options?: JobRendererApiOptions,
  ): Promise<unknown> => {
    this.maybeThrow("editMessageText", text);
    this.calls.push({ method: "editMessageText", chatId, messageId, text, options });
    return true;
  };

  private maybeThrow(method: "sendMessage" | "editMessageText", text: string): void {
    const index = this.failures.findIndex(
      (rule) => (!rule.method || rule.method === method) && rule.remaining > 0,
    );
    if (index === -1) return;
    const rule = this.failures[index]!;
    rule.remaining -= 1;
    if (rule.remaining <= 0) {
      this.failures.splice(index, 1);
    }
    this.failedAttempts.push({ method, text });
    throw rule.error;
  }

  sentMessages(): FakeTelegramCall[] {
    return this.calls.filter((call) => call.method === "sendMessage");
  }

  edits(): FakeTelegramCall[] {
    return this.calls.filter((call) => call.method === "editMessageText");
  }
}

export function telegramBadRequest(description: string): Error & {
  error_code: number;
  description: string;
} {
  const error = new Error(description) as Error & {
    error_code: number;
    description: string;
  };
  error.error_code = 400;
  error.description = description;
  return error;
}

export function telegramRateLimit(retryAfterSeconds: number): Error & {
  error_code: number;
  description: string;
  parameters: { retry_after: number };
} {
  const error = new Error(`Too Many Requests: retry after ${retryAfterSeconds}`) as Error & {
    error_code: number;
    description: string;
    parameters: { retry_after: number };
  };
  error.error_code = 429;
  error.description = `Too Many Requests: retry after ${retryAfterSeconds}`;
  error.parameters = { retry_after: retryAfterSeconds };
  return error;
}

export interface JournalEventInput {
  seq: number;
  kind?: string;
  data?: Record<string, unknown>;
  session_id?: string;
  subagent_id?: string;
  phase?: string;
  status?: string;
  elapsed_seconds?: number;
  extra?: Record<string, unknown>;
}

export function makeJournalEvent(
  jobId: string,
  input: JournalEventInput,
): Record<string, unknown> {
  const kind = input.kind ?? "phase";
  const data = input.data ?? (kind === "phase" ? { phase: input.phase ?? "queued" } : {});
  return {
    schema: JOURNAL_SCHEMA,
    seq: input.seq,
    id: `${jobId}:${input.seq}`,
    time: new Date(1700000000000 + input.seq * 1000).toISOString(),
    ts: 1700000000 + input.seq,
    job_id: jobId,
    kind,
    data,
    ...(input.session_id ? { session_id: input.session_id } : {}),
    ...(input.subagent_id ? { subagent_id: input.subagent_id } : {}),
    ...(input.extra ?? {}),
  };
}

export interface CreateProjectOptions {
  name?: string;
  config?: boolean;
}

export async function createTempDir(prefix = "autopilot-test-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function createProject(
  parent: string,
  name: string,
  options: CreateProjectOptions = {},
): Promise<{ root: string; jobsDir: string }> {
  const root = path.join(parent, name);
  const jobsDir = path.join(root, ".autopilot", "jobs");
  await fs.mkdir(jobsDir, { recursive: true });
  if (options.config !== false) {
    await fs.writeFile(
      path.join(root, "autopilot.config.json"),
      JSON.stringify({
        version: 1,
        project: { name: options.name ?? name },
      }),
      "utf-8",
    );
  }
  return { root, jobsDir };
}

export interface WriteJobOptions {
  jobsDir: string;
  jobId: string;
  json?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
  eventsText?: string;
  writeJson?: boolean;
  writeEvents?: boolean;
  repo?: string;
}

export async function writeJob(options: WriteJobOptions): Promise<{
  jsonPath: string;
  eventsPath: string;
}> {
  const jsonPath = path.join(options.jobsDir, `${options.jobId}.json`);
  const eventsPath = path.join(options.jobsDir, `${options.jobId}.events.jsonl`);
  if (options.writeJson !== false) {
    const payload: Record<string, unknown> = {
      schema: JOURNAL_SCHEMA,
      job_id: options.jobId,
      ...(options.repo ? { repo: options.repo } : {}),
      ...(options.json ?? {}),
    };
    await fs.writeFile(jsonPath, JSON.stringify(payload, null, 2), "utf-8");
  }
  if (options.writeEvents !== false) {
    const content =
      options.eventsText ??
      (options.events ?? []).map((event) => JSON.stringify(event)).join("\n") +
        ((options.events ?? []).length > 0 ? "\n" : "");
    await fs.writeFile(eventsPath, content, "utf-8");
  }
  return { jsonPath, eventsPath };
}

export function jobJson(overrides: Partial<JobJson> = {}): Record<string, unknown> {
  return {
    schema: JOURNAL_SCHEMA,
    kind: "worktree",
    status: "running",
    phase: "agent_running",
    notify: "full",
    instructions: "Fix the widget",
    created_ts: Math.floor(Date.now() / 1000) - 10,
    started_ts: Math.floor(Date.now() / 1000) - 9,
    ...overrides,
  } as Record<string, unknown>;
}

export function writeEventsFile(
  eventsPath: string,
  lines: string[],
): Promise<void> {
  return fs.writeFile(eventsPath, lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf-8");
}

export function text(value: string): string {
  return value;
}
