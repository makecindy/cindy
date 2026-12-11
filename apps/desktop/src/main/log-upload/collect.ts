import {
  ANCHOR_PRE_ROLL_MS,
  MAX_BYTES_PER_FILE,
  MAX_BYTES_TOTAL,
  MAX_LOOKBACK_DAYS_CAP,
  MAX_LOOKBACK_DAYS_DEFAULT,
  MAX_RECORDS,
  YIELD_EVERY_LINES,
} from './limits';
import { parseAgentLogText, parseNdjsonTimestamp } from './agentLogReader';
import {
  findOffsetAtOrBefore,
  parseMainHeadTimestamp,
  parseMainLogText,
  startsWithFormatSentinel,
  type RandomAccessFile,
} from './mainLogReader';
import type { CollectResult, CollectStats, ParsedRecord, UploadRecord } from './types';
import type { LogUploadReason } from '../../shared/logUpload';

export interface CollectDeps {
  logDir: string;
  listDir(dir: string): Promise<string[]>;
  openFile(filePath: string): Promise<(RandomAccessFile & { close(): Promise<void> }) | null>;
  now(): number;
  homeDir: string;
  yieldToEventLoop(): Promise<void>;
  joinPath(...parts: string[]): string;
}

export interface CollectRequest {
  reason: LogUploadReason;
  anchors: number[];
  includeAgentLogs?: boolean;
}

