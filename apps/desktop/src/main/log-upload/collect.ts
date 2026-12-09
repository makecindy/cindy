import {
  formatDiagnosticErrorLine,
  sanitizeDiagnosticError,
  type DiagnosticErrorInput,
} from '@cindy/maker-shared/diagnostic-errors';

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
  truncateMsg,
  type RandomAccessFile,
} from './mainLogReader';
import { redact } from './redact';
import type { CollectResult, CollectStats, ParsedRecord, UploadRecord } from './types';
import type { LogUploadReason } from '../../shared/logUpload';

export interface ExtraMainLogDir {
  prefix: string;
  dir: string;
}

export interface ExtraAuxiliaryFile {
  path: string;
  scope: string;
  format?: 'update-script' | 'diag-error';
}

export interface CollectDeps {
  logDir: string;
  extraMainLogDirs?: readonly ExtraMainLogDir[];
  extraAuxiliaryFiles?: readonly ExtraAuxiliaryFile[];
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
  kind: 'main' | 'agent' | 'aux';
  dateKey: string;
  anchorDistanceMs: number;
  scopePrefix?: string;
  auxScope?: string;
  auxFormat?: 'update-script' | 'diag-error';
}

interface CollectedRecord extends ParsedRecord {
  coverageKind?: 'main' | 'agent';
}

const AUXILIARY_LOG_FILES: ReadonlyArray<{
  name: string;
  scope: string;
  format: 'update-script' | 'diag-error';
}> = [{ name: 'cindy-update.log', scope: 'update-script', format: 'update-script' }];

const MAX_AUXILIARY_BYTES = 64 * 1024;
const MAX_AUXILIARY_LINES = 100;
const FUTURE_TS_SKEW_MS = 5 * 60 * 1000;
const UNIX_DATE_RE =
  /^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+([A-Za-z0-9_+-]{2,6})\s+(\d{4})$/;
const WINDOWS_UPDATER_LINE_RE =
  /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{3})?)\]\s+\[(INFO|WARN|ERROR)\]\s+(\[(?:cindy-updater|installer|pid_wait|command|logger)\].*)$/;
const UNIX_UPDATER_LINE_RE = /^\[([^\]]+)\]\s+(.+)$/;
const KNOWN_UPDATE_SCRIPT_MSG_RE =
  /^(?:Update script started|target app=|PID \d+ still alive|FATAL:|Process \d+ exited|Extracting:|ditto exit code:|DITTO FAILED|new app found:|instance\(s\) launched|SIGKILL stragglers|Removing old app:|Moving new app|mv exit code:|xattr cleared|Starting app:|open exit code:|initial open failed|PROCESS VERIFIED:|PROCESS START FAILED:|Cleanup done|invoking elevated installer|install exit code:|INSTALL FAILED|relaunch spawn exit code:|launched pid |still not up|WARNING: relaunch not verified|Update script finished)/;
const DIAG_ERROR_AUX_LINE_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2}))\s+diag-error\s+(\{.*\})$/;

function parseAuxTimestamp(raw: string): number | null {
  const trimmed = raw.trim();
  const unix = UNIX_DATE_RE.exec(trimmed);
  if (unix) {
    const tz = unix[6].toUpperCase();
    if (tz === 'UTC' || tz === 'GMT' || /^[+-]\d{4}$/.test(tz)) {
      const explicit = Date.parse(
        `${unix[1]} ${unix[2]} ${unix[7]} ${unix[3]}:${unix[4]}:${unix[5]} ${tz}`,
      );
      return Number.isFinite(explicit) ? explicit : null;
    }
    const local = Date.parse(`${unix[1]} ${unix[2]} ${unix[7]} ${unix[3]}:${unix[4]}:${unix[5]}`);
    return Number.isFinite(local) ? local : null;
  }
  const direct = Date.parse(trimmed);
  return Number.isFinite(direct) ? direct : null;
}

function classifyUpdateScriptLevel(body: string): 'info' | 'warn' | 'error' {
  if (/^(?:FATAL:|DITTO FAILED|INSTALL FAILED|PROCESS START FAILED)/.test(body)) return 'error';
  if (/^(?:WARNING:|initial open failed|still not up|PID \d+ still alive|SIGKILL stragglers)/.test(body)) {
    return 'warn';
  }
  return 'info';
}

