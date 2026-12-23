import type { Event } from "@opencode-ai/sdk/v2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundSessionTracker } from "../../src/app/managers/background-session-manager.js";
import { SummaryAggregator } from "../../src/app/managers/summary-aggregation-manager.js";
import {
  JobSessionRegistry,
  clearAutopilotJobSessionsForTests,
  isAutopilotJobSession,
  jobSessionRegistry,
  registerAutopilotJobSession,
  registerAutopilotJobSessionsFromEvent,
  registerAutopilotJobSessionsFromJob,
  unregisterAutopilotJobSession,
} from "../../src/autopilot/job-session-registry.js";
import type { JobJournalEvent } from "../../src/autopilot/types.js";

beforeEach(() => {
  clearAutopilotJobSessionsForTests();
});

afterEach(() => {
  clearAutopilotJobSessionsForTests();
});

async function flushNotifications(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

describe("JobSessionRegistry", () => {
  it("registers root/child sessions from job records and journal events", () => {
    const registry = new JobSessionRegistry();
    registry.registerFromJob({
      sessionId: "ses_root",
      data: {
        session_id: "ses_root",
        subagents: [{ subagent_id: "ses_nested" }],
      },
    });
    registry.registerFromEvent({
      schema: 1,
      seq: 1,
      id: "job:1",
      time: "",
      ts: 0,
      job_id: "job",
      kind: "subagent_start",
      data: {
        subagent_id: "ses_child",
        parent_session_id: "ses_root",
        root_session_id: "ses_root",
      },
    } as JobJournalEvent);
    expect(registry.has("ses_root")).toBe(true);
    expect(registry.has("ses_child")).toBe(true);
    expect(registry.has("ses_nested")).toBe(true);
    expect(registry.has("ses_followed")).toBe(false);
    registry.unregister("ses_child");
    expect(registry.has("ses_child")).toBe(false);
    registry.clear();
    expect(registry.list()).toEqual([]);
  });

  it("delegates to the singleton registry used by upstream suppression hooks", () => {
    registerAutopilotJobSession("ses_job");
    expect(isAutopilotJobSession("ses_job")).toBe(true);
    expect(jobSessionRegistry.has("ses_job")).toBe(true);
    unregisterAutopilotJobSession("ses_job");
    expect(isAutopilotJobSession("ses_job")).toBe(false);

    registerAutopilotJobSessionsFromJob({
      sessionId: "ses_root",
      data: { subagents: [{ session_id: "ses_child" }] },
    });
    expect(isAutopilotJobSession("ses_root")).toBe(true);
    expect(isAutopilotJobSession("ses_child")).toBe(true);

    registerAutopilotJobSessionsFromEvent({
      schema: 1,
      seq: 2,
      id: "job:2",
      time: "",
      ts: 0,
      job_id: "job",
      kind: "block_start",
      data: { subagent_id: "ses_event_child" },
    } as JobJournalEvent);
    expect(isAutopilotJobSession("ses_event_child")).toBe(true);
  });
});

describe("job session suppression in upstream handlers", () => {
  it("BackgroundSessionTracker ignores permission, question, and completion notices for job sessions", async () => {
    registerAutopilotJobSession("ses_job_root");
    registerAutopilotJobSession("ses_job_child");
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "msg-1",
            sessionID: "ses_job_root",
            role: "assistant",
            time: { completed: 1 },
          },
        },
      } as Event,
      "ses_other",
    );
    tracker.processEvent(
      { type: "session.idle", properties: { sessionID: "ses_job_root" } } as Event,
      "ses_other",
    );
    tracker.processEvent(
      {
        type: "permission.asked",
        properties: { id: "perm-1", sessionID: "ses_job_child" },
      } as Event,
      "ses_other",
    );
    tracker.processEvent(
      {
        type: "question.asked",
        properties: { id: "q-1", sessionID: "ses_job_root" },
      } as Event,
      "ses_other",
    );

    await flushNotifications();
    expect(onNotification).not.toHaveBeenCalled();

    // A regular background session still notifies as before.
    tracker.processEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "msg-2",
            sessionID: "ses_other",
            role: "assistant",
            time: { completed: 2 },
          },
        },
      } as Event,
      "ses_foreground",
    );
    tracker.processEvent(
      { type: "session.idle", properties: { sessionID: "ses_other" } } as Event,
      "ses_foreground",
    );
    await flushNotifications();
    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onNotification.mock.calls[0]?.[0]).toMatchObject({
      kind: "assistant_response",
      sessionId: "ses_other",
    });
  });

  it("SummaryAggregator drops question/permission prompts for job sessions even when followed", async () => {
    registerAutopilotJobSession("ses_job_root");
    const aggregator = new SummaryAggregator();
    const onQuestion = vi.fn();
    const onPermission = vi.fn();
    aggregator.setOnQuestion(onQuestion);
    aggregator.setOnPermission(onPermission);
    aggregator.setSession("ses_job_root");

    aggregator.processEvent({
      type: "question.asked",
      properties: {
        id: "q-job",
        sessionID: "ses_job_root",
        questions: [{ question: "Proceed?" }],
      },
    } as unknown as Event);
    aggregator.processEvent({
      type: "permission.asked",
      properties: {
        id: "perm-job",
        sessionID: "ses_job_root",
        permission: "bash",
        patterns: ["npm test"],
        metadata: {},
        always: [],
      },
    } as unknown as Event);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onQuestion).not.toHaveBeenCalled();
    expect(onPermission).not.toHaveBeenCalled();
  });
});
