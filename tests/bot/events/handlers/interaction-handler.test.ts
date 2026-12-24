import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerInteractionHandlers } from "../../../../src/bot/events/handlers/interaction-handler.js";
import type { PermissionRequest } from "../../../../src/app/types/permission.js";
import type { Question } from "../../../../src/app/types/question.js";
import {
  clearSessionMetadataCache,
  rememberSessionMetadata,
  rememberSessionMetadataById,
} from "../../../../src/app/services/session-metadata-cache.js";

const questions: Question[] = [{ question: "Proceed?", header: "", options: [] }];

function permissionRequest(sessionID: string): PermissionRequest {
  return {
    id: "perm-1",
    sessionID,
    permission: "bash",
    patterns: ["npm test"],
    metadata: {},
    always: [],
  };
}

function createInteractionHarness(options?: {
  isSubagentSession?: (sessionId: string) => boolean;
  getRootSessionId?: (sessionId: string) => string;
}) {
  const callbacks: {
    question?: (questions: Question[], requestID: string, sessionId: string) => Promise<void>;
    permission?: (request: PermissionRequest) => Promise<void>;
  } = {};
  const getDestination = vi.fn().mockReturnValue({ api: {}, chatId: 1 });
  const isForegroundSession = vi.fn().mockReturnValue(false);
  const summaryAggregator = {
    setOnQuestion: (callback: (q: Question[], id: string, sessionId: string) => Promise<void>) => {
      callbacks.question = callback;
    },
    setOnQuestionError: vi.fn(),
    setOnFooterSuppressed: vi.fn(),
    setOnQuestionSettled: vi.fn(),
    setOnPermission: (callback: (request: PermissionRequest) => Promise<void>) => {
      callbacks.permission = callback;
    },
    setOnPermissionReplied: vi.fn(),
    setOnSessionRunEnded: vi.fn(),
    isSubagentSession: vi.fn(options?.isSubagentSession ?? (() => false)),
    getRootSessionId: vi.fn(options?.getRootSessionId ?? ((sessionId: string) => sessionId)),
  };
  const interactionManager = {
    setOnWaitingRequestReady: vi.fn(),
    setOnReset: vi.fn(),
    setOnQuestionDropped: vi.fn(),
    setOnPermissionPromptsDropped: vi.fn(),
  };
  const deps = {
    runtime: {},
    policy: { getDestination, isForegroundSession },
    keyboardManager: {},
    assistantRunState: {},
    interactionManager,
    permissionManager: { getGeneration: vi.fn().mockReturnValue(1) },
    questionManager: { trackInFlight: vi.fn(), untrackInFlight: vi.fn() },
    summaryAggregator,
  } as unknown as Parameters<typeof registerInteractionHandlers>[0];
  registerInteractionHandlers(deps);
  return { callbacks, getDestination, isForegroundSession };
}

describe("bot/events/handlers interaction noninteractive suppression", () => {
  beforeEach(() => {
    clearSessionMetadataCache();
  });

  afterEach(() => {
    clearSessionMetadataCache();
  });

  it("ignores question and permission prompts for a noninteractive session", async () => {
    rememberSessionMetadataById("ses_task", { sessionUi: { interactive: false } });
    const { callbacks, getDestination, isForegroundSession } = createInteractionHarness();

    await callbacks.question?.(questions, "q-task", "ses_task");
    await callbacks.permission?.(permissionRequest("ses_task"));

    expect(getDestination).not.toHaveBeenCalled();
    expect(isForegroundSession).not.toHaveBeenCalled();
  });

  it("ignores child prompts when a cached ancestor is noninteractive", async () => {
    rememberSessionMetadataById("ses_root", { sessionUi: { interactive: false } });
    rememberSessionMetadata({
      id: "ses_child",
      parentID: "ses_root",
      metadata: { sessionUi: { interactive: true } },
    });
    const { callbacks, getDestination } = createInteractionHarness();

    await callbacks.question?.(questions, "q-child", "ses_child");
    await callbacks.permission?.(permissionRequest("ses_child"));

    expect(getDestination).not.toHaveBeenCalled();
  });

  it("ignores prompts whose followed tracked root is noninteractive", async () => {
    rememberSessionMetadataById("ses_root", { sessionUi: { interactive: false } });
    const { callbacks, getDestination } = createInteractionHarness({
      isSubagentSession: (sessionId) => sessionId === "ses_unseen_child",
      getRootSessionId: () => "ses_root",
    });

    await callbacks.question?.(questions, "q-unseen", "ses_unseen_child");
    await callbacks.permission?.(permissionRequest("ses_unseen_child"));

    expect(getDestination).not.toHaveBeenCalled();
  });

  it("keeps ordinary interactive behavior for missing or invalid metadata", async () => {
    rememberSessionMetadataById("ses_invalid", { sessionUi: { interactive: "no" } });
    const { callbacks, getDestination, isForegroundSession } = createInteractionHarness();

    await callbacks.question?.(questions, "q-plain", "ses_plain");
    await callbacks.permission?.(permissionRequest("ses_plain"));
    await callbacks.question?.(questions, "q-invalid", "ses_invalid");
    await callbacks.permission?.(permissionRequest("ses_invalid"));

    expect(getDestination).toHaveBeenCalledTimes(4);
    expect(isForegroundSession).toHaveBeenCalledTimes(4);
  });
});
