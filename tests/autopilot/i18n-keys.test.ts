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

const NEW_KEYS: I18nKey[] = [
  "cmd.description.jobs",
  "cmd.description.job",
  "cmd.description.ship",
  "autopilot.jobs.disabled",
  "autopilot.jobs.usage",
  "autopilot.jobs.load_error",
  "autopilot.jobs.empty",
  "autopilot.jobs.header.current",
  "autopilot.jobs.header.all",
  "autopilot.jobs.button.prev",
  "autopilot.jobs.button.next",
  "autopilot.jobs.button.details",
  "autopilot.jobs.button.open_pr",
  "autopilot.jobs.button.refresh",
  "autopilot.job.usage",
  "autopilot.job.invalid_id",
  "autopilot.job.not_found",
  "autopilot.job.ambiguous",
  "autopilot.job.header",
  "autopilot.job.line.title",
  "autopilot.job.line.status",
  "autopilot.job.line.elapsed",
  "autopilot.job.line.notify",
  "autopilot.job.line.project",
  "autopilot.job.line.path",
  "autopilot.job.line.branch",
  "autopilot.job.line.worktree",
  "autopilot.job.line.pr",
  "autopilot.job.line.session",
  "autopilot.job.line.report",
  "autopilot.job.line.last_action",
  "autopilot.job.line.summary",
  "autopilot.job.line.error",
  "autopilot.ship.usage",
  "settings.autopilot_jobs.label",
  "status.line.autopilot_jobs",
];

describe("Autopilot M3a i18n keys", () => {
  it("defines every new key in every locale", () => {
    for (const [code, dictionary] of Object.entries(LOCALES)) {
      for (const key of NEW_KEYS) {
        expect(en[key], `en missing ${key}`).toBeTruthy();
        expect(dictionary[key], `${code} missing ${key}`).toBeTruthy();
      }
    }
  });
});
