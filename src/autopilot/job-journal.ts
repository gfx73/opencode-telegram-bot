/**
 * Safe reader for append-only job event journals (`<job_id>.events.jsonl`).
 *
 * Handles byte-offset tailing, partial/torn trailing lines, corrupt lines,
 * file truncation/rotation, legacy phase lines without `kind`/`seq`, and
 * deduplication by sequence number and event id. Journal content is data only:
 * nothing read here is ever executed or passed to a shell.
 */
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import {
  JOURNAL_SCHEMA,
  MAX_EVENT_LINE_BYTES,
  MAX_JOURNAL_READ_BYTES,
  type JobEventData,
  type JobJournalEvent,
} from "./types.js";

export interface JournalReadOptions {
  jobId?: string | undefined;
  fromOffset?: number | undefined;
  lastSeq?: number | undefined;
  maxLineBytes?: number | undefined;
  maxReadBytes?: number | undefined;
}

export interface JournalReadResult {
  events: JobJournalEvent[];
  nextOffset: number;
  resetDetected: boolean;
  partialTailBytes: number;
  corruptLines: number;
  duplicateEvents: number;
  skippedUnsupported: number;
  fileMissing: boolean;
  fileSize: number;
  fileId: string | undefined;
}

const PHASE_TOP_LEVEL_FIELDS = [
  "phase",
  "status",
  "elapsed_seconds",
  "detail",
  "action",
  "url",
] as const;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function emptyResult(overrides: Partial<JournalReadResult> = {}): JournalReadResult {
  return {
    events: [],
    nextOffset: 0,
    resetDetected: false,
    partialTailBytes: 0,
    corruptLines: 0,
    duplicateEvents: 0,
    skippedUnsupported: 0,
    fileMissing: false,
    fileSize: 0,
    fileId: undefined,
    ...overrides,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface ParsedJournalLine {
  event: JobJournalEvent | null;
  corrupt: boolean;
  unsupportedSchema: boolean;
}

/**
 * Normalize one already-decoded JSON line into a journal event.
 *
 * `fallbackSeq` is used for legacy lines without `seq`; `jobId` fills in a
 * missing envelope job id.
 */
export function normalizeJournalEvent(
  record: Record<string, unknown>,
  options: { jobId?: string | undefined; seq: number },
): ParsedJournalLine {
  const schemaRaw = record.schema;
  if (
    typeof schemaRaw === "number" &&
    Number.isFinite(schemaRaw) &&
    schemaRaw > JOURNAL_SCHEMA
  ) {
    return { event: null, corrupt: false, unsupportedSchema: true };
  }

  let kind = readStringField(record, "kind");
  if (!kind && typeof record.phase === "string" && record.phase.trim()) {
    kind = "phase";
  }
  if (!kind) {
    return { event: null, corrupt: true, unsupportedSchema: false };
  }

  const recJobId =
    readStringField(record, "job_id") ?? readStringField(record, "jobId") ?? options.jobId ?? "job";
  const seq = options.seq;

  let data: JobEventData;
  if (isRecord(record.data)) {
    data = { ...record.data };
  } else {
    data = {};
  }

  if (kind === "phase") {
    for (const key of PHASE_TOP_LEVEL_FIELDS) {
      if (data[key] === undefined && record[key] !== undefined) {
        data[key] = record[key];
      }
    }
  }

  const dataSessionId = readStringField(data, "session_id");
  const dataSubagentId = readStringField(data, "subagent_id");
  const sessionId = readStringField(record, "session_id") ?? dataSessionId;
  const subagentId = readStringField(record, "subagent_id") ?? dataSubagentId;

  const id = readStringField(record, "id") ?? `${recJobId}:${seq}`;

  const event: JobJournalEvent = {
    schema:
      typeof schemaRaw === "number" && Number.isFinite(schemaRaw) ? schemaRaw : JOURNAL_SCHEMA,
    seq,
    id,
    time: readStringField(record, "time") ?? "",
    ts: readNumberField(record, "ts") ?? 0,
    job_id: recJobId,
    kind,
    data,
    session_id: sessionId,
    subagent_id: subagentId,
  };

  if (kind === "phase") {
    const phase = readStringField(data, "phase");
    const status = readStringField(data, "status");
    const elapsed = readNumberField(data, "elapsed_seconds");
    const detail = readStringField(data, "detail");
    const action = readStringField(data, "action");
    const url = readStringField(data, "url");
    if (phase !== undefined) event.phase = phase;
    if (status !== undefined) event.status = status;
    if (elapsed !== undefined) event.elapsed_seconds = elapsed;
    if (detail !== undefined) event.detail = detail;
    if (action !== undefined) event.action = action;
    if (url !== undefined) event.url = url;
  }

  return { event, corrupt: false, unsupportedSchema: false };
}

/** Parse one journal line (without trailing newline). */
export function parseJournalLine(
  line: string,
  options: { jobId?: string | undefined; seq: number },
): ParsedJournalLine {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return { event: null, corrupt: true, unsupportedSchema: false };
  }
  if (!isRecord(record)) {
    return { event: null, corrupt: true, unsupportedSchema: false };
  }
  return normalizeJournalEvent(record, options);
}

/**
 * Read complete lines from `eventsPath` starting at `fromOffset`.
 *
 * Only newline-terminated lines are consumed; a partial trailing line stays
 * untouched so the next read retries it once the writer finished the line.
 * Corrupt/oversized lines are skipped while still advancing the byte offset.
 */
export async function readJournalEvents(
  eventsPath: string,
  options: JournalReadOptions = {},
): Promise<JournalReadResult> {
  const maxLineBytes = Math.max(1, Math.floor(options.maxLineBytes ?? MAX_EVENT_LINE_BYTES));
  const maxReadBytes = Math.max(
    maxLineBytes * 2,
    Math.floor(options.maxReadBytes ?? MAX_JOURNAL_READ_BYTES),
  );
  const requestedOffset = Math.max(0, Math.floor(options.fromOffset ?? 0));
  let lastSeq = Math.max(0, Math.floor(options.lastSeq ?? 0));

  let handle: FileHandle;
  try {
    handle = await fs.open(eventsPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyResult({ nextOffset: requestedOffset, fileMissing: true });
    }
    return emptyResult({
      nextOffset: requestedOffset,
      corruptLines: 1,
      fileMissing: true,
    });
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return emptyResult({ nextOffset: requestedOffset, fileMissing: true });
    }

    const result = emptyResult({
      fileSize: stat.size,
      fileId: `${stat.dev}:${stat.ino}`,
    });

    let offset = requestedOffset;
    if (offset > stat.size) {
      offset = 0;
      lastSeq = 0;
      result.resetDetected = true;
    }
    result.nextOffset = offset;

    const remaining = stat.size - offset;
    if (remaining <= 0) {
      return result;
    }

    const bytesToRead = Math.min(remaining, maxReadBytes);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, offset);
    if (bytesRead <= 0) {
      return result;
    }
    const chunk = buffer.subarray(0, bytesRead);

    const seenSeqs = new Set<number>();
    const seenIds = new Set<string>();
    let cursor = 0;
    let maxAssignedSeq = lastSeq;
    let legacySeq = lastSeq;

    while (cursor < chunk.length) {
      const newlineIndex = chunk.indexOf(0x0a, cursor);
      if (newlineIndex === -1) {
        break;
      }

      let lineEnd = newlineIndex;
      if (lineEnd > cursor && chunk[lineEnd - 1] === 0x0d) {
        lineEnd -= 1;
      }
      const rawLine = chunk.subarray(cursor, lineEnd);
      const nextCursor = newlineIndex + 1;

      if (rawLine.length > maxLineBytes) {
        result.corruptLines += 1;
        cursor = nextCursor;
        result.nextOffset = offset + cursor;
        continue;
      }

      cursor = nextCursor;
      result.nextOffset = offset + cursor;

      if (rawLine.length === 0 || rawLine.every((byte) => byte === 0x20 || byte === 0x09)) {
        continue;
      }

      let text: string;
      try {
        text = utf8Decoder.decode(rawLine);
      } catch {
        result.corruptLines += 1;
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        result.corruptLines += 1;
        continue;
      }
      if (!isRecord(parsed)) {
        result.corruptLines += 1;
        continue;
      }

      const explicitSeqRaw = parsed.seq;
      const explicitSeq =
        typeof explicitSeqRaw === "number" &&
        Number.isInteger(explicitSeqRaw) &&
        explicitSeqRaw >= 1
          ? explicitSeqRaw
          : undefined;

      let seq: number;
      if (explicitSeq !== undefined) {
        seq = explicitSeq;
        if (seq > maxAssignedSeq) {
          maxAssignedSeq = seq;
        }
        if (seq > legacySeq) {
          legacySeq = seq;
        }
      } else {
        // Legacy lines have no seq; derive a monotonic sequence by line order.
        seq = Math.max(legacySeq, maxAssignedSeq) + 1;
        legacySeq = seq;
        maxAssignedSeq = Math.max(maxAssignedSeq, seq);
      }

      const normalized = normalizeJournalEvent(parsed, {
        jobId: options.jobId,
        seq,
      });
      if (normalized.unsupportedSchema) {
        result.skippedUnsupported += 1;
        continue;
      }
      if (normalized.corrupt || !normalized.event) {
        result.corruptLines += 1;
        continue;
      }
      const event = normalized.event;

      if (lastSeq > 0 && explicitSeq !== undefined && explicitSeq <= lastSeq) {
        result.duplicateEvents += 1;
        continue;
      }
      if (seenSeqs.has(event.seq) || seenIds.has(event.id)) {
        result.duplicateEvents += 1;
        continue;
      }

      seenSeqs.add(event.seq);
      seenIds.add(event.id);
      result.events.push(event);
      if (event.seq > lastSeq) {
        lastSeq = event.seq;
      }
      maxAssignedSeq = Math.max(maxAssignedSeq, event.seq);
    }

    const trailing = chunk.length - cursor;
    if (trailing > 0) {
      if (trailing > maxLineBytes) {
        // A huge line that does not even fit the bounded read window: skip it
        // so the cursor cannot get stuck forever.
        result.corruptLines += 1;
        result.nextOffset = offset + chunk.length;
        result.partialTailBytes = 0;
      } else {
        result.partialTailBytes = trailing;
      }
    }

    return result;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Parse a complete in-memory JSONL string (useful for tests/fixtures). */
export function parseJournalText(
  text: string,
  options: { jobId?: string | undefined; lastSeq?: number | undefined } = {},
): JournalReadResult {
  const result = emptyResult({ nextOffset: Buffer.byteLength(text, "utf8") });
  const lastSeq = Math.max(0, Math.floor(options.lastSeq ?? 0));
  const seenSeqs = new Set<number>();
  const seenIds = new Set<string>();
  const lines = text.split(/\r?\n/);
  let maxAssignedSeq = lastSeq;
  let legacySeq = lastSeq;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (index === lines.length - 1 && line === "") {
      continue;
    }
    if (!line.trim()) continue;
    if (Buffer.byteLength(line, "utf8") > MAX_EVENT_LINE_BYTES) {
      result.corruptLines += 1;
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      result.corruptLines += 1;
      continue;
    }
    if (!isRecord(parsed)) {
      result.corruptLines += 1;
      continue;
    }

    const explicitSeqRaw = parsed.seq;
    const explicitSeq =
      typeof explicitSeqRaw === "number" &&
      Number.isInteger(explicitSeqRaw) &&
      explicitSeqRaw >= 1
        ? explicitSeqRaw
        : undefined;
    let seq: number;
    if (explicitSeq !== undefined) {
      seq = explicitSeq;
      maxAssignedSeq = Math.max(maxAssignedSeq, seq);
      legacySeq = Math.max(legacySeq, seq);
    } else {
      seq = Math.max(legacySeq, maxAssignedSeq) + 1;
      legacySeq = seq;
      maxAssignedSeq = Math.max(maxAssignedSeq, seq);
    }

    const normalized = normalizeJournalEvent(parsed, {
      jobId: options.jobId,
      seq,
    });
    if (normalized.unsupportedSchema) {
      result.skippedUnsupported += 1;
      continue;
    }
    if (normalized.corrupt || !normalized.event) {
      result.corruptLines += 1;
      continue;
    }
    const event = normalized.event;
    if (lastSeq > 0 && explicitSeq !== undefined && explicitSeq <= lastSeq) {
      result.duplicateEvents += 1;
      continue;
    }
    if (seenSeqs.has(event.seq) || seenIds.has(event.id)) {
      result.duplicateEvents += 1;
      continue;
    }
    seenSeqs.add(event.seq);
    seenIds.add(event.id);
    result.events.push(event);
  }
  return result;
}
