import type { AppContainer } from "../bootstrap/app-container.js";
import type { SessionInfo } from "../types/session.js";
import { clearPromptResponseMode } from "../../bot/handlers/prompt.js";
import { handOverPromptQueue } from "../../bot/handlers/prompt-handover.js";
import { detachAttachedSession, type DetachSessionDeps } from "./attach-service.js";
import { clearSession } from "./session-service.js";

export type LeaveSessionDeps = DetachSessionDeps &
  Pick<AppContainer, "assistantRunState" | "foregroundSessionState" | "resetInteractions">;

/**
 * Leaves the followed session the way /detach does, without stopping its run: prompts
 * waiting for it are handed over, its foreground streams/run are cleared, the selection
 * is cleared, and background notifications keep arriving for it.
 */
export async function leaveSessionOnSwitch(
  session: SessionInfo | null,
  deps: LeaveSessionDeps,
  reason: string,
): Promise<void> {
  if (session) {
    await handOverPromptQueue(session);
  }

  const wasAttached = deps.attachManager.isAttached();
  detachAttachedSession(reason, deps);
  if (!wasAttached) {
    deps.resetAggregator();
  }

  if (session) {
    clearPromptResponseMode(session.id);
    deps.foregroundSessionState.markIdle(session.id);
    deps.assistantRunState.clearRun(session.id, reason);
  }

  deps.resetInteractions(reason);
  clearSession();
}
