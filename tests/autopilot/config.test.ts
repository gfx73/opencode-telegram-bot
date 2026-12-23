import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAutopilotConfig } from "../../src/autopilot/config.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("Autopilot config parsing", () => {
  it("is disabled cleanly when no project roots are configured", () => {
    const config = parseAutopilotConfig({});
    expect(config.enabled).toBe(false);
    expect(config.projectRoots).toEqual([]);
    expect(config.defaultNotifyMode).toBe("full");
    expect(config.heartbeatSeconds).toBe(45);
    expect(config.pollIntervalMs).toBe(1000);
    expect(config.catchupMinutes).toBe(60);
    expect(config.statePruneDays).toBe(14);
    expect(config.scanDepth).toBe(2);
    expect(config.merge).toEqual({ timeoutMinutes: 25, pollSeconds: 15, confirmation: true });
  });

  it("parses roots with home expansion, dedupe, and fallback to PROJECT_FOLDERS_INCLUDE", () => {
    const withExplicit = parseAutopilotConfig({
      AUTOPILOT_PROJECT_ROOTS: "~/work, /tmp/a, /tmp/a",
    });
    expect(withExplicit.enabled).toBe(true);
    expect(withExplicit.projectRoots).toEqual([
      path.join(os.homedir(), "work"),
      path.resolve("/tmp/a"),
    ]);

    const fallback = parseAutopilotConfig({
      PROJECT_FOLDERS_INCLUDE: "/tmp/from-include",
    });
    expect(fallback.enabled).toBe(true);
    expect(fallback.projectRoots).toEqual([path.resolve("/tmp/from-include")]);

    const prevalidated = parseAutopilotConfig(
      { PROJECT_FOLDERS_INCLUDE: "/tmp/ignored" },
      { fallbackRoots: ["/tmp/validated"] },
    );
    expect(prevalidated.projectRoots).toEqual([path.resolve("/tmp/validated")]);
  });

  it("rejects invalid roots and invalid notify modes", () => {
    expect(() =>
      parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: "/valid,relative/path" }),
    ).toThrow(/AUTOPILOT_PROJECT_ROOTS/);
    expect(() =>
      parseAutopilotConfig({ AUTOPILOT_PROJECT_ROOTS: "/valid", AUTOPILOT_NOTIFY_MODE: "messages" }),
    ).toThrow(/notify/);
  });

  it("parses overrides and clamps poll interval", () => {
    const config = parseAutopilotConfig({
      AUTOPILOT_PROJECT_ROOTS: "/tmp/projects",
      AUTOPILOT_ENABLED: "false",
      AUTOPILOT_NOTIFY_MODE: "SLIM",
      AUTOPILOT_HEARTBEAT_SECONDS: "12.5",
      AUTOPILOT_POLL_MS: "10",
      AUTOPILOT_JOB_CATCHUP_MINUTES: "0",
      AUTOPILOT_STATE_PRUNE_DAYS: "3",
      AUTOPILOT_PROJECT_SCAN_DEPTH: "1",
      AUTOPILOT_MERGE_TIMEOUT_MINUTES: "40",
      AUTOPILOT_MERGE_POLL_SECONDS: "5",
      AUTOPILOT_MERGE_CONFIRMATION: "off",
    });
    expect(config.enabled).toBe(false);
    expect(config.defaultNotifyMode).toBe("slim");
    expect(config.heartbeatSeconds).toBe(12.5);
    expect(config.pollIntervalMs).toBe(250);
    expect(config.catchupMinutes).toBe(0);
    expect(config.statePruneDays).toBe(3);
    expect(config.scanDepth).toBe(1);
    expect(config.merge).toEqual({ timeoutMinutes: 40, pollSeconds: 5, confirmation: false });

    expect(
      parseAutopilotConfig({
        AUTOPILOT_PROJECT_ROOTS: "/tmp/projects",
        AUTOPILOT_POLL_MS: "99999",
      }).pollIntervalMs,
    ).toBe(5000);
  });

  it("falls back and clamps invalid or extreme merge settings", () => {
    expect(
      parseAutopilotConfig({
        AUTOPILOT_PROJECT_ROOTS: "/tmp/projects",
        AUTOPILOT_MERGE_TIMEOUT_MINUTES: "0",
        AUTOPILOT_MERGE_POLL_SECONDS: "-5",
      }).merge,
    ).toEqual({ timeoutMinutes: 25, pollSeconds: 15, confirmation: true });

    expect(
      parseAutopilotConfig({
        AUTOPILOT_PROJECT_ROOTS: "/tmp/projects",
        AUTOPILOT_MERGE_TIMEOUT_MINUTES: "99999",
        AUTOPILOT_MERGE_POLL_SECONDS: "99999",
      }).merge,
    ).toEqual({ timeoutMinutes: 1440, pollSeconds: 3600, confirmation: true });
  });

  it("is exposed on the upstream config object", async () => {
    vi.stubEnv("AUTOPILOT_PROJECT_ROOTS", "/tmp/autopilot-roots");
    vi.stubEnv("AUTOPILOT_NOTIFY_MODE", "compact");
    vi.resetModules();
    const { config } = await import("../../src/config.js");
    expect(config.autopilot.enabled).toBe(true);
    expect(config.autopilot.defaultNotifyMode).toBe("compact");
    expect(config.autopilot.projectRoots).toEqual([path.resolve("/tmp/autopilot-roots")]);
  });
});
