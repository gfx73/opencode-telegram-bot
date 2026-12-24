import type { AppContainer } from "../bootstrap/app-container.js";
import { logger } from "../../utils/logger.js";
import {
  reconcileBusyStateNow,
  type BusyReconciliationDeps,
} from "./busy-reconciliation-service.js";
import { getCurrentSession } from "../stores/settings-store.js";

export type ForegroundBusyDeps = Pick<AppContainer, "attachManager" | "foregroundSessionState">;

export type RunControlDeps = ForegroundBusyDeps & BusyReconciliationDeps;

function attachedSnapshot(deps: ForegroundBusyDeps) {
  const manager = deps.attachManager as Partial<AppContainer["attachManager"]>;
  return typeof manager.getSnapshot === "function" ? manager.getSnapshot() : null;
}

function currentSessionId(): string | undefined {
  try {
    const session = (getCurrentSession as (() => { id?: string } | undefined) | undefined)?.();
    return session?.id;
  } catch {
    // Partial test doubles may omit the settings export; the attached session still applies.
    return undefined;
  }
}

function hasForegroundSessionBusy(deps: ForegroundBusyDeps, sessionId: string): boolean {
  const state = deps.foregroundSessionState as Partial<AppContainer["foregroundSessionState"]>;
  if (typeof state.getBusySessions === "function") {
    return state.getBusySessions().some((session) => session.sessionId === sessionId);
  }
  return typeof state.isBusy === "function" ? state.isBusy() : false;
}

/** Whether the given session is running either as the attached or a tracked busy session. */
export function isSessionBusy(
  deps: ForegroundBusyDeps,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) {
    return false;
  }

  const attached = attachedSnapshot(deps);
  if (attached?.sessionId === sessionId && attached.busy) {
    return true;
  }

  return hasForegroundSessionBusy(deps, sessionId);
}

/**
 * Whether the session the user is currently following is busy. Work running in another
 * session stays in the background and never blocks the current session.
 */
export function isForegroundBusy(deps: ForegroundBusyDeps): boolean {
  const attached = attachedSnapshot(deps);
  const sessionId = currentSessionId() ?? attached?.sessionId;
  if (!sessionId) {
    // No session selected or attached yet: keep treating a tracked busy session as
    // foreground, as during session creation.
    return (
      deps.foregroundSessionState.isBusy() ||
      (typeof deps.attachManager.isBusy === "function" && deps.attachManager.isBusy())
    );
  }

  return isSessionBusy(deps, sessionId);
}

function getBusyDirectories(deps: ForegroundBusyDeps): string[] {
  const directories = new Set<string>();

  for (const session of deps.foregroundSessionState.getBusySessions()) {
    directories.add(session.directory);
  }

  const attached = attachedSnapshot(deps);
  if (attached?.busy) {
    directories.add(attached.directory);
  }

  return [...directories];
}

export async function reconcileForegroundBusyState(deps: RunControlDeps): Promise<void> {
  if (!isForegroundBusy(deps)) {
    return;
  }

  for (const directory of getBusyDirectories(deps)) {
    try {
      await reconcileBusyStateNow(directory, deps);
    } catch (error) {
      logger.warn("[BusyGuard] Failed to reconcile foreground busy state", error);
    }
  }
}
