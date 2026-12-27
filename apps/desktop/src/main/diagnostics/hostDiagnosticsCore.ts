import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { InstalledGhost } from '../../shared/ghost.js';
import type { GhostRuntimeState } from '../cindy-brain/runtime/GhostRuntime.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostNodeRuntimeDiagnosticsSnapshot } from '../cindy-brain/nodeRuntimeBroker.js';
import type { LogStreamHealth } from '../logger.js';
import {
  parseMainLogText,
  startsWithFormatSentinel,
  validateMainLogPrefix,
  type RandomAccessFile,
} from '../log-upload/mainLogReader.js';

export type HostLogFilterLevel = 'debug' | 'info' | 'warn' | 'error';

export interface HostDiagnosticsLogOptions {
  date?: string;
  lines?: number;
  query?: string;
  scope?: string;
  level?: HostLogFilterLevel;
}

export interface HostPluginDiagnosticsEntry {
  id: string;
  instanceId: string;
  name: string;
  version: string;
  enabled: boolean;
  approvalState: string;
  pageState: GhostRuntimeState | null;
  hasNode: boolean;
  harnesses: string[];
  runtime: {
    workerEntries: string[];
    startingWorkerEntries: string[];
    harnessProcessCount: number;
    harnessSpawnBlocked: boolean;
    stopped: boolean;
    liveProcessCount: number;
  };
}

export interface HostPluginRuntimeDiagnostics {
  ok: true;
  host: {
    runtime: 'desktop' | 'host';
    appVersion: string;
    platform: NodeJS.Platform;
    logDir: string | null;
    currentMainLogPath: string | null;
    mainLogHealth: LogStreamHealth;
  };
  brokerDestroyed: boolean;
  plugins: HostPluginDiagnosticsEntry[];
}

export interface HostLogTailEntry {
  ts: string;
  level: string;
  scope: string;
  msg: string;
}

export interface HostLogTailResult {
  ok: true;
  file: string | null;
  date: string | null;
  availableDates: string[];
  totalMatched: number;
  returnedCount: number;
  truncated: boolean;
  redacted: true;
  entries: HostLogTailEntry[];
}

export interface HostDiagnosticsErrorResult {
  ok: false;
  errorCode: string;
  message: string;
}

