import { afterEach, describe, expect, it, vi } from "vitest";

async function loadDefinitions(serverVersion: "v1" | "v2") {
  vi.stubEnv("OPENCODE_SERVER_VERSION", serverVersion);
  vi.resetModules();
  return import("../../../src/bot/commands/definitions.js");
}

describe("bot/commands/definitions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("lists /usage and /reload right after /opencode_stop on V2", async () => {
    const { BOT_COMMANDS, BUILT_IN_COMMAND_NAMES, getLocalizedBotCommands } =
      await loadDefinitions("v2");

    const commands = BOT_COMMANDS.map(({ command }) => command);
    const stopIndex = commands.indexOf("opencode_stop");
    expect(commands.slice(stopIndex, stopIndex + 3)).toEqual(["opencode_stop", "usage", "reload"]);
    expect(getLocalizedBotCommands().map(({ command }) => command)).toEqual(commands);
    expect(BUILT_IN_COMMAND_NAMES).toContain("reload");
    expect(commands).toContain("goal");
  });

  it("leaves /reload out everywhere on V1", async () => {
    const { BOT_COMMANDS, BUILT_IN_COMMAND_NAMES, getLocalizedBotCommands } =
      await loadDefinitions("v1");

    expect(BOT_COMMANDS.map(({ command }) => command)).not.toContain("reload");
    expect(getLocalizedBotCommands().map(({ command }) => command)).not.toContain("reload");
    expect(BUILT_IN_COMMAND_NAMES).not.toContain("reload");
    expect(BOT_COMMANDS.map(({ command }) => command)).not.toContain("goal");
    expect(BUILT_IN_COMMAND_NAMES).not.toContain("goal");
  });

  it("registers the M3a/M3b Autopilot commands on every server version", async () => {
    for (const version of ["v1", "v2"] as const) {
      const { BOT_COMMANDS, BUILT_IN_COMMAND_NAMES, getLocalizedBotCommands } =
        await loadDefinitions(version);

      const commands = BOT_COMMANDS.map(({ command }) => command);
      expect(commands).toEqual(expect.arrayContaining(["jobs", "job", "ship", "merge"]));
      expect(getLocalizedBotCommands().map(({ command }) => command)).toEqual(commands);
      expect(BUILT_IN_COMMAND_NAMES).toEqual(
        expect.arrayContaining(["jobs", "job", "ship", "merge"]),
      );
      const merge = BOT_COMMANDS.find(({ command }) => command === "merge");
      expect(merge?.description).toBeTruthy();
      expect(merge?.description).not.toBe("cmd.description.merge");
    }
  });
});
