import { beforeEach, describe, expect, it } from "vitest";
import type { Context } from "grammy";
import { resolveInteractionGuardDecision } from "../../../src/bot/middleware/interaction-guard-decision.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

let deps: AppContainer;

function createContext(text: string): Context {
  return {
    message: { text },
  } as unknown as Context;
}

beforeEach(() => {
  deps = createTestAppContainer();
  deps.interactionManager.clear("test_setup");
});

describe("interaction guard: Autopilot M3a commands", () => {
  it.each(["/jobs", "/jobs all", "/job abc", "/ship fix the widget", "/merge 16"])(
    "allows %s while the agent is busy and no interaction is active",
    (text) => {
      deps.foregroundSessionState.markBusy("session-1", "/repo");

      const decision = resolveInteractionGuardDecision(createContext(text), deps);

      expect(decision.allow).toBe(true);
      expect(decision.busy).toBe(true);
    },
  );

  it("does not allow /ship or /merge to bypass a pending permission or question", () => {
    deps.foregroundSessionState.markBusy("session-1", "/repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    for (const text of ["/ship fix it", "/jobs", "/job abc", "/merge 16"]) {
      const decision = resolveInteractionGuardDecision(createContext(text), deps);
      expect(decision.allow).toBe(false);
      expect(decision.reason).toBe("command_not_allowed");
    }
  });

  it("blocks the new commands over a pending question", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    for (const text of ["/jobs", "/job abc", "/ship fix it", "/merge 16"]) {
      const decision = resolveInteractionGuardDecision(createContext(text), deps);
      expect(decision.allow).toBe(false);
      expect(decision.reason).toBe("command_not_allowed");
    }
  });

  it("blocks the new commands while an inline menu is active", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
    });

    for (const text of ["/jobs", "/job abc", "/ship fix it", "/merge 16"]) {
      const decision = resolveInteractionGuardDecision(createContext(text), deps);
      expect(decision.allow).toBe(false);
      expect(decision.reason).toBe("command_not_allowed");
    }
  });
});
