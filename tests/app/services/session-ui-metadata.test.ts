import { describe, expect, it } from "vitest";
import {
  parseSessionUiMetadata,
  withSessionUiMetadata,
} from "../../../src/app/services/session-ui-metadata.js";

describe("app/services/session-ui-metadata", () => {
  it("treats missing or non-object metadata/sessionUi as an ordinary session", () => {
    expect(parseSessionUiMetadata(undefined)).toBeNull();
    expect(parseSessionUiMetadata(null)).toBeNull();
    expect(parseSessionUiMetadata("sessionUi")).toBeNull();
    expect(parseSessionUiMetadata(42)).toBeNull();
    expect(parseSessionUiMetadata([])).toBeNull();
    expect(parseSessionUiMetadata(new Date())).toBeNull();
    expect(parseSessionUiMetadata({})).toBeNull();
    expect(parseSessionUiMetadata({ other: { sessionUi: {} } })).toBeNull();
    expect(parseSessionUiMetadata({ sessionUi: null })).toBeNull();
    expect(parseSessionUiMetadata({ sessionUi: "yes" })).toBeNull();
    expect(parseSessionUiMetadata({ sessionUi: [] })).toBeNull();
    expect(parseSessionUiMetadata({ sessionUi: new Date() })).toBeNull();
  });

  it("treats any plain sessionUi object as carrying the contract, even when empty", () => {
    expect(parseSessionUiMetadata({ sessionUi: {} })).toEqual({});
    expect(parseSessionUiMetadata({ other: true, sessionUi: { unknown: "value" } })).toEqual({});
    expect(
      parseSessionUiMetadata({
        sessionUi: { origin: "bad id", interactive: "no", tags: "x", extra: 1 },
      }),
    ).toEqual({});
    expect(parseSessionUiMetadata(Object.create(null))).toBeNull();
    const withNullPrototype = Object.create(null) as Record<string, unknown>;
    withNullPrototype.sessionUi = Object.create(null);
    expect(parseSessionUiMetadata(withNullPrototype)).toEqual({});
  });

  it("retains valid fields and drops invalid values and unknown fields", () => {
    expect(
      parseSessionUiMetadata({
        sessionUi: {
          origin: "ses_origin_1",
          interactive: false,
          tags: ["queue", "issue:16"],
          ignored: true,
        },
      }),
    ).toEqual({
      origin: "ses_origin_1",
      interactive: false,
      tags: ["queue", "issue:16"],
    });
    expect(
      parseSessionUiMetadata({
        sessionUi: {
          origin: "ses_origin_2",
          interactive: true,
          tags: ["cli"],
        },
      }),
    ).toEqual({ origin: "ses_origin_2", interactive: true, tags: ["cli"] });
  });

  it("validates origin as a short OpenCode ses_ session id", () => {
    expect(parseSessionUiMetadata({ sessionUi: { origin: "ses_1" } })).toEqual({
      origin: "ses_1",
    });
    expect(parseSessionUiMetadata({ sessionUi: { origin: "ses_Az09_-xyz" } })).toEqual({
      origin: "ses_Az09_-xyz",
    });

    const maxOrigin = `ses_${"a".repeat(64)}`;
    expect(parseSessionUiMetadata({ sessionUi: { origin: maxOrigin } })).toEqual({
      origin: maxOrigin,
    });

    for (const origin of [
      "",
      "ses_",
      `ses_${"a".repeat(65)}`,
      "ses_bad id",
      "session_1",
      "SES_1",
      "ses_bad/id",
      "ses_bad\nid",
      null,
      123,
      ["ses_1"],
    ]) {
      expect(parseSessionUiMetadata({ sessionUi: { origin } })).toEqual({});
    }
  });

  it("accepts only strictly boolean interactive values", () => {
    expect(parseSessionUiMetadata({ sessionUi: { interactive: false } })).toEqual({
      interactive: false,
    });
    expect(parseSessionUiMetadata({ sessionUi: { interactive: true } })).toEqual({
      interactive: true,
    });

    for (const interactive of ["false", 0, 1, null, {}, []]) {
      expect(parseSessionUiMetadata({ sessionUi: { interactive } })).toEqual({});
    }
  });

  it("keeps unique, short, non-empty tags without control characters", () => {
    expect(
      parseSessionUiMetadata({
        sessionUi: {
          tags: [
            "queue",
            "queue",
            "",
            "   ",
            "has space",
            "bad\nline",
            "bad\u007ftag",
            "x".repeat(33),
            "y".repeat(32),
            7,
            null,
          ],
        },
      }),
    ).toEqual({ tags: ["queue", "has space", "y".repeat(32)] });
  });

  it("caps tags at eight valid entries", () => {
    const tags = Array.from({ length: 12 }, (_, index) => `tag-${index}`);
    expect(
      parseSessionUiMetadata({
        sessionUi: { tags: [...tags.slice(0, 3), "bad\u0001", ...tags.slice(3)] },
      }),
    ).toEqual({
      tags: tags.slice(0, 8),
    });
    expect(parseSessionUiMetadata({ sessionUi: { tags: "queue" } })).toEqual({});
  });

  it("attaches the parsed hint while preserving the raw metadata", () => {
    const raw = { sessionUi: { origin: "ses_1", interactive: false }, other: 1 };
    const session = { id: "ses_1", title: "Task", directory: "/repo", metadata: raw };

    const attached = withSessionUiMetadata(session);

    expect(attached).toMatchObject(session);
    expect(attached.metadata).toBe(raw);
    expect(attached.sessionUi).toEqual({ origin: "ses_1", interactive: false });

    const ordinary = withSessionUiMetadata({ id: "ses_2", directory: "/repo" });
    expect(ordinary).not.toHaveProperty("metadata");
    expect(ordinary.sessionUi).toBeNull();
  });
});