function parseAuxiliaryFile(
  text: string,
  options: {
    scope: string;
    format: 'update-script' | 'diag-error';
    minTsMs: number;
    maxTsMs: number;
    fromFileStart: boolean;
    homeDir: string;
  },
): { records: CollectedRecord[]; linesScanned: number; droppedBySource: number } {
  const rawLines = text.split('\n');
  const startIdx = options.fromFileStart ? 0 : 1;
  const parsed: CollectedRecord[] = [];
  let droppedBySource = 0;

  for (let i = startIdx; i < rawLines.length; i += 1) {
    const line = rawLines[i].replace(/\r$/, '').trim();
    if (!line) continue;

    if (options.format === 'diag-error') {
      const m = DIAG_ERROR_AUX_LINE_RE.exec(line);
      if (!m) {
        droppedBySource += 1;
        continue;
      }
      const tsMs = parseAuxTimestamp(m[1]);
      if (tsMs === null || tsMs < options.minTsMs || tsMs > options.maxTsMs) {
        droppedBySource += 1;
        continue;
      }
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(m[2]);
      } catch {
        droppedBySource += 1;
        continue;
      }
      const sanitized = sanitizeDiagnosticError(rawJson as DiagnosticErrorInput);
      if (!sanitized) {
        droppedBySource += 1;
        continue;
      }
      parsed.push({
        ts: new Date(tsMs).toISOString(),
        tsMs,
        level: sanitized.severity,
        src: 'main',
        scope: options.scope,
        msg: truncateMsg(redact(formatDiagnosticErrorLine(sanitized), options.homeDir)),
      });
      continue;
    }

    const win = WINDOWS_UPDATER_LINE_RE.exec(line);
    if (win) {
      const tsMs = parseAuxTimestamp(win[1]);
      if (tsMs === null || tsMs < options.minTsMs || tsMs > options.maxTsMs) {
        droppedBySource += 1;
        continue;
      }
      parsed.push({
        ts: new Date(tsMs).toISOString(),
        tsMs,
        level: win[2].toLowerCase(),
        src: 'main',
        scope: options.scope,
        msg: truncateMsg(redact(win[3], options.homeDir)),
      });
      continue;
    }

    const unix = UNIX_UPDATER_LINE_RE.exec(line);
    if (unix && KNOWN_UPDATE_SCRIPT_MSG_RE.test(unix[2])) {
      const tsMs = parseAuxTimestamp(unix[1]);
      if (tsMs === null || tsMs < options.minTsMs || tsMs > options.maxTsMs) {
        droppedBySource += 1;
        continue;
      }
      parsed.push({
        ts: new Date(tsMs).toISOString(),
        tsMs,
        level: classifyUpdateScriptLevel(unix[2]),
        src: 'main',
        scope: options.scope,
        msg: truncateMsg(redact(unix[2], options.homeDir)),
      });
      continue;
    }

    droppedBySource += 1;
  }

  const records = parsed.length > MAX_AUXILIARY_LINES ? parsed.slice(-MAX_AUXILIARY_LINES) : parsed;
  return {
    records,
    linesScanned: Math.max(0, rawLines.length - startIdx),
    droppedBySource,
  };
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

  const existing = new Set(await safeListDir(deps, deps.logDir));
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
  const oldestDateKey = dateKeys[dateKeys.length - 1] ?? dateKeyLocal(nowMs);
  const oldestDayStart = Date.parse(`${oldestDateKey}T00:00:00`);
  const auxMinTsMs = Number.isFinite(oldestDayStart)
    ? oldestDayStart
    : nowMs - lookbackDays * DAY_MS;
  const auxMaxTsMs = nowMs + FUTURE_TS_SKEW_MS;

  for (const aux of AUXILIARY_LOG_FILES) {
    if (existing.has(aux.name)) {
      plans.push({
        path: deps.joinPath(deps.logDir, aux.name),
        kind: 'aux',
        dateKey: dateKeys[0] ?? dateKeyLocal(nowMs),
        anchorDistanceMs: Number.MAX_SAFE_INTEGER - 1,
        auxScope: aux.scope,
        auxFormat: aux.format,
      });
    }
  }
  for (const extra of deps.extraMainLogDirs ?? []) {
    if (!extra.dir || extra.dir === deps.logDir) continue;
    const extraExisting = new Set(await safeListDir(deps, extra.dir));
    for (const dateKey of dateKeys) {
      const mainName = `main-${dateKey}.log`;
      if (!extraExisting.has(mainName)) continue;
      plans.push({
        path: deps.joinPath(extra.dir, mainName),
        kind: 'main',
        dateKey,
        anchorDistanceMs: dayAnchorDistance(dateKey, trimAnchors) + 1,
        scopePrefix: extra.prefix,
      });
    }
  }
  for (const extraAux of deps.extraAuxiliaryFiles ?? []) {
    if (!extraAux.path) continue;
    plans.push({
      path: extraAux.path,
      kind: 'aux',
      dateKey: dateKeys[0] ?? dateKeyLocal(nowMs),
      anchorDistanceMs: Number.MAX_SAFE_INTEGER,
      auxScope: extraAux.scope,
      auxFormat:
        extraAux.format ?? (extraAux.scope.endsWith('diag-error') ? 'diag-error' : 'update-script'),
    });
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
  const all: CollectedRecord[] = [];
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

      const perFileBudget =
        plan.kind === 'aux'
          ? Math.min(MAX_AUXILIARY_BYTES, budget)
          : Math.min(MAX_BYTES_PER_FILE, budget);

      const dayAnchor = plan.kind === 'aux' ? null : earliestAnchorOnDay(plan.dateKey, anchors);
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
        const scopedRecords: CollectedRecord[] = plan.scopePrefix
          ? parsed.records.map((r) => ({ ...r, scope: `${plan.scopePrefix}/${r.scope}` }))
          : parsed.records.map((r) => ({ ...r, coverageKind: 'main' }));
        all.push(...scopedRecords);
        stats.linesScanned += parsed.linesScanned;
        stats.droppedBySource += parsed.droppedBySource;
        if (parsed.stoppedAtFormatViolation) stats.mainFilesStoppedAtViolation += 1;
        if (!plan.scopePrefix) {
          noteRead(
            plan.dateKey,
            'main',
            wholeRead && !parsed.stoppedAtFormatViolation,
            parsed.records.length,
          );
        }
        sinceLastYield += parsed.linesScanned;
      } else if (plan.kind === 'aux') {
        const parsed = parseAuxiliaryFile(text, {
          scope: plan.auxScope ?? 'update-script',
          format: plan.auxFormat ?? 'update-script',
          minTsMs: auxMinTsMs,
          maxTsMs: auxMaxTsMs,
          fromFileStart,
          homeDir: deps.homeDir,
        });
        all.push(...parsed.records);
        stats.linesScanned += parsed.linesScanned;
        stats.droppedBySource += parsed.droppedBySource;
        sinceLastYield += parsed.linesScanned;
      } else {
        const parsed = parseAgentLogText(text, {
          fromFileStart,
          homeDir: deps.homeDir,
        });
        all.push(...parsed.records.map((r) => ({ ...r, coverageKind: 'agent' as const })));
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
  trimmed: readonly CollectedRecord[],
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
    if (!r.coverageKind || !Number.isFinite(r.tsMs)) continue;
    const key = `${dateKeyLocal(r.tsMs)}|${r.coverageKind}`;
    touch(key).survivorTs.push(r.tsMs);
  }
  for (const [key, meta] of readMeta) {
    if (meta.whole && (coverage.get(key)?.survivorTs.length ?? 0) === meta.allCount) {
      touch(key).whole = true;
    }
  }
  return coverage;
}

async function safeListDir(deps: CollectDeps, dir: string): Promise<string[]> {
  try {
    return await deps.listDir(dir);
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

export function trimByAnchors<T extends ParsedRecord>(
  records: readonly T[],
  anchors: readonly number[],
): T[] {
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