export interface HostDiagnosticsCoreDeps {
  runtime: 'desktop' | 'host';
  getAppVersion(): string;
  getLogDir(): string;
  getCurrentMainLogPath(): string;
  getMainLogHealth(): LogStreamHealth;
  listInstalledGhosts(): Promise<InstalledGhost[]> | InstalledGhost[];
  getNodeDiagnostics(): GhostNodeRuntimeDiagnosticsSnapshot | null;
  getRuntimeStates?(): Record<string, GhostRuntimeState>;
  homeDir?: string;
  now?: () => number;
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAIN_LOG_FILE_RE = /^main-(\d{4}-\d{2}-\d{2})\.log$/;
const DEFAULT_LINES = 80;
const MAX_LINES = 200;
const TAIL_READ_BYTES = 512 * 1024;
const FORMAT_SCAN_WINDOW_BYTES = 1024 * 1024;
const FORMAT_SCAN_BUDGET_MS = 20_000;
const FORMAT_SCAN_MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_AVAILABLE_DATES = 14;

const LEVEL_RANK: Record<string, number> = {
  TRACE: 0,
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4,
  FATAL: 5,
};

const FILTER_MIN_RANK: Record<HostLogFilterLevel, number> = {
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

function todayDateKey(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function readPluginRuntimeDiagnostics(
  deps: HostDiagnosticsCoreDeps,
  pluginIdFilter?: string,
): Promise<HostPluginRuntimeDiagnostics> {
  const ghosts = await deps.listInstalledGhosts();
  const broker = deps.getNodeDiagnostics();
  const pageStates = deps.getRuntimeStates?.() ?? {};
  const needle = pluginIdFilter?.trim().toLowerCase();

  const plugins: HostPluginDiagnosticsEntry[] = [];
  for (const ghost of ghosts) {
    const instanceId = installedGhostStoragePart(ghost);
    const id = ghost.manifest.id;
    const name = ghost.manifest.name;
    if (needle) {
      const hit = id.toLowerCase() === needle
        || instanceId.toLowerCase() === needle
        || name.toLowerCase().includes(needle);
      if (!hit) continue;
    }
    const byGhost = broker?.byGhost;
    const runtime = (byGhost && Object.prototype.hasOwnProperty.call(byGhost, instanceId)
      ? byGhost[instanceId]
      : undefined) ?? {
      workerEntries: [],
      startingWorkerEntries: [],
      harnessProcessCount: 0,
      harnessSpawnBlocked: false,
      stopped: false,
      liveProcessCount: 0,
    };
    const harnesses = (ghost.manifest.harnesses ?? [])
      .map((item) => item?.id)
      .filter((item): item is string => typeof item === 'string' && item.length > 0);
    const page = (Object.prototype.hasOwnProperty.call(pageStates, instanceId)
      ? pageStates[instanceId]
      : undefined)
      ?? (Object.prototype.hasOwnProperty.call(pageStates, id) ? pageStates[id] : undefined)
      ?? null;
    plugins.push({
      id,
      instanceId,
      name,
      version: ghost.manifest.version,
      enabled: ghost.enabled,
      approvalState: ghost.approval?.state ?? 'missing',
      pageState: page ?? null,
      hasNode: Boolean(ghost.manifest.node),
      harnesses,
      runtime: {
        workerEntries: [...runtime.workerEntries].sort(),
        startingWorkerEntries: [...runtime.startingWorkerEntries].sort(),
        harnessProcessCount: runtime.harnessProcessCount,
        harnessSpawnBlocked: runtime.harnessSpawnBlocked,
        stopped: runtime.stopped,
        liveProcessCount: runtime.liveProcessCount,
      },
    });
  }
  plugins.sort((a, b) => a.id.localeCompare(b.id) || a.instanceId.localeCompare(b.instanceId));

  const logDir = deps.getLogDir() || null;
  const currentMainLogPath = deps.getCurrentMainLogPath() || null;

  return {
    ok: true,
    host: {
      runtime: deps.runtime,
      appVersion: deps.getAppVersion(),
      platform: process.platform,
      logDir,
      currentMainLogPath,
      mainLogHealth: deps.getMainLogHealth(),
    },
    brokerDestroyed: broker?.destroyed ?? false,
    plugins,
  };
}

function createFormatScanFile(file: RandomAccessFile, endOffset: number): RandomAccessFile {
  const deadline = performance.now() + FORMAT_SCAN_BUDGET_MS;
  let window: Buffer = Buffer.alloc(0);
  let windowStart = 0;
  let openLineBytes = 0;
  return {
    size: async () => endOffset,
    read: async (offset, length) => {
      if (offset < windowStart || offset >= windowStart + window.length) {
        window = await file.read(offset, Math.min(FORMAT_SCAN_WINDOW_BYTES, endOffset - offset));
        if (performance.now() > deadline) throw new Error('日志格式校验超过时限，请稍后重试。');
        windowStart = offset;
        const firstNewline = window.indexOf(10);
        const carriedLineBytes = openLineBytes + (firstNewline < 0 ? window.length : firstNewline);
        if (carriedLineBytes > FORMAT_SCAN_MAX_LINE_BYTES) throw new Error('日志单行过长，无法完成格式校验。');
        openLineBytes = firstNewline < 0 ? carriedLineBytes : window.length - window.lastIndexOf(10) - 1;
      }
      const start = offset - windowStart;
      return window.subarray(start, start + length);
    },
  };
}

export async function readHostMainLogTail(
  deps: Pick<HostDiagnosticsCoreDeps, 'getLogDir' | 'homeDir' | 'now'>,
  options: HostDiagnosticsLogOptions = {},
): Promise<HostLogTailResult | HostDiagnosticsErrorResult> {
  const logDir = deps.getLogDir();
  if (!logDir) {
    return { ok: false, errorCode: 'HOST_NOT_READY', message: '宿主日志目录尚未初始化。' };
  }
  if (options.date !== undefined && !DATE_KEY_RE.test(options.date)) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'date 必须为 YYYY-MM-DD 格式。' };
  }

  let dirEntries: string[];
  try {
    dirEntries = await fsp.readdir(logDir);
  } catch (error) {
    return {
      ok: false,
      errorCode: 'LOG_UNAVAILABLE',
      message: `无法读取日志目录: ${(error as Error)?.message ?? String(error)}`,
    };
  }

  const availableDates = dirEntries
    .map((name) => MAIN_LOG_FILE_RE.exec(name)?.[1] ?? null)
    .filter((date): date is string => date !== null)
    .sort()
    .reverse();
  const listedDates = availableDates.slice(0, MAX_AVAILABLE_DATES);

  const today = todayDateKey(deps.now?.() ?? Date.now());
  const targetDate = options.date ?? (availableDates.includes(today) ? today : availableDates[0] ?? null);
  if (!targetDate || !availableDates.includes(targetDate)) {
    return {
      ok: true,
      file: null,
      date: targetDate,
      availableDates: listedDates,
      totalMatched: 0,
      returnedCount: 0,
      truncated: false,
      redacted: true,
      entries: [],
    };
  }

  const fileName = `main-${targetDate}.log`;
  const filePath = path.join(logDir, fileName);
  let rawText = '';
  let fromFileStart = true;
  let escapedFormat = false;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const stat = await fh.stat();
    if (!stat.isFile()) {
      return { ok: false, errorCode: 'LOG_UNAVAILABLE', message: `${fileName} 不是普通文件。` };
    }
    const randomFile: RandomAccessFile = {
      size: async () => Number(stat.size),
      read: async (offset, length) => {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh!.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      },
    };
    escapedFormat = await startsWithFormatSentinel(randomFile);
    if (!escapedFormat) {
      return {
        ok: true,
        file: fileName,
        date: targetDate,
        availableDates: listedDates,
        totalMatched: 0,
        returnedCount: 0,
        truncated: false,
        redacted: true,
        entries: [],
      };
    }
    const readLen = Math.min(stat.size, TAIL_READ_BYTES);
    const startOffset = stat.size - readLen;
    fromFileStart = startOffset === 0;
    const tail = await randomFile.read(startOffset, readLen);
    if (tail.length !== readLen) {
      return { ok: false, errorCode: 'LOG_UNAVAILABLE', message: `${fileName} 在读取期间发生变化，请重试。` };
    }

    if (fromFileStart) {
      escapedFormat = await startsWithFormatSentinel({
        size: async () => tail.length,
        read: async (offset, length) => tail.subarray(offset, offset + length),
      });
      rawText = tail.toString('utf8');
    } else {
      const newline = tail.indexOf(10);
      const prefixEnd = startOffset + newline + 1;
      const scanFile = createFormatScanFile(randomFile, prefixEnd);
      const prefixValid = newline >= 0
        && await startsWithFormatSentinel(scanFile)
        && await validateMainLogPrefix(scanFile, prefixEnd);
      if (!tail.equals(await randomFile.read(startOffset, readLen))) {
        return { ok: false, errorCode: 'LOG_UNAVAILABLE', message: `${fileName} 在读取期间发生变化，请重试。` };
      }
      if (prefixValid) rawText = tail.toString('utf8');
    }
  } catch (error) {
    return {
      ok: false,
      errorCode: 'LOG_UNAVAILABLE',
      message: `无法读取 ${fileName}: ${(error as Error)?.message ?? String(error)}`,
    };
  } finally {
    await fh?.close().catch(() => undefined);
  }

