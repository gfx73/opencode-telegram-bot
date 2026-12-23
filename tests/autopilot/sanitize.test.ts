import { beforeEach, describe, expect, it } from "vitest";
import {
  NotifyModeError,
  buildReasoningPart,
  clearRegisteredAutopilotSecretsForTests,
  formatElapsed,
  formatToolGroup,
  normalizeNotifyMode,
  phaseEmoji,
  phaseLabel,
  registerAutopilotSecret,
  registerAutopilotSecrets,
  resolveJobNotifyMode,
  sanitizeLogTail,
  sanitizeText,
  sanitizeToolLine,
  shortTitle,
} from "../../src/autopilot/index.js";

beforeEach(() => {
  clearRegisteredAutopilotSecretsForTests();
});

describe("Autopilot sanitizer", () => {
  it("redacts token patterns, key/value secrets, and registered secrets", () => {
    registerAutopilotSecret("chat-id-secret");
    registerAutopilotSecrets(["short", "", "SERVER_PASSWORD_VALUE"]);
    const raw = [
      "token 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      "AUTOPILOT_TELEGRAM_BOT_TOKEN=secretvalue",
      "Authorization: Bearer abc.def",
      "ghp_abcdefghijklmnopqrstuvwxyz012345",
      '{"token":"jsonsecret"}',
      "chat 987654321 chat-id-secret SERVER_PASSWORD_VALUE",
      "\x1b[31mred\x1b[0m\x00",
    ].join(" ");

    const cleaned = sanitizeText(raw, { secrets: ["987654321"] });
    for (const secret of [
      "123456789:",
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      "secretvalue",
      "abc.def",
      "ghp_",
      "jsonsecret",
      "987654321",
      "chat-id-secret",
      "SERVER_PASSWORD_VALUE",
      "\x1b",
      "\x00",
    ]) {
      expect(cleaned).not.toContain(secret);
    }
    expect(cleaned).toContain("[redacted]");
  });

  it("preserves whitespace for streamed deltas and truncates with ellipsis", () => {
    const raw = "line one\n  indented  two\n\n\nend";
    const preserved = sanitizeText(raw, { preserveWhitespace: true, maxLength: null });
    expect(preserved).toBe(raw);
    const normalized = sanitizeText(raw);
    expect(normalized).toBe("line one\nindented two\n\nend");

    const short = sanitizeText("x".repeat(50), { maxLength: 12 });
    expect(short.length).toBeLessThanOrEqual(12);
    expect(short.endsWith("…")).toBe(true);
  });

  it("formats short titles, elapsed time, phase labels and emoji", () => {
    expect(shortTitle("\n  First line here  \nsecond")).toBe("First line here");
    expect(shortTitle("")).toBe("Autopilot task");
    expect(shortTitle("a".repeat(100), 20)).toBe(`${"a".repeat(19)}…`);
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(65)).toBe("1m 05s");
    expect(formatElapsed(3660)).toBe("1h 01m");
    expect(phaseLabel("agent_running")).toBe("Agent working");
    expect(phaseLabel("custom_phase")).toBe("Custom phase");
    expect(phaseEmoji("failed")).toBe("❌");
    expect(phaseEmoji("weird")).toBe("•");
  });

  it("validates notification modes and falls back for job files", () => {
    expect(normalizeNotifyMode(undefined)).toBe("full");
    expect(normalizeNotifyMode(" FULL ")).toBe("full");
    expect(normalizeNotifyMode("compact")).toBe("compact");
    expect(normalizeNotifyMode("SLIM")).toBe("slim");
    expect(normalizeNotifyMode("OFF")).toBe("off");
    for (const legacy of ["messages", "quiet", "progress", "verbose"]) {
      expect(() => normalizeNotifyMode(legacy)).toThrow(NotifyModeError);
      expect(resolveJobNotifyMode(legacy, "compact")).toBe("compact");
    }
    expect(resolveJobNotifyMode(undefined, "slim")).toBe("slim");
  });

  it("bounds log tails and tool groups", () => {
    const tail = sanitizeLogTail(
      ["first", "token=secret", "first", "x".repeat(300)],
      { limit: 2, maxLength: 40 },
    );
    expect(tail).toHaveLength(2);
    expect(tail[0]).toContain("[redacted]");
    expect(tail[1]!.length).toBeLessThanOrEqual(40);

    const lines = Array.from({ length: 8 }, (_, index) => `📖 read path/file-${index}.ts`);
    const group = formatToolGroup(lines, { maxLength: 80 });
    expect(group.length).toBeLessThanOrEqual(80);
    expect(group.startsWith("…\n")).toBe(true);
    expect(group).toContain("file-7.ts");
    expect(sanitizeToolLine("x".repeat(500)).length).toBeLessThanOrEqual(160);
  });

  it("builds an expandable reasoning part with tail window and entity", () => {
    const longText = `${"old ".repeat(2000)}TAIL_TOKEN`;
    const part = buildReasoningPart("Thinking", longText);
    expect(part).not.toBeNull();
    expect(part!.fallbackText.length).toBeLessThanOrEqual(4096);
    expect(part!.fallbackText).toContain("TAIL_TOKEN");
    expect(part!.fallbackText.startsWith("Thinking\n…")).toBe(true);
    expect(part!.entities).toEqual([
      {
        type: "expandable_blockquote",
        offset: "Thinking\n".length,
        length: part!.fallbackText.length - "Thinking\n".length,
      },
    ]);

    expect(buildReasoningPart("Thinking", "   ")).toBeNull();
    const secretPart = buildReasoningPart("Thinking", "token ghp_abcdefghijklmnopqrstuvwxyz012345");
    expect(secretPart!.fallbackText).not.toContain("ghp_");
    expect(secretPart!.fallbackText).toContain("[redacted]");
  });
});
