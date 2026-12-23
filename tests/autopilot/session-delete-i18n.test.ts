import { describe, expect, it } from "vitest";
import { ar } from "../../src/i18n/ar.js";
import { de } from "../../src/i18n/de.js";
import { en, type I18nDictionary, type I18nKey } from "../../src/i18n/en.js";
import { es } from "../../src/i18n/es.js";
import { fr } from "../../src/i18n/fr.js";
import { id } from "../../src/i18n/id.js";
import { it as itLocale } from "../../src/i18n/it.js";
import { ja } from "../../src/i18n/ja.js";
import { ko } from "../../src/i18n/ko.js";
import { pl } from "../../src/i18n/pl.js";
import { pt } from "../../src/i18n/pt.js";
import { ru } from "../../src/i18n/ru.js";
import { tr } from "../../src/i18n/tr.js";
import { zh } from "../../src/i18n/zh.js";

const LOCALES: Record<string, I18nDictionary> = {
  ar,
  de,
  es,
  fr,
  id,
  it: itLocale,
  ja,
  ko,
  pl,
  pt,
  ru,
  tr,
  zh,
};

const SESSION_DELETE_KEYS: I18nKey[] = [
  "sessions.delete.button",
  "sessions.delete.confirm.text",
  "sessions.delete.confirm.button",
  "sessions.delete.success",
  "sessions.delete.already_deleted",
  "sessions.delete.active_job",
  "sessions.delete.error",
  "sessions.delete.callback.unknown",
  "sessions.delete.callback.expired",
  "sessions.delete.callback.used",
  "sessions.delete.callback.foreign",
];

const PLACEHOLDER_PATTERN = /\{([a-zA-Z0-9_]+)\}/g;

function placeholders(value: string): string[] {
  return [...new Set(value.match(PLACEHOLDER_PATTERN) ?? [])].sort();
}

describe("Autopilot session delete i18n", () => {
  it("defines every session delete key in all locales with placeholder parity", () => {
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of SESSION_DELETE_KEYS) {
        expect(en[key], `en missing ${key}`).toBeTruthy();
        expect(dictionary[key], `${code} missing ${key}`).toBeTruthy();
        expect(placeholders(dictionary[key]), `${code} placeholders for ${key}`).toEqual(
          placeholders(en[key]),
        );
      }
    }
  });

  it("keeps callback-answer delete strings within Telegram's 200-character limit", () => {
    const callbackKeys: I18nKey[] = [
      "sessions.delete.already_deleted",
      "sessions.delete.active_job",
      "sessions.delete.error",
      "sessions.delete.callback.unknown",
      "sessions.delete.callback.expired",
      "sessions.delete.callback.used",
      "sessions.delete.callback.foreign",
    ];
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of callbackKeys) {
        expect(dictionary[key].length, `${code} ${key}`).toBeLessThanOrEqual(200);
      }
    }
  });
});