export function dateKeyLocal(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function resolveLookbackDays(nowMs: number, anchors: readonly number[]): number {
  let days = MAX_LOOKBACK_DAYS_DEFAULT;
  for (const anchor of anchors) {
    if (!Number.isFinite(anchor)) continue;
    const anchorDays = Math.ceil((nowMs - anchor) / DAY_MS) + 1;
    if (anchorDays > days) days = anchorDays;
  }
  return Math.min(Math.max(days, 1), MAX_LOOKBACK_DAYS_CAP);
}

export function windowDateKeys(nowMs: number, lookbackDays: number): string[] {
  const keys: string[] = [];
  for (let i = 0; i < lookbackDays; i += 1) {
    keys.push(dateKeyLocal(nowMs - i * DAY_MS));
  }
  return keys;
}

interface FilePlan {
  path: string;
  kind: 'main' | 'agent';
  dateKey: string;
  anchorDistanceMs: number;
}

function dayAnchorDistance(dateKey: string, anchors: readonly number[]): number {
  const dayStart = Date.parse(`${dateKey}T00:00:00`);
  if (!Number.isFinite(dayStart)) return Number.MAX_SAFE_INTEGER;
  const dayEnd = dayStart + DAY_MS;
  let best = Number.MAX_SAFE_INTEGER;
  for (const anchor of anchors) {
    if (!Number.isFinite(anchor)) continue;
    const d = anchor < dayStart ? dayStart - anchor : anchor > dayEnd ? anchor - dayEnd : 0;
    if (d < best) best = d;
  }
  return best;
}

export function earliestAnchorOnDay(dateKey: string, anchors: readonly number[]): number | null {
  const dayStart = Date.parse(`${dateKey}T00:00:00`);
  if (!Number.isFinite(dayStart)) return null;
  const dayEnd = dayStart + DAY_MS;
  let earliest: number | null = null;
  for (const anchor of anchors) {
    if (!Number.isFinite(anchor)) continue;
    if (anchor >= dayStart && anchor < dayEnd && (earliest === null || anchor < earliest)) {
      earliest = anchor;
    }
  }
  return earliest;
}

export async function collectLogs(
  deps: CollectDeps,
  request: CollectRequest,
): Promise<CollectResult> {
  const nowMs = deps.now();
  const anchors = request.anchors.filter((a) => Number.isFinite(a));
  const trimAnchors = anchors.length > 0 ? anchors : [nowMs];
  const lookbackDays = resolveLookbackDays(nowMs, anchors);
  const dateKeys = windowDateKeys(nowMs, lookbackDays);

  const existing = new Set(await safeListDir(deps));
  const plans: FilePlan[] = [];
  for (const dateKey of dateKeys) {
    const distance = dayAnchorDistance(dateKey, trimAnchors);
    const mainName = `main-${dateKey}.log`;
    if (existing.has(mainName)) {
      plans.push({
        path: deps.joinPath(deps.logDir, mainName),
        kind: 'main',
        dateKey,
        anchorDistanceMs: distance,
      });
    }
    if (request.reason !== 'manual' || request.includeAgentLogs === true) {
      const agentName = `agent-${dateKey}.ndjson`;
      if (existing.has(agentName)) {
        plans.push({
          path: deps.joinPath(deps.logDir, agentName),
          kind: 'agent',
          dateKey,
          anchorDistanceMs: distance,
        });
      }
    }
  }
  plans.sort((a, b) => a.anchorDistanceMs - b.anchorDistanceMs);

  const stats: CollectStats = {
    filesRead: 0,
    bytesRead: 0,
    linesScanned: 0,
    kept: 0,
    droppedBySource: 0,
    droppedByCap: 0,
    filesSkippedLegacyFormat: 0,
    mainFilesStoppedAtViolation: 0,
    lookbackDays,
  };
  const all: ParsedRecord[] = [];
  const fileReadMeta = new Map<string, { whole: boolean; allCount: number }>();
  const noteRead = (
    dateKey: string,
    kind: FilePlan['kind'],
    whole: boolean,
    count: number,
  ): void => {
    const key = `${dateKey}|${kind}`;
    const prev = fileReadMeta.get(key) ?? { whole: false, allCount: 0 };
    prev.whole = prev.whole || whole;
    prev.allCount += count;
    fileReadMeta.set(key, prev);
  };
  let budget = MAX_BYTES_TOTAL;
  let sinceLastYield = 0;

  for (const plan of plans) {
    if (budget <= 0) break;
    const file = await deps.openFile(plan.path);
    if (!file) continue;
    try {
      const size = await file.size();
      if (size <= 0) continue;

      if (plan.kind === 'main' && !(await startsWithFormatSentinel(file))) {
        stats.filesSkippedLegacyFormat += 1;
        continue;
      }

      const perFileBudget = Math.min(MAX_BYTES_PER_FILE, budget);

      const dayAnchor = earliestAnchorOnDay(plan.dateKey, anchors);
      let startOffset: number;
      let fromFileStart: boolean;
      if (size <= perFileBudget) {
        startOffset = 0;
        fromFileStart = true;
      } else if (dayAnchor !== null) {
        const target = dayAnchor - ANCHOR_PRE_ROLL_MS;
        const parseTs = plan.kind === 'main' ? parseMainHeadTimestamp : parseNdjsonTimestamp;
        startOffset = await findOffsetAtOrBefore(file, target, parseTs);
        fromFileStart = startOffset === 0;
      } else {
        startOffset = size - perFileBudget;
        fromFileStart = false;
      }

      const buf = await file.read(startOffset, perFileBudget);
      if (buf.length === 0) continue;
      stats.filesRead += 1;
      stats.bytesRead += buf.length;
      budget -= buf.length;
      const text = buf.toString('utf8');

      const wholeRead = startOffset === 0 && size <= perFileBudget;
      const windowEndsAtEof = startOffset + buf.length >= size;
      if (plan.kind === 'main') {
        const parsed = parseMainLogText(text, {
          fromFileStart,
          escapedFormat: true,
          windowEndsAtEof,
          homeDir: deps.homeDir,
        });
        all.push(...parsed.records);
        stats.linesScanned += parsed.linesScanned;
        stats.droppedBySource += parsed.droppedBySource;
        if (parsed.stoppedAtFormatViolation) stats.mainFilesStoppedAtViolation += 1;
        noteRead(
          plan.dateKey,
          'main',
          wholeRead && !parsed.stoppedAtFormatViolation,
          parsed.records.length,
        );
        sinceLastYield += parsed.linesScanned;
      } else {
        const parsed = parseAgentLogText(text, {
          fromFileStart,
          homeDir: deps.homeDir,
        });
        all.push(...parsed.records);
        stats.linesScanned += parsed.linesScanned;
        stats.droppedBySource += parsed.droppedBySource;
        noteRead(plan.dateKey, 'agent', wholeRead, parsed.records.length);
        sinceLastYield += parsed.linesScanned;
      }
    } finally {
      await file.close().catch(() => undefined);
    }
    if (sinceLastYield >= YIELD_EVERY_LINES) {
      sinceLastYield = 0;
      await deps.yieldToEventLoop();
    }
  }

  const trimmed = trimByAnchors(all, trimAnchors);
  stats.droppedByCap = all.length - trimmed.length;
  stats.kept = trimmed.length;

  const fileCoverage = buildFileCoverage(trimmed, fileReadMeta);

  const coveredAnchors = computeCoveredAnchors(anchors, {
    coverage: fileCoverage,
    hasMain: (dk) => existing.has(`main-${dk}.log`),
    hasAgent: (dk) => request.reason !== 'manual' && existing.has(`agent-${dk}.ndjson`),
  });

  return { records: trimmed.map(toUploadRecord), stats, coveredAnchors };
}

export interface FileCoverage {
  whole: boolean;
  survivorTs: number[];
}
export type FileCoverageMap = Map<string, FileCoverage>;

export interface CoverageInputs {
  coverage: FileCoverageMap;
  hasMain(dateKey: string): boolean;
  hasAgent(dateKey: string): boolean;
}

function fileCovers(cov: FileCoverage | undefined, a: number, anchors: readonly number[]): boolean {
  if (!cov) return false;
  if (cov.whole) return true;
  return cov.survivorTs.some((ts) => anchorOwns(ts, a, anchors));
}

function anchorOwns(ts: number, a: number, anchors: readonly number[]): boolean {
  const distA = Math.abs(ts - a);
  for (const other of anchors) {
    if (Math.abs(ts - other) < distA) return false;
  }
  return true;
}

export function computeCoveredAnchors(anchors: readonly number[], inputs: CoverageInputs): number[] {
  return anchors.filter((a) => {
    const dk = dateKeyLocal(a);
    const hasMain = inputs.hasMain(dk);
    const hasAgent = inputs.hasAgent(dk);
    if (!hasMain && !hasAgent) return true;
    if (hasMain) return fileCovers(inputs.coverage.get(`${dk}|main`), a, anchors);
    return fileCovers(inputs.coverage.get(`${dk}|agent`), a, anchors);
  });
}

function buildFileCoverage(
  trimmed: readonly ParsedRecord[],
  readMeta: ReadonlyMap<string, { whole: boolean; allCount: number }>,
): FileCoverageMap {
  const coverage: FileCoverageMap = new Map();
  const touch = (key: string): FileCoverage => {
    let cov = coverage.get(key);
    if (!cov) {
      cov = { whole: false, survivorTs: [] };
      coverage.set(key, cov);
    }
    return cov;
  };
  for (const r of trimmed) {
    if (!Number.isFinite(r.tsMs)) continue;
    const kind = r.src === 'main' ? 'main' : 'agent';
    const key = `${dateKeyLocal(r.tsMs)}|${kind}`;
    touch(key).survivorTs.push(r.tsMs);
  }
  for (const [key, meta] of readMeta) {
    if (meta.whole && (coverage.get(key)?.survivorTs.length ?? 0) === meta.allCount) {
      touch(key).whole = true;
    }
  }
  return coverage;
}

async function safeListDir(deps: CollectDeps): Promise<string[]> {
  try {
    return await deps.listDir(deps.logDir);
  } catch {
    return [];
  }
}

function toUploadRecord(record: ParsedRecord): UploadRecord {
  return {
    ts: record.ts,
    level: record.level,
    src: record.src,
    scope: record.scope,
    msg: record.msg,
  };
}

export function trimByAnchors(
  records: readonly ParsedRecord[],
  anchors: readonly number[],
): ParsedRecord[] {
  const sorted = [...records].sort((a, b) => a.tsMs - b.tsMs);
  if (sorted.length <= MAX_RECORDS) return sorted;
  const scored = sorted.map((record, index) => ({
    index,
    record,
    distance: minAnchorDistance(record.tsMs, anchors),
  }));
  scored.sort((a, b) => (a.distance !== b.distance ? a.distance - b.distance : a.index - b.index));
  const keep = scored.slice(0, MAX_RECORDS);
  keep.sort((a, b) => a.index - b.index);
  return keep.map((entry) => entry.record);
}

function minAnchorDistance(tsMs: number, anchors: readonly number[]): number {
  let best = Number.MAX_SAFE_INTEGER;
  for (const anchor of anchors) {
    const d = Math.abs(tsMs - anchor);
    if (d < best) best = d;
  }
  return best;
}
