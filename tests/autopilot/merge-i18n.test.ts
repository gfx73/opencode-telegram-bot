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

const MERGE_KEYS: I18nKey[] = [
  "cmd.description.merge",
  "autopilot.merge.usage",
  "autopilot.merge.invalid_target",
  "autopilot.merge.disabled",
  "autopilot.merge.no_project",
  "autopilot.merge.project_missing",
  "autopilot.merge.project_not_allowed",
  "autopilot.merge.not_git",
  "autopilot.merge.task_mode",
  "autopilot.merge.busy",
  "autopilot.merge.confirm.header",
  "autopilot.merge.confirm.flags",
  "autopilot.merge.confirm.warning",
  "autopilot.merge.confirm.expiry",
  "autopilot.merge.line.project",
  "autopilot.merge.line.path",
  "autopilot.merge.line.target",
  "autopilot.merge.button.confirm",
  "autopilot.merge.button.cancel",
  "autopilot.merge.started",
  "autopilot.merge.cancelled",
  "autopilot.merge.progress",
  "autopilot.merge.progress_done",
  "autopilot.merge.success.header",
  "autopilot.merge.success.pr",
  "autopilot.merge.success.commit",
  "autopilot.merge.success.result",
  "autopilot.merge.failed.header",
  "autopilot.merge.failed.message",
  "autopilot.merge.failed.exit_code",
  "autopilot.merge.failed.hint",
  "autopilot.merge.timeout",
  "autopilot.merge.spawn_error",
  "autopilot.merge.aborted",
  "autopilot.merge.hint.gh_auth",
  "autopilot.merge.hint.checks_pending",
  "autopilot.merge.hint.checks_failed",
  "autopilot.merge.hint.fork",
  "autopilot.merge.hint.base",
  "autopilot.merge.hint.closed",
  "autopilot.merge.hint.task_mode",
  "autopilot.merge.hint.spawn",
  "autopilot.merge.hint.timeout",
  "autopilot.merge.hint.generic",
  "autopilot.merge.hint.draft",
  "autopilot.merge.callback.unknown",
  "autopilot.merge.callback.expired",
  "autopilot.merge.callback.used",
  "autopilot.merge.callback.foreign",
];

const PLACEHOLDER_PATTERN = /\{([a-zA-Z0-9_]+)\}/g;

function placeholders(value: string): string[] {
  return [...new Set(value.match(PLACEHOLDER_PATTERN) ?? [])].sort();
}

describe("Autopilot M3b merge i18n", () => {
  it("defines every merge key in all 14 locales with placeholder parity", () => {
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of MERGE_KEYS) {
        const expected = en[key];
        const actual = dictionary[key];
        expect(expected, `en missing ${key}`).toBeTruthy();
        expect(actual, `${code} missing ${key}`).toBeTruthy();
        expect(placeholders(actual), `${code} placeholders for ${key}`).toEqual(
          placeholders(expected),
        );
      }
    }
  });

  it("keeps merge callback answer strings short enough for Telegram answerCallbackQuery", () => {
    const callbackKeys: I18nKey[] = [
      "autopilot.merge.callback.unknown",
      "autopilot.merge.callback.expired",
      "autopilot.merge.callback.used",
      "autopilot.merge.callback.foreign",
    ];
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of callbackKeys) {
        expect(dictionary[key].length, `${code} ${key}`).toBeLessThanOrEqual(200);
      }
    }
  });
});
