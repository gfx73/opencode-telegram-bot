import { InlineKeyboard } from "grammy";
import { t } from "../../i18n/index.js";
import type { SessionListItem, SessionPage } from "../../app/services/session-list-service.js";
import type {
  SessionBrowserRow,
  SessionBrowserStatus,
} from "../../app/services/session-browser-service.js";
import { parseSessionUiMetadata } from "../../app/services/session-ui-metadata.js";
import type { BackgroundSessionNotificationKind } from "../../app/managers/background-session-manager.js";
import { newInlineRowRevision } from "./inline-row-revision.js";
import {
  SESSION_CALLBACK_PREFIX,
  buildSessionBrowserKeyboard,
  buildSessionBrowserMenuView,
  formatSessionBrowserLegend,
} from "./session-browser-menu.js";
export { SESSION_CALLBACK_PREFIX };

/** A session title never approaches this; the cap keeps a typed query sendable. */
export const SESSION_SEARCH_QUERY_MAX_LENGTH = 100;
const SESSION_PAGE_CALLBACK_PREFIX = "session:page:";
const BACKGROUND_SESSION_CALLBACK_PREFIX = "background-session:";

export type BackgroundSessionOpenKind = BackgroundSessionNotificationKind;

export interface BackgroundSessionCallbackPayload {
  sessionId: string;
  kind: BackgroundSessionOpenKind | null;
}

const BACKGROUND_SESSION_KIND_CALLBACK_MARKERS: Record<BackgroundSessionOpenKind, string> = {
  assistant_response: "a",
  question_asked: "q",
  permission_asked: "p",
  context_compacted: "c",
};

const BACKGROUND_SESSION_KIND_BY_CALLBACK_MARKER: Record<string, BackgroundSessionOpenKind> = {
  a: "assistant_response",
  q: "question_asked",
  p: "permission_asked",
  c: "context_compacted",
};

export function parseSessionPageCallback(data: string): number | null {
  if (!data.startsWith(SESSION_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const rawPage = data.slice(SESSION_PAGE_CALLBACK_PREFIX.length);
  const page = Number(rawPage);
  if (!Number.isInteger(page) || page < 0) {
    return null;
  }

  return page;
}

export function parseSessionIdCallback(data: string): string | null {
  if (!data.startsWith(SESSION_CALLBACK_PREFIX)) {
    return null;
  }

  if (data.startsWith(SESSION_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const sessionId = data.slice(SESSION_CALLBACK_PREFIX.length);
  return sessionId.length > 0 ? sessionId : null;
}

export function parseBackgroundSessionCallback(
  data: string,
): BackgroundSessionCallbackPayload | null {
  if (!data.startsWith(BACKGROUND_SESSION_CALLBACK_PREFIX)) {
    return null;
  }

  const payload = data.slice(BACKGROUND_SESSION_CALLBACK_PREFIX.length);
  const markerSeparatorIndex = payload.indexOf(":");
  if (markerSeparatorIndex < 0) {
    return payload.length > 0 ? { sessionId: payload, kind: null } : null;
  }

  const marker = payload.slice(0, markerSeparatorIndex);
  const sessionId = payload.slice(markerSeparatorIndex + 1);
  const kind = BACKGROUND_SESSION_KIND_BY_CALLBACK_MARKER[marker];
  if (!kind || sessionId.length === 0) {
    return null;
  }

  return { sessionId, kind };
}

export function buildBackgroundSessionOpenKeyboard(
  sessionId: string,
  kind: BackgroundSessionOpenKind,
): InlineKeyboard {
  const marker = BACKGROUND_SESSION_KIND_CALLBACK_MARKERS[kind];
  return new InlineKeyboard().text(
    t("background.open_session_button"),
    `${BACKGROUND_SESSION_CALLBACK_PREFIX}${marker}:${sessionId}`,
  );
}

export function bindSessionDirectories(
  sessions: ReadonlyArray<{ id: string; directory: string }>,
): Map<string, string> {
  return new Map(sessions.map(({ id, directory }) => [id, directory]));
}

function toDisplayRow(
  session: SessionListItem,
  status: SessionBrowserStatus = "idle",
): SessionBrowserRow {
  const sessionUi =
    session.sessionUi !== undefined ? session.sessionUi : parseSessionUiMetadata(session.metadata);
  return {
    session: { ...session, sessionUi },
    kind: sessionUi === null ? "chat" : "task",
    depth: 0,
    status,
    tags: sessionUi?.tags ?? [],
    readOnly: session.readOnly,
  };
}

export function buildSessionSearchView(
  sessions: SessionListItem[],
  query: string,
  page: number,
  pageSize: number,
  statuses?: Map<string, SessionBrowserStatus>,
) {
  const start = page * pageSize;
  const rowRevision = newInlineRowRevision();
  const pageSessions = sessions.slice(start, start + pageSize);
  const { keyboard, deleteRevision } = buildSessionBrowserKeyboard({
    rows: pageSessions.map((session) => toDisplayRow(session, statuses?.get(session.id))),
    scope: "project",
    page,
    pageSize,
    hasNext: sessions.length > start + pageSize,
    searchRevision: rowRevision,
    searchQuery: query,
    showSearchButton: false,
  });
  keyboard
    .text(t("sessions.search.again"), "session:search:again")
    .text(t("sessions.search.cancel"), "session:search:cancel");
  const heading =
    sessions.length === 0
      ? t("sessions.search.no_results", { query })
      : page === 0
        ? t("sessions.search.results", { query })
        : t("sessions.search.results_page", { query, page: page + 1 });
  const text = sessions.length === 0 ? heading : `${heading}\n\n${formatSessionBrowserLegend()}`;
  return { text, keyboard, rowRevision, deleteRevision };
}

export function buildSessionSelectionMenuView(
  pageData: SessionPage,
  pageSize: number,
): { text: string; keyboard: InlineKeyboard; deleteRevision: string } {
  return buildSessionBrowserMenuView({
    scope: "project",
    page: pageData.page,
    pageSize,
    hasNext: pageData.hasNext,
    rows: pageData.sessions.map((session) => toDisplayRow(session)),
  });
}
