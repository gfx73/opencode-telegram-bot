/**
 * Rendered session/recent menu deletion rows. Each menu render gets a fresh
 * revision so old buttons cannot act on a newer page or filtered list.
 */
import type { InlineKeyboard } from "grammy";
import { t } from "../../i18n/index.js";
import { newInlineRowRevision } from "./inline-row-revision.js";
import {
  sessionDeleteAskCallbackData,
  type SessionDeleteMenuKind,
} from "../../app/services/session-delete-service.js";

export interface SessionDeleteMenuRow {
  sessionId: string;
  directory: string;
  title: string;
}

export interface SessionDeleteMenuRefresh {
  page: number;
  pageSize: number;
  query?: string | undefined;
}

export interface SessionDeleteMenuEntry {
  revision: string;
  kind: SessionDeleteMenuKind;
  rows: SessionDeleteMenuRow[];
  refresh: SessionDeleteMenuRefresh;
}

const sessionDeleteMenus = new Map<string, SessionDeleteMenuEntry>();

export function registerSessionDeleteMenu(input: {
  kind: SessionDeleteMenuKind;
  rows: SessionDeleteMenuRow[];
  refresh?: Partial<SessionDeleteMenuRefresh> | undefined;
}): SessionDeleteMenuEntry {
  let revision = newInlineRowRevision();
  for (let attempt = 0; attempt < 5 && sessionDeleteMenus.has(revision); attempt += 1) {
    revision = newInlineRowRevision();
  }
  const entry: SessionDeleteMenuEntry = {
    revision,
    kind: input.kind,
    rows: input.rows.map((row) => ({ ...row })),
    refresh: {
      page: input.refresh?.page ?? 0,
      pageSize: input.refresh?.pageSize ?? input.rows.length,
      ...(input.refresh?.query !== undefined ? { query: input.refresh.query } : {}),
    },
  };
  sessionDeleteMenus.set(revision, entry);
  if (sessionDeleteMenus.size > 200) {
    const oldest = sessionDeleteMenus.keys().next().value;
    if (typeof oldest === "string") {
      sessionDeleteMenus.delete(oldest);
    }
  }
  return entry;
}

export function getSessionDeleteMenu(revision: string): SessionDeleteMenuEntry | undefined {
  return sessionDeleteMenus.get(revision);
}

export function removeSessionDeleteMenu(revision: string): void {
  sessionDeleteMenus.delete(revision);
}

export function resetSessionDeleteMenusForTests(): void {
  sessionDeleteMenus.clear();
}

/** Append the delete button beside a session row, keeping callback data short. */
export function appendSessionDeleteButton(
  keyboard: InlineKeyboard,
  revision: string,
  index: number,
): void {
  keyboard.text(t("sessions.delete.button"), sessionDeleteAskCallbackData(revision, index));
}
