import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSessionBrowserMenuView,
  SESSION_BROWSER_STATUS_GLYPHS,
} from "../../../src/bot/menus/session-browser-menu.js";
import { buildSessionSearchView } from "../../../src/bot/menus/session-selection-menu.js";
import type {
  SessionBrowserPage,
  SessionBrowserRow,
} from "../../../src/app/services/session-browser-service.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  currentSessionId: undefined as string | undefined,
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentSession: () =>
    mocked.currentSessionId
      ? { id: mocked.currentSessionId, title: "Current", directory: "/repo" }
      : undefined,
}));

function row(id: string, overrides: Partial<SessionBrowserRow> = {}): SessionBrowserRow {
  return {
    session: {
      id,
      title: `Title ${id}`,
      directory: "/repo",
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
      metadata: { sessionUi: { tags: [] } },
      sessionUi: { tags: [] },
    },
    kind: "chat",
    depth: 0,
    status: "idle",
    tags: [],
    readOnly: false,
    ...overrides,
  };
}

function page(overrides: Partial<SessionBrowserPage> = {}): SessionBrowserPage {
  return {
    scope: "project",
    page: 0,
    pageSize: 10,
    hasNext: false,
    rows: [row("ses_chat")],
    ...overrides,
  };
}

function buttons(view: {
  keyboard: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> };
}) {
  return view.keyboard.inline_keyboard.flat();
}

describe("bot/menus/session-browser-menu", () => {
  beforeEach(() => {
    mocked.currentSessionId = undefined;
  });

  it("renders status glyphs, tags, nesting and paging in project scope", () => {
    mocked.currentSessionId = "ses_chat";
    const view = buildSessionBrowserMenuView(
      page({
        page: 1,
        pageSize: 2,
        hasNext: true,
        rows: [
          row("ses_chat", {
            status: "running",
            tags: ["queue", "issue:16"],
          }),
          row("task-1", {
            kind: "task",
            depth: 1,
            status: "permission",
            tags: ["child"],
          }),
        ],
      }),
    );

    const all = buttons(view);
    expect(view.text).toBe(t("sessions.select_page", { page: 2 }));
    expect(all[0]?.callback_data).toBe("session:search");
    expect(all[1]?.callback_data).toBe("session:ses_chat");
    expect(all[1]?.text).toContain(SESSION_BROWSER_STATUS_GLYPHS.running);
    expect(all[1]?.text).toContain(t("sessions.current_marker"));
    expect(all[1]?.text).toContain("Title ses_chat");
    expect(all[1]?.text).toContain("#queue #issue:16");
    expect(all[3]?.callback_data).toBe("session:task-1");
    expect(all[3]?.text).toContain("↳");
    expect(all[3]?.text).toContain(SESSION_BROWSER_STATUS_GLYPHS.permission);
    expect(all[3]?.text).toContain("#child");
    expect(all.some((button) => button.callback_data === "session:page:0")).toBe(true);
    expect(all.some((button) => button.callback_data === "session:page:2")).toBe(true);
    expect(all.some((button) => button.callback_data?.startsWith("autopilot:sdel:ask:"))).toBe(
      true,
    );
  });

  it("renders a localized read-only badge on missing-folder rows in both scopes", () => {
    const goneSession = {
      id: "ses_gone",
      title: "Gone",
      directory: "/gone",
      time: { created: 1, updated: 1 },
      sessionUi: { tags: [] },
    };
    const projectView = buildSessionBrowserMenuView(
      page({
        rows: [row("ses_gone", { readOnly: true, session: goneSession })],
      }),
    );
    const projectButton = buttons(projectView).find(
      (button) => button.callback_data === "session:ses_gone",
    );
    expect(projectButton?.text).toContain(t("sessions.read_only_badge"));

    const allView = buildSessionBrowserMenuView(
      page({
        scope: "all",
        pageSize: 1,
        rows: [row("ses_gone", { readOnly: true, session: goneSession })],
      }),
    );
    const allButton = buttons(allView).find((button) => button.callback_data === "recent:0");
    expect(allButton?.text).toContain(t("sessions.read_only_badge"));
    expect(allButton && [...allButton.text].length <= 64).toBe(true);
  });

  it("renders the read-only badge on read-only search results", () => {
    const view = buildSessionSearchView(
      [
        {
          id: "ses_gone",
          title: "Gone match",
          directory: "/gone",
          time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
          sessionUi: null,
          readOnly: true,
        },
      ],
      "gone",
      0,
      10,
    );
    const result = view.keyboard.inline_keyboard
      .flat()
      .find(
        (button) =>
          "callback_data" in button &&
          button.callback_data?.startsWith("session:search:result:"),
      );
    expect(result?.text).toContain(t("sessions.read_only_badge"));
  });

  it("renders all-project rows with the recent style, project names and orphan tag", () => {
    const view = buildSessionBrowserMenuView(
      page({
        scope: "all",
        page: 1,
        pageSize: 2,
        hasNext: true,
        rows: [
          row("ses_chat", {
            session: {
              id: "ses_chat",
              title: "Chat",
              directory: "/projects/alpha",
              time: { created: 1, updated: 1 },
              sessionUi: { tags: ["queue"] },
            },
            status: "question",
            tags: ["queue"],
          }),
          row("orphan", {
            session: {
              id: "orphan",
              title: "Orphan task",
              directory: "/projects/beta",
              time: { created: 1, updated: 1 },
              sessionUi: { tags: ["work"] },
            },
            kind: "root_task",
            status: "unread",
            tags: ["work", "orphan"],
          }),
        ],
      }),
    );

    const all = buttons(view);
    expect(view.text).toContain(t("recent.heading"));
    expect(view.text).toContain(`🔔 ${t("recent.status.unread")}`);
    expect(all[0]).toMatchObject({ callback_data: "recent:0" });
    expect(all[0]?.text).toContain(`${SESSION_BROWSER_STATUS_GLYPHS.question} [alpha]`);
    expect(all[0]?.text).toContain("Chat");
    expect(all[0]?.text).toContain("#queue");
    expect(all[2]).toMatchObject({ callback_data: "recent:1" });
    expect(all[2]?.text).toContain(`${SESSION_BROWSER_STATUS_GLYPHS.unread} [beta]`);
    expect(all[2]?.text).toContain("Orphan task");
    expect(all[2]?.text).toContain("#work #orphan");
    expect(all.some((button) => button.callback_data === "session:page:0")).toBe(true);
    expect(all.some((button) => button.callback_data === "session:page:2")).toBe(true);
    expect(all.some((button) => button.callback_data?.startsWith("autopilot:sdel:ask:"))).toBe(
      true,
    );
  });

  it("renders nested all-project tasks indented under their chat row", () => {
    const view = buildSessionBrowserMenuView(
      page({
        scope: "all",
        rows: [
          row("ses_chat", {
            session: {
              id: "ses_chat",
              title: "Chat",
              directory: "/repo",
              time: { created: 1, updated: 1 },
              sessionUi: {},
            },
          }),
          row("task", {
            session: {
              id: "task",
              title: "Nested task",
              directory: "/repo",
              time: { created: 1, updated: 1 },
              sessionUi: { origin: "ses_chat" },
            },
            kind: "task",
            depth: 1,
            status: "running",
          }),
        ],
      }),
    );

    const all = buttons(view);
    expect(all[0]?.callback_data).toBe("recent:0");
    expect(all[2]?.callback_data).toBe("recent:1");
    expect(all[2]?.text).toContain("↳");
    expect(all[2]?.text).toContain(SESSION_BROWSER_STATUS_GLYPHS.running);
  });
});
