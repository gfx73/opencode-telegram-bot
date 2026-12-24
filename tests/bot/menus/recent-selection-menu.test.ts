import { describe, expect, it } from "vitest";
import { buildRecentMenu } from "../../../src/bot/menus/recent-selection-menu.js";
import type { RecentSession } from "../../../src/app/services/recent-sessions-service.js";
import { parseSessionDeleteCallback } from "../../../src/app/services/session-delete-service.js";
import { t } from "../../../src/i18n/index.js";

const row = (id: string, directory: string, status: RecentSession["status"]): RecentSession => ({
  session: { id, directory, title: "A".repeat(100) } as RecentSession["session"], status,
});

function callbackDataOf(button: object): string | undefined {
  const data = (button as { callback_data?: unknown }).callback_data;
  return typeof data === "string" ? data : undefined;
}

describe("recent session buttons", () => {
  it("disambiguates duplicate folder names and bounds titles and callbacks", () => {
    const { keyboard, text } = buildRecentMenu([
      row("x".repeat(100), "/alpha/shared", "running"),
      row("y".repeat(100), "/beta/shared", "question"),
      row("z", "/third", "permission"),
      row("i", "/idle", "idle"),
    ]);
    const all = keyboard.inline_keyboard.flat();
    const rowButtons = all.filter((button) => callbackDataOf(button)?.startsWith("recent:"));
    expect(rowButtons[0]?.text).toContain("⏳ [alpha/shared]");
    expect(rowButtons[1]?.text).toContain("❓ [beta/shared]");
    expect(rowButtons[2]?.text).toContain("🔐 [third]");
    expect(rowButtons[3]?.text).toContain("○ [idle]");
    expect(rowButtons.every((button) => button && [...button.text].length <= 64)).toBe(true);
    expect(rowButtons.map(callbackDataOf)).toEqual([
      "recent:0",
      "recent:1",
      "recent:2",
      "recent:3",
    ]);
    expect(all.every((button) => [...button.text].length <= 64)).toBe(true);
    const deleteButtons = all.filter((button) =>
      callbackDataOf(button)?.startsWith("sdel:pick:"),
    );
    expect(deleteButtons).toHaveLength(1);
    expect(parseSessionDeleteCallback(callbackDataOf(deleteButtons[0]!))).toMatchObject({
      action: "pick",
    });
    expect(text).toContain("⏳");
    expect(text).toContain("🔐");
    expect(text).toContain(t("sessions.browser.legend", { task: t("sessions.browser.task") }));
  });

  it("keeps the differing parent segment visible when project paths are long", () => {
    const { keyboard } = buildRecentMenu([
      row("a", "/work/very-long-common-prefix-northern-folder/shared-repository-with-a-long-name", "idle"),
      row("b", "/work/very-long-common-prefix-southern-folder/shared-repository-with-a-long-name", "idle"),
    ]);
    const labels = keyboard.inline_keyboard
      .flat()
      .filter((button) => callbackDataOf(button)?.startsWith("recent:"))
      .map((button) => button.text);
    expect(labels[0]).toContain("northern");
    expect(labels[1]).toContain("southern");
    expect(keyboard.inline_keyboard.flat().every((button) => [...button.text].length <= 64)).toBe(true);
  });

  it("retains the difference inside a long parent segment", () => {
    const prefix = "/work/aaaaa";
    const suffix = `${"b".repeat(40)}/shared`;
    const { keyboard } = buildRecentMenu([
      row("a", `${prefix}NORTH${suffix}`, "idle"),
      row("b", `${prefix}SOUTH${suffix}`, "idle"),
    ]);
    const labels = keyboard.inline_keyboard
      .flat()
      .filter((button) => callbackDataOf(button)?.startsWith("recent:"))
      .map((button) => button.text);
    expect(labels[0]).toContain("NORTH");
    expect(labels[1]).toContain("SOUTH");
    expect(keyboard.inline_keyboard.flat().every((button) => [...button.text].length <= 64)).toBe(true);
  });

  it("distinguishes three paths sharing an early difference but diverging again later", () => {
    const base = "/work/aaaaa";
    const tail = `${"b".repeat(40)}/shared`;
    const { keyboard } = buildRecentMenu([
      row("a", `${base}NORTH${tail}`, "idle"),
      row("b", `${base}SOUTH${"b".repeat(20)}WEST${"b".repeat(20)}/shared`, "idle"),
      row("c", `${base}SOUTH${"b".repeat(20)}EAST${"b".repeat(20)}/shared`, "idle"),
    ]);
    const labels = keyboard.inline_keyboard
      .flat()
      .filter((button) => callbackDataOf(button)?.startsWith("recent:"))
      .map((button) => button.text);
    expect(new Set(labels).size).toBe(3);
    expect(keyboard.inline_keyboard.flat().every((button) => [...button.text].length <= 64)).toBe(true);
  });

  it("shows an unread reply with its own symbol in the buttons and the legend", () => {
    const { keyboard, text } = buildRecentMenu([row("u", "/repo", "unread")]);
    expect(
      keyboard.inline_keyboard
        .flat()
        .find((button) => callbackDataOf(button) === "recent:0")?.text,
    ).toContain("🔔 [repo]");
    expect(text).toContain(`🔔 ${t("recent.status.unread")}`);
  });

  it("shows a session OpenCode has not named yet as a new session", () => {
    const { keyboard } = buildRecentMenu([
      { session: { id: "a", directory: "/repo", title: "" } as RecentSession["session"], status: "idle" },
    ]);
    expect(
      keyboard.inline_keyboard
        .flat()
        .find((button) => callbackDataOf(button) === "recent:0")?.text,
    ).toBe(`○ [repo] ${t("pinned.default_session_title")}`);
  });
});
