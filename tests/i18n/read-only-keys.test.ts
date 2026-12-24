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

const READ_ONLY_KEYS: I18nKey[] = ["sessions.read_only_badge", "readonly.session_blocked"];

describe("read-only session i18n", () => {
  it("defines every read-only key in all locales", () => {
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of READ_ONLY_KEYS) {
        expect(en[key], `en missing ${key}`).toBeTruthy();
        expect(dictionary[key], `${code} missing ${key}`).toBeTruthy();
        expect(dictionary[key].length, `${code} ${key} exceeds callback limit`).toBeLessThanOrEqual(
          200,
        );
      }
    }
  });
});
