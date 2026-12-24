import { InlineKeyboard } from "grammy";
import { getDateLocale, t } from "../../i18n/index.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import type {
  SessionBrowserPage,
  SessionBrowserRow,
  SessionBrowserScope,
  SessionBrowserStatus,
} from "../../app/services/session-browser-service.js";
import { getCurrentSession } from "../../app/stores/settings-store.js";
import { sessionDeletePickCallbackData } from "../../app/services/session-delete-service.js";
import { getProjectFolderName } from "./project-selection-menu.js";
import { resolveProjectName } from "./project-name.js";
import { registerSessionDeleteMenu } from "./session-delete-menu.js";

export const SESSION_CALLBACK_PREFIX = "session:";
export const RECENT_CALLBACK_PREFIX = "recent:";

export const SESSION_BROWSER_STATUS_GLYPHS: Record<SessionBrowserStatus, string> = {
  running: "⏳",
  idle: "○",
  question: "❓",
  permission: "🔐",
  unread: "🔔",
};

const MAX_BUTTON_LABEL_LENGTH = 64;

function limitChars(value: string, max: number): string {
  const chars = [...value];
  if (chars.length <= max) return value;
  return max > 1 ? `${chars.slice(0, max - 1).join("")}…` : "";
}

function shortenProject(name: string): string {
  if ([...name].length <= 40) return name;
  const segments = name.split("/");
  const shorten = (segment: string, max: number, tail = Math.floor((max - 1) / 2)) => {
    const chars = [...segment];
    return chars.length <= max
      ? segment
      : `${chars.slice(0, max - tail - 1).join("")}…${chars.slice(-tail).join("")}`;
  };
  if (segments.length === 1) return shorten(name, 40);
  const first = shorten(segments[0]!, 24, 18);
  const last = shorten(segments.at(-1)!, segments.length === 2 ? 15 : 13);
  return segments.length === 2 ? `${first}/${last}` : `${first}/…/${last}`;
}

function projectLabels(names: string[]): string[] {
  const shortened = names.map(shortenProject);
  return names.map((name, index) => {
    if (
      !shortened.some(
        (other, otherIndex) =>
          otherIndex !== index && other === shortened[index] && names[otherIndex] !== name,
      )
    ) {
      return shortened[index]!;
    }
    const parent = name.slice(0, name.lastIndexOf("/"));
    const others = names.filter((other) => other !== name);
    const folder = shortenProject(name.split("/").at(-1) ?? name).slice(0, 12);
    for (const other of others) {
      let difference = 0;
      while (difference < parent.length && parent[difference] === other[difference]) difference++;
      const start = Math.max(0, difference - 8);
      const excerpt = parent.slice(start, start + 22);
      if (excerpt && others.every((candidate) => !candidate.includes(excerpt))) {
        return `…${excerpt}…/${folder}`;
      }
    }
    for (let size = Math.min(22, parent.length); size > 0; size--) {
      for (let start = parent.length - size; start >= 0; start--) {
        const excerpt = parent.slice(start, start + size);
        if (others.every((other) => !other.includes(excerpt))) {
          return `…${excerpt}…/${folder}`;
        }
      }
    }
    return `${shortened[index]!.slice(0, 34)}…${index + 1}`;
  });
}

function projectNames(rows: SessionBrowserRow[]): string[] {
  const directories = [...new Set(rows.map((row) => row.session.directory))];
  const names = new Map(
    directories.map((directory) => [directory, resolveProjectName(directory, directories)]),
  );
  return rows.map(
    (row) => names.get(row.session.directory) ?? getProjectFolderName(row.session.directory),
  );
}

function tagsText(row: SessionBrowserRow): string {
  return row.tags.map((tag) => `#${tag}`).join(" ");
}

function taskPrefix(row: SessionBrowserRow): string {
  if (row.kind === "chat") {
    return "";
  }
  const task = t("sessions.browser.task");
  return row.depth > 0 ? `↳ ${task} ` : `[${task}] `;
}

function readOnlyPrefix(row: SessionBrowserRow): string {
  return row.readOnly ? `${t("sessions.read_only_badge")} ` : "";
}

function formatProjectRowLabel(
  row: SessionBrowserRow,
  absoluteIndex: number,
  locale: string,
  currentSessionId: string | undefined,
): string {
  const date = new Date(row.session.time?.created ?? 0).toLocaleDateString(locale);
  const marker = row.session.id === currentSessionId ? `${t("sessions.current_marker")} ` : "";
  const glyph = SESSION_BROWSER_STATUS_GLYPHS[row.status];
  const prefix = `${absoluteIndex}. ${glyph} ${marker}${taskPrefix(row)}${readOnlyPrefix(row)}`;
  const title = formatSessionTitle(row.session.title);
  const tags = tagsText(row);
  const suffix = `${tags ? ` ${tags}` : ""} (${date})`;
  const budget = MAX_BUTTON_LABEL_LENGTH - [...prefix].length - [...suffix].length;
  if ([...title].length <= budget) {
    return `${prefix}${title}${suffix}`;
  }
  if (budget >= 8) {
    return `${prefix}${limitChars(title, budget)}${suffix}`;
  }
  return limitChars(`${prefix}${title}${suffix}`, MAX_BUTTON_LABEL_LENGTH);
}

