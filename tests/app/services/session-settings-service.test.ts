import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@opencode-ai/sdk/v2";
import type { ModelInfo } from "../../../src/app/types/model.js";

const selectAgent = vi.hoisted(() => vi.fn());
const storedModel = vi.hoisted(() => ({
  current: { providerID: "opencode", modelID: "big-pickle", variant: "default" } as ModelInfo,
}));
const selectModel = vi.hoisted(() =>
  vi.fn((model: ModelInfo) => {
    storedModel.current = model;
  }),
);
const resolveModelToAdopt = vi.hoisted(() => vi.fn());
const isSessionReadOnly = vi.hoisted(() => vi.fn());

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  selectAgent,
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: () => storedModel.current,
  resolveModelToAdopt,
  selectModel,
}));

vi.mock("../../../src/app/services/folder-presence-service.js", () => ({
  isSessionReadOnly,
}));

import { applySessionSettings } from "../../../src/app/services/session-settings-service.js";
import {
  clearSessionMetadataCache,
  rememberSessionMetadata,
} from "../../../src/app/services/session-metadata-cache.js";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "session-1",
    slug: "session-1",
    projectID: "project-1",
    directory: "D:\\Projects\\Repo",
    title: "Session 1",
    version: "1.0.0",
    time: { created: 1, updated: 2 },
    ...overrides,
  } as Session;
}

describe("app/services/session-settings-service", () => {
  beforeEach(() => {
    selectAgent.mockClear();
    selectModel.mockClear();
    storedModel.current = { providerID: "opencode", modelID: "big-pickle", variant: "default" };
    resolveModelToAdopt.mockReset();
    resolveModelToAdopt.mockImplementation(async (model: unknown) => model);
    isSessionReadOnly.mockReset().mockResolvedValue(false);
    clearSessionMetadataCache();
  });

  it("adopts the agent and the model a session carries", async () => {
    await applySessionSettings(
      makeSession({
        agent: "plan",
        model: { providerID: "opencode-go", id: "deepseek-v4-flash", variant: "high" },
      }),
    );

    expect(selectAgent).toHaveBeenCalledWith("plan");
    expect(selectModel).toHaveBeenCalledWith({
      providerID: "opencode-go",
      modelID: "deepseek-v4-flash",
      variant: "high",
    });
  });

  it("changes only the agent when the session carries no model", async () => {
    await applySessionSettings(makeSession({ agent: "plan" }));

    expect(selectAgent).toHaveBeenCalledWith("plan");
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("changes only the model when the session carries no agent", async () => {
    await applySessionSettings(
      makeSession({ model: { providerID: "opencode-go", id: "deepseek-v4-flash" } }),
    );

    expect(selectAgent).not.toHaveBeenCalled();
    expect(selectModel).toHaveBeenCalledWith({
      providerID: "opencode-go",
      modelID: "deepseek-v4-flash",
      variant: "default",
    });
  });

  it("stores a model without a variant at the default variant", async () => {
    await applySessionSettings(
      makeSession({ model: { providerID: "opencode-go", id: "deepseek-v4-flash" } }),
    );

    expect(selectModel).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "default" }),
    );
  });

  it("leaves the current settings untouched for a session that was never prompted", async () => {
    await applySessionSettings(makeSession());

    expect(selectAgent).not.toHaveBeenCalled();
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("ignores a model that names no provider or no id", async () => {
    await applySessionSettings(makeSession({ model: { providerID: "", id: "" } }));

    expect(selectModel).not.toHaveBeenCalled();
  });

  it("stores the config model at the default variant instead of one OpenCode no longer offers", async () => {
    resolveModelToAdopt.mockResolvedValue({ providerID: "opencode", modelID: "big-pickle" });

    await applySessionSettings(
      makeSession({
        agent: "plan",
        model: { providerID: "opencode-go", id: "glm-5.3-flash", variant: "high" },
      }),
    );

    expect(resolveModelToAdopt).toHaveBeenCalledWith({
      providerID: "opencode-go",
      modelID: "glm-5.3-flash",
    });
    expect(selectAgent).toHaveBeenCalledWith("plan");
    expect(selectModel).toHaveBeenCalledWith({
      providerID: "opencode",
      modelID: "big-pickle",
      variant: "default",
    });
  });

  it("leaves the selected model as it is when nothing offered can replace the session's", async () => {
    resolveModelToAdopt.mockResolvedValue(null);

    await applySessionSettings(
      makeSession({
        agent: "plan",
        model: { providerID: "opencode-go", id: "glm-5.3-flash" },
      }),
    );

    expect(selectAgent).toHaveBeenCalledWith("plan");
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("reports a change when the session carries another model or variant", async () => {
    await expect(
      applySessionSettings(
        makeSession({ model: { providerID: "opencode-go", id: "glm-5.3-flash" } }),
      ),
    ).resolves.toBe(true);

    await expect(
      applySessionSettings(
        makeSession({ model: { providerID: "opencode-go", id: "glm-5.3-flash", variant: "high" } }),
      ),
    ).resolves.toBe(true);
  });

  it("reports no change for the model already selected or a session with none", async () => {
    await expect(
      applySessionSettings(makeSession({ model: { providerID: "opencode", id: "big-pickle" } })),
    ).resolves.toBe(false);

    await expect(applySessionSettings(makeSession({ agent: "plan" }))).resolves.toBe(false);
    await expect(applySessionSettings(makeSession())).resolves.toBe(false);
  });

  it("does not adopt a noninteractive task session's agent or model into chat settings", async () => {
    rememberSessionMetadata({
      id: "task-1",
      metadata: { sessionUi: { origin: "chat-1", interactive: false, tags: ["queue"] } },
    });

    await expect(
      applySessionSettings(
        makeSession({
          id: "task-1",
          agent: "autopilot-worker",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        }),
      ),
    ).resolves.toBe(false);

    expect(selectAgent).not.toHaveBeenCalled();
    expect(selectModel).not.toHaveBeenCalled();

    rememberSessionMetadata({ id: "chat-1", metadata: {} });
    await expect(
      applySessionSettings(
        makeSession({
          id: "chat-1",
          agent: "build",
          model: { providerID: "opencode", id: "chat-model" },
        }),
      ),
    ).resolves.toBe(true);

    expect(selectAgent).toHaveBeenCalledExactlyOnceWith("build");
    expect(selectModel).toHaveBeenCalledExactlyOnceWith({
      providerID: "opencode",
      modelID: "chat-model",
      variant: "default",
    });
  });

  it("does not adopt agent or model from a read-only missing-folder session", async () => {
    isSessionReadOnly.mockResolvedValue(true);

    await expect(
      applySessionSettings(
        makeSession({
          id: "readonly-1",
          agent: "autopilot-worker",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        }),
      ),
    ).resolves.toBe(false);

    expect(isSessionReadOnly).toHaveBeenCalledWith(expect.objectContaining({ id: "readonly-1" }));
    expect(selectAgent).not.toHaveBeenCalled();
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("skips a read-only session when the caller already confirmed its folder is gone", async () => {
    await expect(
      applySessionSettings(makeSession({ id: "readonly-2", agent: "autopilot-worker" }), {
        readOnly: true,
      }),
    ).resolves.toBe(false);

    expect(isSessionReadOnly).not.toHaveBeenCalled();
    expect(selectAgent).not.toHaveBeenCalled();
    expect(selectModel).not.toHaveBeenCalled();
  });
});
