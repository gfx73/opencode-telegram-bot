/**
 * Registry of OpenCode session ids that belong to headless Autopilot jobs
 * (root + subagent/child sessions).
 *
 * The Python runner auto-approves job permissions itself, so the interactive
 * bot must ignore these sessions for permission/question prompts and
 * background-session notices to avoid duplicate prompts or reply races.
 */
import type { JobJournalEvent, JobRecord } from "./types.js";

function addSessionFromValue(set: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed) set.add(trimmed);
}

export class JobSessionRegistry {
  private readonly sessions = new Set<string>();

  register(sessionId: unknown): void {
    addSessionFromValue(this.sessions, sessionId);
  }

  registerMany(sessionIds: Iterable<unknown>): void {
    for (const sessionId of sessionIds) {
      addSessionFromValue(this.sessions, sessionId);
    }
  }

  unregister(sessionId: unknown): void {
    if (typeof sessionId === "string") {
      this.sessions.delete(sessionId);
    }
  }

  has(sessionId: unknown): boolean {
    if (typeof sessionId !== "string") return false;
    return this.sessions.has(sessionId.trim());
  }

  clear(): void {
    this.sessions.clear();
  }

  list(): string[] {
    return [...this.sessions];
  }

  /** Register root and known child sessions from a validated job record. */
  registerFromJob(job: Pick<JobRecord, "sessionId" | "data">): void {
    this.register(job.sessionId);
    const data = job.data;
    this.register(data.session_id);
    this.register(data.root_session_id);
    this.register(data.parent_session_id);
    if (Array.isArray(data.subagent_sessions)) {
      for (const value of data.subagent_sessions) this.register(value);
    }
    if (Array.isArray(data.subagents)) {
      for (const entry of data.subagents) {
        if (typeof entry === "string") {
          this.register(entry);
        } else if (typeof entry === "object" && entry !== null) {
          const record = entry as Record<string, unknown>;
          this.register(record.subagent_id);
          this.register(record.session_id);
          this.register(record.id);
        }
      }
    }
  }

  /** Register root/subagent/parent session ids carried by one journal event. */
  registerFromEvent(event: JobJournalEvent): void {
    this.register(event.session_id);
    this.register(event.subagent_id);
    const data = event.data;
    this.register(data.session_id);
    this.register(data.subagent_id);
    this.register(data.parent_session_id);
    this.register(data.root_session_id);
  }
}

export const jobSessionRegistry = new JobSessionRegistry();

export function registerAutopilotJobSession(sessionId: unknown): void {
  jobSessionRegistry.register(sessionId);
}

export function registerAutopilotJobSessions(sessionIds: Iterable<unknown>): void {
  jobSessionRegistry.registerMany(sessionIds);
}

export function unregisterAutopilotJobSession(sessionId: unknown): void {
  jobSessionRegistry.unregister(sessionId);
}

export function isAutopilotJobSession(sessionId: unknown): boolean {
  return jobSessionRegistry.has(sessionId);
}

export function registerAutopilotJobSessionsFromJob(
  job: Pick<JobRecord, "sessionId" | "data">,
): void {
  jobSessionRegistry.registerFromJob(job);
}

export function registerAutopilotJobSessionsFromEvent(event: JobJournalEvent): void {
  jobSessionRegistry.registerFromEvent(event);
}

export function clearAutopilotJobSessionsForTests(): void {
  jobSessionRegistry.clear();
}