function formatRecentRowLabel(row: SessionBrowserRow, projectName: string): string {
  const glyph = SESSION_BROWSER_STATUS_GLYPHS[row.status];
  const prefix = `${glyph} [${projectName}] ${taskPrefix(row)}${readOnlyPrefix(row)}`;
  const title = formatSessionTitle(row.session.title);
  const tagsValue = tagsText(row);
  const tags = tagsValue ? ` ${tagsValue}` : "";
  const prefixLength = [...prefix].length;
  if (prefixLength >= MAX_BUTTON_LABEL_LENGTH) {
    return limitChars(`${prefix}${title}${tags}`, MAX_BUTTON_LABEL_LENGTH);
  }
  const tagsBudget = Math.min(
    [...tags].length,
    Math.max(0, MAX_BUTTON_LABEL_LENGTH - prefixLength - 8),
  );
  const fittedTags = [...tags].length > tagsBudget ? limitChars(tags, tagsBudget) : tags;
  const titleBudget = Math.max(0, MAX_BUTTON_LABEL_LENGTH - prefixLength - [...fittedTags].length);
  return `${prefix}${limitChars(title, titleBudget)}${fittedTags}`;
}

function statusLegend(): string {
  return `⏳ ${t("recent.running")} · ○ ${t("recent.idle")} · 🔔 ${t("recent.status.unread")} · ❓ ${t("recent.question")} · 🔐 ${t("recent.permission")}`;
}

export function formatSessionBrowserLegend(): string {
  return t("sessions.browser.legend", { task: t("sessions.browser.task") });
}

function formatBrowserMenuText(scope: SessionBrowserScope, page: number): string {
  const heading =
    scope === "all"
      ? t("recent.heading")
      : page === 0
        ? t("sessions.select")
        : t("sessions.select_page", { page: page + 1 });
  return [heading, "", statusLegend(), formatSessionBrowserLegend()].join("\n");
}

export interface SessionBrowserKeyboardInput {
  rows: SessionBrowserRow[];
  scope: SessionBrowserScope;
  page: number;
  pageSize: number;
  hasNext: boolean;
  searchRevision?: string | undefined;
  searchQuery?: string | undefined;
  showSearchButton?: boolean | undefined;
}

export interface SessionBrowserMenuView {
  text: string;
  keyboard: InlineKeyboard;
  deleteRevision: string;
}

export function buildSessionBrowserKeyboard(input: SessionBrowserKeyboardInput): {
  keyboard: InlineKeyboard;
  deleteRevision: string;
} {
  const keyboard = new InlineKeyboard();
  const locale = getDateLocale();
  const currentSessionId =
    !input.searchRevision && input.scope === "all" ? undefined : getCurrentSession()?.id;
  const deleteKind = input.searchRevision
    ? "session-search"
    : input.scope === "all"
      ? "recent"
      : "session";
  const deleteMenu = registerSessionDeleteMenu({
    kind: deleteKind,
    rows: input.rows.map((row) => ({
      sessionId: row.session.id,
      directory: row.session.directory,
      title: row.session.title,
    })),
    refresh: {
      page: input.page,
      pageSize: input.pageSize,
      ...(input.searchQuery !== undefined ? { query: input.searchQuery } : {}),
    },
  });

  if (!input.searchRevision && input.scope === "project" && input.showSearchButton !== false) {
    keyboard.text(t("sessions.search.button"), "session:search").row();
  }

  const recentProjectNames =
    !input.searchRevision && input.scope === "all" ? projectLabels(projectNames(input.rows)) : [];

  input.rows.forEach((row, index) => {
    const callbackData = input.searchRevision
      ? `session:search:result:${input.searchRevision}:${input.page * input.pageSize + index}`
      : input.scope === "all"
        ? `${RECENT_CALLBACK_PREFIX}${index}`
        : `${SESSION_CALLBACK_PREFIX}${row.session.id}`;
    const label =
      !input.searchRevision && input.scope === "all"
        ? formatRecentRowLabel(row, recentProjectNames[index] ?? "")
        : formatProjectRowLabel(
            row,
            input.page * input.pageSize + index + 1,
            locale,
            currentSessionId,
          );
    keyboard.text(label, callbackData).row();
  });

  const pagePrefix = input.searchRevision ? "session:search:page:" : "session:page:";
  if (input.page > 0) {
    keyboard.text(t("sessions.button.prev_page"), `${pagePrefix}${input.page - 1}`);
  }
  if (input.hasNext) {
    keyboard.text(t("sessions.button.next_page"), `${pagePrefix}${input.page + 1}`);
  }
  if (input.page > 0 || input.hasNext) {
    keyboard.row();
  }

  if (input.rows.length > 0) {
    keyboard
      .text(t("sessions.delete.menu_button"), sessionDeletePickCallbackData(deleteMenu.revision))
      .row();
  }

  return { keyboard, deleteRevision: deleteMenu.revision };
}

export function buildSessionBrowserMenuView(page: SessionBrowserPage): SessionBrowserMenuView {
  const { keyboard, deleteRevision } = buildSessionBrowserKeyboard({
    rows: page.rows,
    scope: page.scope,
    page: page.page,
    pageSize: page.pageSize,
    hasNext: page.hasNext,
  });
  return {
    text: formatBrowserMenuText(page.scope, page.page),
    keyboard,
    deleteRevision,
  };
}
