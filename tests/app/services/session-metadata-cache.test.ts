import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearSessionMetadataCache,
  forgetSessionMetadata,
  isSessionNonInteractive,
  rememberSessionMetadata,
  rememberSessionMetadataById,
} from "../../../src/app/services/session-metadata-cache.js";

describe("app/services/session-metadata-cache", () => {
  beforeEach(() => {
    clearSessionMetadataCache();
  });

  afterEach(() => {
    clearSessionMetadataCache();
  });

  it("treats unknown, missing, invalid and interactive sessions as ordinary", () => {
    expect(isSessionNonInteractive("ses_unknown")).toBe(false);
    expect(isSessionNonInteractive(undefined)).toBe(false);
    expect(isSessionNonInteractive("")).toBe(false);

    rememberSessionMetadata({ id: "ses_missing" });
    rememberSessionMetadata({ id: "ses_no_contract", metadata: { other: true } });
    rememberSessionMetadata({ id: "ses_invalid_ui", metadata: { sessionUi: [] } });
    rememberSessionMetadataById("ses_invalid_flag", { sessionUi: { interactive: "no" } });
    rememberSessionMetadataById("ses_true", { sessionUi: { interactive: true } });

    for (const id of [
      "ses_missing",
      "ses_no_contract",
      "ses_invalid_ui",
      "ses_invalid_flag",
      "ses_true",
    ]) {
      expect(isSessionNonInteractive(id)).toBe(false);
    }
  });

  it("suppresses sessions with sessionUi.interactive false and replaces state on updates", () => {
    rememberSessionMetadata({
      id: "ses_task",
      metadata: { sessionUi: { interactive: false } },
    });
    expect(isSessionNonInteractive("ses_task")).toBe(true);

    rememberSessionMetadata({
      id: "ses_task",
      metadata: { sessionUi: { interactive: true } },
    });
    expect(isSessionNonInteractive("ses_task")).toBe(false);

    rememberSessionMetadataById("ses_task", { sessionUi: { interactive: false } });
    expect(isSessionNonInteractive("ses_task")).toBe(true);

    rememberSessionMetadataById("ses_task", undefined);
    expect(isSessionNonInteractive("ses_task")).toBe(false);

    rememberSessionMetadata({
      id: "ses_task",
      metadata: { sessionUi: { interactive: false } },
    });
    rememberSessionMetadata({ id: "ses_task", metadata: {} });
    expect(isSessionNonInteractive("ses_task")).toBe(false);
  });

  it("inherits suppression from cached ancestors and keeps the safest precedence", () => {
    rememberSessionMetadata({
      id: "ses_root",
      metadata: { sessionUi: { interactive: false } },
    });
    rememberSessionMetadata({
      id: "ses_child",
      parentID: "ses_root",
      metadata: { sessionUi: { interactive: true } },
    });
    rememberSessionMetadataById("ses_grandchild", undefined, "ses_child");

    expect(isSessionNonInteractive("ses_root")).toBe(true);
    expect(isSessionNonInteractive("ses_child")).toBe(true);
    expect(isSessionNonInteractive("ses_grandchild")).toBe(true);

    rememberSessionMetadataById("ses_root", { sessionUi: { interactive: true } });
    expect(isSessionNonInteractive("ses_root")).toBe(false);
    expect(isSessionNonInteractive("ses_child")).toBe(false);
    expect(isSessionNonInteractive("ses_grandchild")).toBe(false);

    expect(isSessionNonInteractive("ses_unlinked")).toBe(false);
  });

  it("keeps a known parent when an update omits it and follows parent changes", () => {
    rememberSessionMetadata({
      id: "ses_root",
      metadata: { sessionUi: { interactive: false } },
    });
    rememberSessionMetadata({ id: "ses_child", parentID: "ses_root" });
    expect(isSessionNonInteractive("ses_child")).toBe(true);

    rememberSessionMetadataById("ses_child", { sessionUi: { interactive: true } });
    expect(isSessionNonInteractive("ses_child")).toBe(true);

    rememberSessionMetadata({
      id: "ses_child",
      parentID: null,
      metadata: { sessionUi: { interactive: true } },
    });
    expect(isSessionNonInteractive("ses_child")).toBe(false);
  });

  it("forgets one session and clears the whole cache", () => {
    rememberSessionMetadata({
      id: "ses_root",
      metadata: { sessionUi: { interactive: false } },
    });
    rememberSessionMetadata({ id: "ses_child", parentID: "ses_root" });

    forgetSessionMetadata("ses_child");
    expect(isSessionNonInteractive("ses_child")).toBe(false);
    expect(isSessionNonInteractive("ses_root")).toBe(true);

    forgetSessionMetadata("ses_root");
    expect(isSessionNonInteractive("ses_root")).toBe(false);

    rememberSessionMetadataById("ses_root", { sessionUi: { interactive: false } });
    rememberSessionMetadata({ id: "ses_child", parentID: "ses_root" });
    clearSessionMetadataCache();
    expect(isSessionNonInteractive("ses_root")).toBe(false);
    expect(isSessionNonInteractive("ses_child")).toBe(false);
  });
});