  const homeDir = deps.homeDir ?? os.homedir();
  const parsedResult = parseMainLogText(rawText, {
    fromFileStart,
    escapedFormat,
    windowEndsAtEof: true,
    homeDir,
  });
  const parsed: HostLogTailEntry[] = parsedResult.records.map((record) => ({
    ts: record.ts,
    level: record.level.trim().toUpperCase(),
    scope: record.scope,
    msg: record.msg.trimEnd(),
  }));

  const minRank = options.level ? FILTER_MIN_RANK[options.level] : 0;
  const scopeFilter = options.scope?.trim().toLowerCase() ?? '';
  const queryFilter = options.query?.trim().toLowerCase() ?? '';

  const matched = parsed.filter((entry) => {
    const rank = LEVEL_RANK[entry.level] ?? 2;
    if (rank < minRank) return false;
    if (scopeFilter) {
      const lowerScope = entry.scope.toLowerCase();
      if (lowerScope !== scopeFilter
        && !lowerScope.startsWith(`${scopeFilter}/`)
        && !lowerScope.startsWith(`${scopeFilter}:`)) return false;
    }
    if (queryFilter) {
      if (!entry.msg.toLowerCase().includes(queryFilter) && !entry.scope.toLowerCase().includes(queryFilter)) {
        return false;
      }
    }
    return true;
  });

  const maxLines = Math.max(1, Math.min(MAX_LINES, Math.floor(options.lines ?? DEFAULT_LINES)));
  const tailSlice = matched.slice(-maxLines);

  const selected: HostLogTailEntry[] = [];
  let bytes = 0;
  let byteTruncated = false;
  const responseBudget = MAX_RESPONSE_BYTES - 2048;
  for (let i = tailSlice.length - 1; i >= 0; i -= 1) {
    const entry = tailSlice[i];
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (selected.length > 0 && bytes + size > responseBudget) {
      byteTruncated = true;
      break;
    }
    selected.push(entry);
    bytes += size;
  }
  selected.reverse();
  const result: HostLogTailResult = {
    ok: true,
    file: fileName,
    date: targetDate,
    availableDates: listedDates,
    totalMatched: matched.length,
    returnedCount: selected.length,
    truncated: !fromFileStart || parsedResult.stoppedAtFormatViolation || matched.length > selected.length || byteTruncated,
    redacted: true,
    entries: selected,
  };
  while (result.entries.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > responseBudget) {
    result.entries.shift();
    result.returnedCount = result.entries.length;
    result.truncated = true;
  }
  return result;
}
