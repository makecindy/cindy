import {
  MAIN_LOG_RECORD_HEAD_RE,
  RECORD_FORMAT_SENTINEL_MSG,
  RECORD_FORMAT_SENTINEL_SCOPE,
} from '../../shared/mainLogRecordFormat';
import { MAX_MSG_CHARS } from './limits';
import { redact } from './redact';
import { isAllowedScope } from './sourceAllowlist';
import type { ParsedRecord } from './types';

export interface RandomAccessFile {
  size(): Promise<number>;
  read(offset: number, length: number): Promise<Buffer>;
}

export interface ParseMainLogOptions {
  fromFileStart: boolean;
  escapedFormat: boolean;
  windowEndsAtEof?: boolean;
  homeDir?: string;
}

export interface ParseMainLogResult {
  records: ParsedRecord[];
  linesScanned: number;
  droppedBySource: number;
  stoppedAtFormatViolation: boolean;
}

interface PendingRecord {
  tsStr: string;
  tsMs: number;
  level: string;
  scope: string;
  lines: string[];
}

function isSentinel(scope: string, msg: string): boolean {
  return scope === RECORD_FORMAT_SENTINEL_SCOPE && msg.trim() === RECORD_FORMAT_SENTINEL_MSG;
}

export function truncateMsg(msg: string): string {
  if (msg.length <= MAX_MSG_CHARS) return msg;
  return `${msg.slice(0, MAX_MSG_CHARS)}…(truncated, ${msg.length} chars)`;
}

export function parseMainLogText(
  text: string,
  options: ParseMainLogOptions,
): ParseMainLogResult {
  if (!options.escapedFormat) {
    return { records: [], linesScanned: 0, droppedBySource: 0, stoppedAtFormatViolation: false };
  }

  const records: ParsedRecord[] = [];
  let linesScanned = 0;
  let droppedBySource = 0;
  let pending: PendingRecord | null = null;

  const flush = (): void => {
    if (!pending) return;
    const current = pending;
    pending = null;
    const rawMsg = current.lines.join('\n');
    if (isSentinel(current.scope, rawMsg)) return;
    if (!isAllowedScope(current.scope)) {
      droppedBySource += 1;
      return;
    }
    records.push({
      ts: current.tsStr,
      tsMs: current.tsMs,
      level: current.level.trim(),
      src: 'main',
      scope: current.scope,
      msg: truncateMsg(redact(rawMsg, options.homeDir)),
    });
  };

  let stoppedAtFormatViolation = false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i === 0 && !options.fromFileStart) continue;
    const line = lines[i].replace(/\r$/, '');
    linesScanned += 1;
    const head = MAIN_LOG_RECORD_HEAD_RE.exec(line);
    if (head) {
      flush();
      const tsMs = Date.parse(head[1]);
      pending = {
        tsStr: head[1],
        tsMs: Number.isFinite(tsMs) ? tsMs : Number.NaN,
        level: head[2],
        scope: head[3],
        lines: [line.slice(head[0].length)],
      };
      continue;
    }
    if (line.startsWith(' ')) {
      if (pending) pending.lines.push(line);
      continue;
    }
    const isLastLine = i === lines.length - 1;
    const windowEndsAtEof = options.windowEndsAtEof ?? true;
    if (isLastLine && (line === '' || !windowEndsAtEof)) continue;
    flush();
    stoppedAtFormatViolation = true;
    break;
  }
  flush();

  return {
    records: records.filter((r) => Number.isFinite(r.tsMs)),
    linesScanned,
    droppedBySource,
    stoppedAtFormatViolation,
  };
}

export async function validateMainLogPrefix(
  file: RandomAccessFile,
  endOffset: number,
): Promise<boolean> {
  const chunkBytes = 64 * 1024;
  let lineParts: Buffer[] = [];
  for (let offset = 0; offset < endOffset;) {
    const chunk = await file.read(offset, Math.min(chunkBytes, endOffset - offset));
    if (chunk.length === 0) return false;
    offset += chunk.length;

    let start = 0;
    for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, start)) {
      const lastPart = chunk.subarray(start, newline);
      if ((lineParts[0] ?? lastPart)[0] !== 32) {
        const line = lineParts.length ? Buffer.concat([...lineParts, lastPart]) : lastPart;
        if (!MAIN_LOG_RECORD_HEAD_RE.test(line.toString('utf8'))) return false;
      }
      lineParts = [];
      start = newline + 1;
    }
    if (start < chunk.length) lineParts.push(chunk.subarray(start));
  }
  return lineParts.length === 0;
}

export type LineTimestampParser = (line: string) => number | null;

export const parseMainHeadTimestamp: LineTimestampParser = (line) => {
  const head = MAIN_LOG_RECORD_HEAD_RE.exec(line);
  if (!head) return null;
  const tsMs = Date.parse(head[1]);
  return Number.isFinite(tsMs) ? tsMs : null;
};

export async function findOffsetAtOrBefore(
  file: RandomAccessFile,
  targetMs: number,
  parseTimestamp: LineTimestampParser = parseMainHeadTimestamp,
  probeBytes = 8 * 1024,
): Promise<number> {
  const size = await file.size();
  if (size <= 0) return 0;
  let lo = 0;
  let hi = size;
  while (hi - lo > probeBytes) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const found = await firstRecordTimestampAt(file, mid, probeBytes, parseTimestamp);
    if (found === null) {
      hi = mid;
      continue;
    }
    if (found >= targetMs) hi = mid;
    else lo = mid;
  }
  return lo;
}

async function firstRecordTimestampAt(
  file: RandomAccessFile,
  offset: number,
  probeBytes: number,
  parseTimestamp: LineTimestampParser,
): Promise<number | null> {
  const buf = await file.read(offset, probeBytes);
  if (buf.length === 0) return null;
  const text = buf.toString('utf8');
  const nl = text.indexOf('\n');
  const body = offset === 0 ? text : nl >= 0 ? text.slice(nl + 1) : '';
  for (const line of body.split('\n')) {
    const tsMs = parseTimestamp(line.replace(/\r$/, ''));
    if (tsMs !== null) return tsMs;
  }
  return null;
}

export async function startsWithFormatSentinel(
  file: RandomAccessFile,
  headBytes = 512,
): Promise<boolean> {
  const buf = await file.read(0, headBytes);
  if (buf.length === 0) return false;
  const text = buf.toString('utf8');
  const nl = text.indexOf('\n');
  if (nl < 0) return false;
  return isSentinelLine(text.slice(0, nl).replace(/\r$/, ''));
}

function isSentinelLine(line: string): boolean {
  const head = MAIN_LOG_RECORD_HEAD_RE.exec(line);
  if (!head || head[3] !== RECORD_FORMAT_SENTINEL_SCOPE) return false;
  return line.slice(head[0].length).trim() === RECORD_FORMAT_SENTINEL_MSG;
}
