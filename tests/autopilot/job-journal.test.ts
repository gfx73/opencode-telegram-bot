import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseJournalText,
  readJournalEvents,
} from "../../src/autopilot/job-journal.js";
import { createTempDir, makeJournalEvent } from "./helpers.js";

const JOB_ID = "20261223-120000-fix";

describe("Autopilot job journal reader", () => {
  it("normalizes schema envelopes, legacy phase lines, and derived seq", () => {
    const lines = [
      JSON.stringify({ phase: "queued", status: "queued", elapsed_seconds: 0 }),
      JSON.stringify({
        schema: 1,
        seq: 2,
        id: `${JOB_ID}:2`,
        job_id: JOB_ID,
        kind: "block_delta",
        data: { block_kind: "text", block_id: "b1", delta: "hello" },
        session_id: "ses_root",
      }),
      JSON.stringify({
        schema: 1,
        seq: 4,
        id: `${JOB_ID}:4`,
        job_id: JOB_ID,
        kind: "final",
        data: { status: "changed", phase: "pr_opened", elapsed_seconds: 4 },
      }),
    ].join("\n") + "\n";

    const result = parseJournalText(lines, { jobId: JOB_ID });
    expect(result.corruptLines).toBe(0);
    expect(result.events.map((event) => event.kind)).toEqual([
      "phase",
      "block_delta",
      "final",
    ]);
    expect(result.events[0]!.seq).toBe(1);
    expect(result.events[0]!.id).toBe(`${JOB_ID}:1`);
    expect(result.events[0]!.data.phase).toBe("queued");
    expect(result.events[0]!.phase).toBe("queued");
    expect(result.events[1]!.data.delta).toBe("hello");
    expect(result.events[1]!.session_id).toBe("ses_root");
    expect(result.events[2]!.data.status).toBe("changed");
  });

  it("deduplicates by seq and id and skips corrupt/unsupported lines", async () => {
    const dir = await createTempDir();
    const eventsPath = path.join(dir, `${JOB_ID}.events.jsonl`);
    const event1 = makeJournalEvent(JOB_ID, { seq: 1, phase: "queued" });
    const duplicateId = { ...event1, seq: 2, id: `${JOB_ID}:1` };
    const duplicateSeq = { ...makeJournalEvent(JOB_ID, { seq: 1, phase: "agent_running" }), id: `${JOB_ID}:other` };
    const unsupported = {
      ...makeJournalEvent(JOB_ID, { seq: 4, phase: "agent_running" }),
      schema: 99,
    };
    const event5 = makeJournalEvent(JOB_ID, {
      seq: 5,
      kind: "tool",
      data: { call_id: "call-1", line: "📖 read a.ts", state: "running" },
    });
    await fs.writeFile(
      eventsPath,
      [
        JSON.stringify(event1),
        "not json",
        "[]",
        JSON.stringify(duplicateId),
        JSON.stringify(duplicateSeq),
        JSON.stringify(unsupported),
        JSON.stringify(event5),
      ].join("\n") + "\n",
      "utf-8",
    );

    const result = await readJournalEvents(eventsPath, { jobId: JOB_ID });
    expect(result.events.map((event) => event.seq)).toEqual([1, 5]);
    expect(result.duplicateEvents).toBe(2);
    expect(result.corruptLines).toBe(2);
    expect(result.skippedUnsupported).toBe(1);
    expect(result.nextOffset).toBe((await fs.stat(eventsPath)).size);
    expect(result.partialTailBytes).toBe(0);
  });

  it("leaves a partial trailing line for the next read and consumes it once complete", async () => {
    const dir = await createTempDir();
    const eventsPath = path.join(dir, `${JOB_ID}.events.jsonl`);
    const first = makeJournalEvent(JOB_ID, { seq: 1, phase: "queued" });
    const second = makeJournalEvent(JOB_ID, {
      seq: 2,
      kind: "block_delta",
      data: { block_kind: "text", block_id: "b1", delta: "partial" },
    });
    const secondLine = JSON.stringify(second);
    const firstLine = JSON.stringify(first);
    await fs.writeFile(eventsPath, `${firstLine}\n${secondLine.slice(0, 20)}`, "utf-8");

    const partial = await readJournalEvents(eventsPath, { jobId: JOB_ID });
    expect(partial.events.map((event) => event.seq)).toEqual([1]);
    expect(partial.nextOffset).toBe(Buffer.byteLength(`${firstLine}\n`, "utf8"));
    expect(partial.partialTailBytes).toBeGreaterThan(0);

    await fs.appendFile(eventsPath, `${secondLine.slice(20)}\n`, "utf-8");
    const complete = await readJournalEvents(eventsPath, {
      jobId: JOB_ID,
      fromOffset: partial.nextOffset,
      lastSeq: 1,
    });
    expect(complete.events.map((event) => event.seq)).toEqual([2]);
    expect(complete.events[0]!.data.delta).toBe("partial");
    expect(complete.nextOffset).toBe((await fs.stat(eventsPath)).size);
  });

  it("detects file truncation, resets the cursor, and reads the new content", async () => {
    const dir = await createTempDir();
    const eventsPath = path.join(dir, `${JOB_ID}.events.jsonl`);
    await fs.writeFile(
      eventsPath,
      `${JSON.stringify(makeJournalEvent(JOB_ID, { seq: 1, phase: "queued" }))}\n`,
      "utf-8",
    );
    await fs.appendFile(
      eventsPath,
      `${JSON.stringify(makeJournalEvent(JOB_ID, { seq: 2, phase: "agent_running" }))}\n`,
      "utf-8",
    );
    const oldSize = (await fs.stat(eventsPath)).size;

    await fs.writeFile(
      eventsPath,
      `${JSON.stringify(makeJournalEvent(JOB_ID, { seq: 1, phase: "queued" }))}\n`,
      "utf-8",
    );
    expect((await fs.stat(eventsPath)).size).toBeLessThan(oldSize);
    const result = await readJournalEvents(eventsPath, {
      jobId: JOB_ID,
      fromOffset: oldSize,
      lastSeq: 2,
    });
    expect(result.resetDetected).toBe(true);
    expect(result.events.map((event) => event.seq)).toEqual([1]);
    expect(result.events[0]!.data.phase).toBe("queued");
  });

  it("handles missing files, empty files, and oversized/corrupt lines", async () => {
    const dir = await createTempDir();
    const missing = await readJournalEvents(path.join(dir, "missing.jsonl"), {
      jobId: JOB_ID,
      fromOffset: 5,
    });
    expect(missing.fileMissing).toBe(true);
    expect(missing.nextOffset).toBe(5);
    expect(missing.events).toEqual([]);

    const eventsPath = path.join(dir, `${JOB_ID}.events.jsonl`);
    const good = JSON.stringify(makeJournalEvent(JOB_ID, { seq: 1, phase: "queued" }));
    await fs.writeFile(
      eventsPath,
      [`${"x".repeat(800)}`, good, `${good.slice(0, 10)}`].join("\n") + "\n",
      "utf-8",
    );
    const result = await readJournalEvents(eventsPath, { jobId: JOB_ID, maxLineBytes: 512 });
    expect(result.events.map((event) => event.seq)).toEqual([1]);
    expect(result.corruptLines).toBe(2);
  });

  it("reads in bounded chunks and advances offset per call", async () => {
    const dir = await createTempDir();
    const eventsPath = path.join(dir, `${JOB_ID}.events.jsonl`);
    const lines = Array.from({ length: 30 }, (_, index) =>
      JSON.stringify(
        makeJournalEvent(JOB_ID, {
          seq: index + 1,
          kind: "block_delta",
          data: { block_kind: "text", block_id: "b1", delta: "x".repeat(80) },
        }),
      ),
    );
    await fs.writeFile(eventsPath, `${lines.join("\n")}\n`, "utf-8");
    const first = await readJournalEvents(eventsPath, {
      jobId: JOB_ID,
      maxReadBytes: 1024,
      maxLineBytes: 512,
    });
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.length).toBeLessThan(30);
    const second = await readJournalEvents(eventsPath, {
      jobId: JOB_ID,
      fromOffset: first.nextOffset,
      lastSeq: first.events[first.events.length - 1]!.seq,
      maxReadBytes: 1024 * 20,
      maxLineBytes: 512,
    });
    const seqs = [...first.events, ...second.events].map((event) => event.seq);
    expect(seqs).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(second.nextOffset).toBe((await fs.stat(eventsPath)).size);
  });
});
