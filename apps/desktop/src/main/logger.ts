import path from 'node:path';
import fs from 'node:fs';
import util from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { BoundedLogWriter } from './bounded-log-writer.js';
import { CcDebugRawTailer } from './cc-debug-raw-tailer.js';

import { LOG_RETENTION_DAYS } from '../shared/logRetention';
import {
  escapeMainLogContinuationLines,
  RECORD_FORMAT_SENTINEL_MSG,
  RECORD_FORMAT_SENTINEL_SCOPE,
} from '../shared/mainLogRecordFormat';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5,
};

const LEVEL_TAG: Record<LogLevel, string> = {
  trace: 'TRACE', debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR', fatal: 'FATAL',
};

function parseLevel(s: string | undefined, fallback: LogLevel): LogLevel {
  if (!s) return fallback;
  const l = s.toLowerCase();
  if (l in LEVEL_PRIORITY) return l as LogLevel;
  return fallback;
}

let currentLevel: LogLevel = 'info';
let isDevMode = false;
let initialized = false;
let appVersion = 'unknown';

const AGENT_LOG_EXT = '.ndjson';

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
const KEEP_RECENT_BYTES = 2 * 1024 * 1024;
export const MAX_MAIN_LOG_BYTES_PER_DAY = 32 * 1024 * 1024;
const NODE_PROC_WARNING_PREFIX = /^\(node:\d+\)\s/;
const NODE_PROC_WARNING_KIND = /^\(node:\d+\)\s+(?:\[[^\]]+\]\s+)?([A-Za-z][\w]*)/;
const WARN_FOLD_WINDOW_MS = 60_000;
const WARN_FOLD_MAX_KEYS = 64;
const MAIN_LOG_RESERVE_PREFIX = '.main-log-reserve-';
const MAIN_LOG_RESERVE_INSTANCE_UNKNOWN = '0';
const PROCESS_START_IDENTITY_TOLERANCE_MS = 2_000;
let mainLogDayByteLimit = MAX_MAIN_LOG_BYTES_PER_DAY;
let mainLogBudgetDateKey = '';
let mainLogBudgetBytes = 0;
let mainLogBudgetDiskBytes = 0;
let mainLogAdmitReserveBytes = 0;
let mainForeignReserve: Record<string, number> = {};
const mainLogBudgetNoticeDates = new Set<string>();
let mainLogReserveFileName = '';
let mainLogReserveInstance = '';
let mainLogReservePublished = '';
const warnFolds = new Map<string, { nextAt: number; suppressed: number }>();

export const __testing = {
  setMainLogDayByteLimit(limit: number): void {
    mainLogDayByteLimit = limit;
  },
  processStartIdentityKey(pid: number): string {
    const probe = probeProcessStartIdentity(pid);
    return probe.status === 'found' ? probe.key : MAIN_LOG_RESERVE_INSTANCE_UNKNOWN;
  },
};

type AgentSource = 'maker' | 'proxy' | 'cc-debug';
interface AgentLogRecord {
  ts: number;
  tz: number;
  seq: number;
  level: LogLevel;
  source: AgentSource;
  scope: string;
  sessionId: string;
  msg: string;
}

const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 30_000;
const DERIVED_STREAM_ERROR_CODES = new Set(['ERR_STREAM_DESTROYED', 'ERR_STREAM_ALREADY_FINISHED']);

export interface LogStreamFailure {
  stage: 'open' | 'write';
  code: string;
  message: string;
  at: number;
}

export interface LogStreamHealth {
  initialized: boolean;
  active: boolean;
  lastFailure: LogStreamFailure | null;
}

interface DailySlot {
  stream: fs.WriteStream | null;
  dir: string;
  dateKey: string;
  prefix: string;
  ext: string;
  lastFailure: LogStreamFailure | null;
  nextRetryAt: number;
  retryDelayMs: number;
  sentinelWritten: boolean;
  reportedFailure: string;
}
function createDailySlot(dir: string, prefix: string, ext: string): DailySlot {
  return {
    stream: null,
    dir,
    dateKey: '',
    prefix,
    ext,
    lastFailure: null,
    nextRetryAt: 0,
    retryDelayMs: STREAM_RETRY_MIN_MS,
    sentinelWritten: false,
    reportedFailure: '',
  };
}
const mainSlot: DailySlot = createDailySlot('', 'main-', '.log');
const agentSlot: DailySlot = createDailySlot('', 'agent-', AGENT_LOG_EXT);
let agentSeq = 0;

interface PendingMainWrite {
  dateKey: string;
  line: string;
  isSentinel?: boolean;
  isFatal?: boolean;
}

interface InFlightMainWrite {
  stream: fs.WriteStream;
  dateKey: string;
  payload: string;
  hasSentinel: boolean;
  fatalLines: string[];
}

const mainPendingQueue: PendingMainWrite[] = [];
const MAX_BACKOFF_FATAL_QUEUE = 32;
let mainPumpTimer: ReturnType<typeof setImmediate> | null = null;
const mainInFlights: InFlightMainWrite[] = [];
const mainFailedRetiredFatals: PendingMainWrite[] = [];
let mainSyncMode = false;

const SESSIONS_DIR = 'sessions';
const MAX_OPEN_SESSION_SLOTS = 32;
const sessionSlots = new Map<string, DailySlot>();
const sessionStreams = new Set<fs.WriteStream>();
let logsSealed = false;
let sessionCleanup: Promise<void> | undefined;
const dailyCleanups = new Set<Promise<void>>();
let logRootDir = '';
let userDataLogsPointerDir = '';
const CURRENT_MAIN_LOG_POINTER = 'current.log';
const agentLogWriter = new BoundedLogWriter();
let droppedAgentRecords = 0;
const ccDebugRawTailer = new CcDebugRawTailer(writeCcDebugLine);

export function trackSessionCcDebugFile(file: string, sessionId = ''): () => void {
  return ccDebugRawTailer.register(file, sessionId);
}

export function setCcDebugTailingEnabled(enabled: boolean): void {
  ccDebugRawTailer.setEnabled(enabled);
}

function isMakerScope(scope: string): boolean {
  return /^(r:)?maker(\/|$)/.test(scope);
}

function isCcProxyScope(scope: string): boolean {
  return /^cc-proxy(\/|$)/.test(scope);
}

function isCodexProxyScope(scope: string): boolean {
  return /^codex-proxy(\/|$)/.test(scope);
}

function isAgentScope(scope: string): boolean {
  return isMakerScope(scope) || isCcProxyScope(scope) || isCodexProxyScope(scope);
}

function sourceForScope(scope: string): AgentSource {
  return isCcProxyScope(scope) || isCodexProxyScope(scope) ? 'proxy' : 'maker';
}

const AGENT_SESSION_ID_RE = /(?:^|\/)(?:s:|session\/)([0-9a-fA-F-]{8,36})(?:\/|$)/;
function extractSessionId(scope: string): string {
  const m = AGENT_SESSION_ID_RE.exec(scope);
  return m ? m[1] : '';
}

function trimPlan(size: number): { keep: number; start: number } {
  const keep = Math.min(size, KEEP_RECENT_BYTES);
  return { keep, start: size - keep };
}

function trimBuffer(recent: Buffer): Buffer {
  const nl = recent.indexOf(0x0a);
  return nl >= 0 && nl < recent.length - 1 ? recent.subarray(nl + 1) : recent;
}

export function keepRecentSync(filePath: string): void {
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch { return; }
  if (size <= MAX_FILE_SIZE_BYTES) return;

  const { keep, start } = trimPlan(size);
  let recent: Buffer | null = null;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      recent = Buffer.alloc(keep);
      fs.readSync(fd, recent, 0, keep, start);
    } finally {
      try { fs.closeSync(fd); } catch { }
    }
  } catch { }

  try {
    fs.writeFileSync(filePath, recent ? trimBuffer(recent) : '');
  } catch { }
}

export function keepRecentSessionCcDebugSync(): void {
  if (!logRootDir) return;
  const base = path.join(logRootDir, SESSIONS_DIR);
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    keepRecentSync(path.join(base, d.name, 'cc-debug.raw.log'));
  }
}

const origStdout = process.stdout.write.bind(process.stdout);
const origStderr = process.stderr.write.bind(process.stderr);
let devTerminalMirrorEnabled = true;

export function disableDevTerminalMirror(): void {
  devTerminalMirrorEnabled = false;
}

export function isBrokenStdioError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EIO' || code === 'EPIPE';
}

export function isMacConnectAddressUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const error = err as NodeJS.ErrnoException;
  return error.code === 'EADDRNOTAVAIL' && error.syscall === 'connect' &&
    process.platform === 'darwin' && 'type' in process && process.type === 'browser';
}

const CONNECT_WARNING_INTERVAL_MS = 60_000;
let nextConnectWarningAt = 0;

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'ECONNREFUSED':
    case 'ECONNABORTED':
    case 'ENETUNREACH':
    case 'ENETDOWN':
    case 'EHOSTUNREACH':
    case 'EHOSTDOWN':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'UND_ERR_SOCKET':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return true;
    default:
      break;
  }
  return (err as Error).message === 'Opening handshake has timed out';
}

const DEV_TERMINAL_LINE_MAX_CHARS = 8 * 1024;

let devTerminalPaused = false;
let devTerminalDroppedLines = 0;

export function truncateDevTerminalLine(line: string): string {
  if (line.length <= DEV_TERMINAL_LINE_MAX_CHARS) return line;
  return (
    line.slice(0, DEV_TERMINAL_LINE_MAX_CHARS) +
    `... (terminal mirror truncated, ${line.length} chars; full line in log file)\n`
  );
}

function writeDevTerminal(write: (chunk: string) => boolean, line: string): void {
  if (!devTerminalMirrorEnabled) return;
  if (devTerminalPaused) {
    devTerminalDroppedLines++;
    return;
  }
  try {
    const flushed = write(truncateDevTerminalLine(line));
    if (!flushed) {
      const stream = write === origStderr ? process.stderr : process.stdout;
      devTerminalPaused = true;
      stream.once('drain', () => {
        devTerminalPaused = false;
        if (devTerminalDroppedLines > 0) {
          const dropped = devTerminalDroppedLines;
          devTerminalDroppedLines = 0;
          try {
            write(`[logger] terminal mirror dropped ${dropped} line(s) under backpressure (files kept full content)\n`);
          } catch { }
        }
      });
    }
  } catch (err) {
    if (isBrokenStdioError(err)) {
      devTerminalMirrorEnabled = false;
      return;
    }
    throw err;
  }
}

export interface InitOptions {
  isDev?: boolean;
  level?: LogLevel;
  logDir?: string;
  isPackaged?: boolean;
  userDataDir?: string;
  version?: string;
}

function readLevelFromConfigFile(userDataDir: string): LogLevel | undefined {
  try {
    const cfgPath = path.join(userDataDir, 'log-config.json');
    const raw = fs.readFileSync(cfgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { level?: string };
    if (parsed.level && parsed.level.toLowerCase() in LEVEL_PRIORITY) {
      return parsed.level.toLowerCase() as LogLevel;
    }
  } catch { }
  return undefined;
}

export function resolveInitialLogLevel(input: {
  envLevel: string | undefined;
  isDev: boolean;
  configDirs: readonly string[];
  optsLevel?: LogLevel;
}): LogLevel {
  let fileLevel: LogLevel | undefined;
  for (const dir of input.configDirs) {
    fileLevel = readLevelFromConfigFile(dir);
    if (fileLevel) break;
  }
  return parseLevel(input.envLevel, fileLevel ?? input.optsLevel ?? (input.isDev ? 'trace' : 'info'));
}

function requireUserDataDir(userDataDir: string | undefined): string {
  if (!userDataDir) {
    throw new Error('initLogger: userDataDir is required when packaged (pass logDir instead)');
  }
  return userDataDir;
}

export function initLogger(opts?: InitOptions): void {
  if (initialized) return;
  initialized = true;
  appVersion = opts?.version ?? 'unknown';

  isDevMode = opts?.isDev ?? !(opts?.isPackaged ?? true);
  const logDir = opts?.logDir ?? (isDevMode
    ? path.resolve(__dirname, '../../logs')
    : path.join(requireUserDataDir(opts?.userDataDir), 'logs'));

  const cfgDir = isDevMode ? logDir : path.dirname(logDir);
  currentLevel = resolveInitialLogLevel({
    envLevel: process.env.LOG_LEVEL,
    isDev: isDevMode,
    configDirs: isDevMode && opts?.userDataDir ? [cfgDir, opts.userDataDir] : [cfgDir],
    optsLevel: opts?.level,
  });

  try {
    fs.mkdirSync(logDir, { recursive: true });
    logRootDir = logDir;
    const candidatePointerDir = opts?.userDataDir ? path.join(opts.userDataDir, 'logs') : '';
    userDataLogsPointerDir = candidatePointerDir && path.resolve(candidatePointerDir) !== path.resolve(logDir)
      ? candidatePointerDir
      : '';
    mainSlot.dir = logDir;
    agentSlot.dir = logDir;
    const ownStart = probeProcessStartIdentity(process.pid);
    mainLogReserveInstance = ownStart.status === 'found' ? ownStart.key : MAIN_LOG_RESERVE_INSTANCE_UNKNOWN;
    mainLogReserveFileName = `${MAIN_LOG_RESERVE_PREFIX}${process.pid}-${mainLogReserveInstance}-${Math.random().toString(36).slice(2, 10)}`;
    mainLogReservePublished = '';
    mainForeignReserve = {};
    const bootNow = new Date();
    ensureDailySlot(mainSlot, bootNow);
    ensureDailySlot(agentSlot, bootNow);
    purgeLegacyAgentLogs(logDir);
    sessionCleanup = cleanupOldSessions(logDir);
  } catch (err) {
    origStderr(`[logger init] failed to setup log dir: ${(err as Error).message}\n`);
  }
  if (isDevMode) {
    writeDevTerminal(origStdout, `[logger] dev log dir: ${logDir}\n`);
  }

  const fallback = createLogger('console');
  console.log = (...args: unknown[]) => fallback.info(...args);
  console.info = (...args: unknown[]) => fallback.info(...args);
  console.warn = (...args: unknown[]) => fallback.warn(...args);
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && NODE_PROC_WARNING_PREFIX.test(args[0])) {
      fallback.warn(...args);
      return;
    }
    fallback.error(...args);
  };
  console.debug = (...args: unknown[]) => fallback.debug(...args);
  console.trace = (...args: unknown[]) => fallback.trace(...args);

  process.on('uncaughtException', (err) => {
    if (isBrokenStdioError(err)) return;
    if (isMacConnectAddressUnavailable(err)) {
      const now = Date.now();
      if (now >= nextConnectWarningAt) {
        nextConnectWarningAt = now + CONNECT_WARNING_INTERVAL_MS;
        emit('warn', 'process', ['transient network error syscall=connect code=EADDRNOTAVAIL']);
      }
      return;
    }
    emit('fatal', 'process', ['uncaughtException:', err?.stack || err?.message || err]);
  });
  process.on('unhandledRejection', (reason) => {
    emit('fatal', 'process', ['unhandledRejection:', reason]);
  });
  process.on('exit', () => {
    flushMainLogSync({ enterSyncMode: true });
  });

  emit('info', 'logger', [
    `=== App started === v${appVersion} level=${currentLevel} isDev=${isDevMode}`,
  ]);
}

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

export function getLogDir(): string {
  return logRootDir;
}

export function getCurrentMainLogPath(): string {
  if (!mainSlot.dir || !mainSlot.dateKey) return '';
  return dailyLogPath(mainSlot, mainSlot.dateKey);
}

function updateSymlinkPointer(linkDir: string, target: string): void {
  if (!linkDir || !target) return;
  const linkPath = path.join(linkDir, CURRENT_MAIN_LOG_POINTER);
  const tmpPath = path.join(linkDir, `.${CURRENT_MAIN_LOG_POINTER}.${process.pid}.tmp`);
  try {
    fs.mkdirSync(linkDir, { recursive: true });
    try { fs.unlinkSync(tmpPath); } catch { }
    fs.symlinkSync(target, tmpPath);
    fs.renameSync(tmpPath, linkPath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { }
    try {
      fs.unlinkSync(linkPath);
      fs.symlinkSync(target, linkPath);
    } catch {
    }
  }
}

function updateCurrentMainLogPointers(targetFilePath: string): void {
  if (!targetFilePath) return;
  if (mainSlot.dir) {
    updateSymlinkPointer(mainSlot.dir, path.basename(targetFilePath));
  }
  if (userDataLogsPointerDir && path.resolve(userDataLogsPointerDir) !== path.resolve(mainSlot.dir)) {
    updateSymlinkPointer(userDataLogsPointerDir, path.resolve(targetFilePath));
  }
}

export function getLogStreamHealth(): { main: LogStreamHealth; agent: LogStreamHealth } {
  return { main: slotHealth(mainSlot), agent: slotHealth(agentSlot) };
}
function slotHealth(slot: DailySlot): LogStreamHealth {
  const active = slot.stream !== null || (slot === mainSlot && mainSyncMode && slot.lastFailure === null);
  return { initialized: slot.dir !== '', active, lastFailure: slot.lastFailure };
}

export function resolveSessionCcDebugFile(sessionId?: string): string | undefined {
  if (!logRootDir || !sessionId) return undefined;
  const dir = path.join(logRootDir, SESSIONS_DIR, sessionId);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { }
  return path.join(dir, 'cc-debug.raw.log');
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[currentLevel];
}

function localTimestamp(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  const tzH = pad(Math.floor(abs / 60));
  const tzM = pad(abs % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${tzH}:${tzM}`
  );
}

function dateKeyLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dailyLogPath(slot: DailySlot, dateKey: string): string {
  return path.join(slot.dir, `${slot.prefix}${dateKey}${slot.ext}`);
}

async function cleanupOldDailyLogs(dir: string, prefix: string, ext: string): Promise<void> {
  let files: string[];
  try { files = await fs.promises.readdir(dir); } catch { return; }
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const f of files) {
    if (logsSealed) return;
    if (f.startsWith(MAIN_LOG_RESERVE_PREFIX)) {
      if (!f.endsWith('.tmp')) {
        const owner = parseMainLogReserveOwner(f);
        if (!owner || !reservationOwnerAlive(owner.pid, owner.instance)) {
          try { await fs.promises.unlink(path.join(dir, f)); } catch { }
        }
      }
      continue;
    }
    if (!f.startsWith(prefix) || !f.endsWith(ext)) continue;
    const dateStr = f.slice(prefix.length, f.length - ext.length);
    const t = Date.parse(`${dateStr}T00:00:00`);
    if (!Number.isFinite(t) || t >= cutoff) continue;
    try { await fs.promises.unlink(path.join(dir, f)); } catch { }
  }
}

const LEGACY_AGENT_LOG_FILES = ['maker.log', 'cc-proxy.log', 'cc-debug.log'];
function purgeLegacyAgentLogs(dir: string): void {
  for (const name of LEGACY_AGENT_LOG_FILES) {
    for (const f of [name, `${name}.1`]) {
      try { fs.unlinkSync(path.join(dir, f)); } catch { }
    }
  }
}

function formatRecordSentinelLine(now = new Date()): string {
  return (
    `[${localTimestamp(now)}] [${LEVEL_TAG.info}] ` +
    `[${RECORD_FORMAT_SENTINEL_SCOPE}] ${RECORD_FORMAT_SENTINEL_MSG}\n`
  );
}

function cancelMainPump(): void {
  if (mainPumpTimer !== null) {
    clearImmediate(mainPumpTimer);
    mainPumpTimer = null;
  }
}

function canPumpMainStream(stream: fs.WriteStream | null): stream is fs.WriteStream {
  return stream !== null && !stream.writableEnded && !stream.destroyed;
}

function hasInFlightForStream(stream: fs.WriteStream | null): boolean {
  if (!stream) return false;
  return mainInFlights.some((f) => f.stream === stream);
}

function removeMainInFlightsForStream(stream: fs.WriteStream): InFlightMainWrite[] {
  const removed: InFlightMainWrite[] = [];
  let writeIdx = 0;
  for (let i = 0; i < mainInFlights.length; i++) {
    if (mainInFlights[i].stream !== stream) {
      mainInFlights[writeIdx++] = mainInFlights[i];
    } else {
      removed.push(mainInFlights[i]);
    }
  }
  mainInFlights.length = writeIdx;
  return removed;
}

function removeMainInFlight(flight: InFlightMainWrite): boolean {
  const idx = mainInFlights.indexOf(flight);
  if (idx === -1) return false;
  mainInFlights.splice(idx, 1);
  return true;
}

function retainFatalMainEntriesOnFailure(
  dateKey: string,
  failedFlights: readonly InFlightMainWrite[] = [],
): void {
  const retained: PendingMainWrite[] = [];
  for (const flight of failedFlights) {
    if (flight.dateKey !== dateKey) continue;
    for (const line of flight.fatalLines) {
      if (retained.length >= MAX_BACKOFF_FATAL_QUEUE) break;
      retained.push({ dateKey, line, isFatal: true });
    }
  }
  const retainedEntries: PendingMainWrite[] = [];
  for (const entry of mainPendingQueue) {
    if (retained.length >= MAX_BACKOFF_FATAL_QUEUE) break;
    if (entry.isFatal && entry.dateKey === dateKey) {
      retained.push(entry);
      retainedEntries.push(entry);
    }
  }
  for (const entry of mainPendingQueue) {
    if (!retainedEntries.includes(entry)) releaseMainLogBytes(entry.dateKey, Buffer.byteLength(entry.line));
  }
  mainPendingQueue.length = 0;
  mainPendingQueue.push(...retained);
  refreshForeignMainLogReserve();
  publishActiveMainLogReservation();
}

function retainFailedRetiredFatals(failedFlights: readonly InFlightMainWrite[]): void {
  for (const flight of failedFlights) {
    for (const line of flight.fatalLines) {
      if (mainFailedRetiredFatals.length >= MAX_BACKOFF_FATAL_QUEUE) break;
      mainFailedRetiredFatals.push({ dateKey: flight.dateKey, line, isFatal: true });
    }
  }
  refreshForeignMainLogReserve();
  publishActiveMainLogReservation();
}

function scheduleMainPump(): void {
  const stream = mainSlot.stream;
  const blockedByPendingOpen = stream?.pending === true;
  const blockedByInFlight = hasInFlightForStream(stream) && (!stream || stream.writableCorked === 0);
  if (
    mainSyncMode ||
    mainPumpTimer !== null ||
    blockedByPendingOpen ||
    blockedByInFlight ||
    mainPendingQueue.length === 0
  ) {
    return;
  }
  mainPumpTimer = setImmediate(() => {
    mainPumpTimer = null;
    pumpMainQueue();
  });
}

function flushQueuedLinesForOldStream(oldStream: fs.WriteStream, oldDateKey: string): void {
  let count = 0;
  let payload = '';
  let hasSentinel = false;
  let payloadBytes = 0;
  let fatalBytes = 0;
  const fatalLines: string[] = [];
  while (count < mainPendingQueue.length && mainPendingQueue[count].dateKey === oldDateKey) {
    const entry = mainPendingQueue[count];
    payload += entry.line;
    payloadBytes += Buffer.byteLength(entry.line);
    if (entry.isSentinel) hasSentinel = true;
    if (entry.isFatal) { fatalLines.push(entry.line); fatalBytes += Buffer.byteLength(entry.line); }
    count++;
  }
  if (count === 0) return;
  mainPendingQueue.splice(0, count);
  if (!canPumpMainStream(oldStream)) {
    if (!appendMainLinesSync(oldDateKey, payload, hasSentinel)) {
      releaseMainLogBytes(oldDateKey, payloadBytes - fatalBytes);
      if (fatalLines.length > 0) {
        retainFailedRetiredFatals([{ stream: oldStream, dateKey: oldDateKey, payload, hasSentinel, fatalLines }]);
      }
    }
    refreshForeignMainLogReserve();
    publishActiveMainLogReservation();
    return;
  }
  const flight: InFlightMainWrite = {
    stream: oldStream,
    dateKey: oldDateKey,
    payload,
    hasSentinel,
    fatalLines,
  };
  mainInFlights.push(flight);
  try {
    oldStream.write(payload, (err?: Error | null) => {
      const wasTracked = removeMainInFlight(flight);
      if (err) {
        if (wasTracked && !mainSyncMode) {
          const remaining = removeMainInFlightsForStream(oldStream);
          retainFailedRetiredFatals([flight, ...remaining]);
        }
      }
      recomputeMainLogDayBudget(oldDateKey, oldStream);
    });
  } catch {
    removeMainInFlight(flight);
    if (!appendMainLinesSync(oldDateKey, payload, hasSentinel)) {
      releaseMainLogBytes(oldDateKey, payloadBytes - fatalBytes);
      if (fatalLines.length > 0) {
        retainFailedRetiredFatals([flight]);
      }
    }
    refreshForeignMainLogReserve();
    publishActiveMainLogReservation();
  }
}

function dropStaleMainQueueEntries(keepDateKey: string): void {
  let writeIdx = 0;
  let released = false;
  for (let i = 0; i < mainPendingQueue.length; i++) {
    const entry = mainPendingQueue[i];
    if (entry.dateKey === keepDateKey) {
      mainPendingQueue[writeIdx++] = entry;
    } else if (entry.isFatal && mainFailedRetiredFatals.length < MAX_BACKOFF_FATAL_QUEUE) {
      mainFailedRetiredFatals.push(entry);
    } else {
      releaseMainLogBytes(entry.dateKey, Buffer.byteLength(entry.line));
      released = true;
    }
  }
  mainPendingQueue.length = writeIdx;
  if (released) {
    refreshForeignMainLogReserve();
    publishActiveMainLogReservation();
  }
}

function pumpMainQueue(): void {
  if (mainSyncMode || mainPendingQueue.length === 0) return;
  const stream = mainSlot.stream;
  if (!canPumpMainStream(stream)) {
    const failedFlights = stream ? removeMainInFlightsForStream(stream) : [];
    if (stream && mainSlot.stream === stream) mainSlot.stream = null;
    retainFatalMainEntriesOnFailure(mainSlot.dateKey, failedFlights);
    return;
  }
  if (stream.pending === true) return;
  if (hasInFlightForStream(stream) && stream.writableCorked === 0) return;
  const targetDateKey = mainSlot.dateKey;
  let staleCount = 0;
  while (staleCount < mainPendingQueue.length && mainPendingQueue[staleCount].dateKey !== targetDateKey) {
    releaseMainLogBytes(mainPendingQueue[staleCount].dateKey, Buffer.byteLength(mainPendingQueue[staleCount].line));
    staleCount++;
  }
  if (staleCount > 0) {
    mainPendingQueue.splice(0, staleCount);
    refreshForeignMainLogReserve();
    publishActiveMainLogReservation();
  }
  if (mainPendingQueue.length === 0) return;

  let batchCount = 0;
  let hasSentinel = false;
  let payload = '';
  const fatalLines: string[] = [];
  while (batchCount < mainPendingQueue.length && mainPendingQueue[batchCount].dateKey === targetDateKey) {
    const entry = mainPendingQueue[batchCount];
    payload += entry.line;
    if (entry.isSentinel) hasSentinel = true;
    if (entry.isFatal) fatalLines.push(entry.line);
    batchCount++;
  }
  mainPendingQueue.splice(0, batchCount);
  const flight: InFlightMainWrite = {
    stream,
    dateKey: targetDateKey,
    payload,
    hasSentinel,
    fatalLines,
  };
  mainInFlights.push(flight);
  try {
    stream.write(payload, (err?: Error | null) => {
      const wasTracked = removeMainInFlight(flight);
      if (err) {
        if (wasTracked && !mainSyncMode) {
          const remaining = removeMainInFlightsForStream(stream);
          const failed = [flight, ...remaining];
          if (mainSlot.stream === stream) {
            retainFatalMainEntriesOnFailure(flight.dateKey, failed);
          } else {
            retainFailedRetiredFatals(failed);
          }
        }
        recomputeMainLogDayBudget(flight.dateKey, stream);
        return;
      }
      recomputeMainLogDayBudget(flight.dateKey, stream);
      if (hasSentinel && mainSlot.dateKey === targetDateKey) {
        mainSlot.sentinelWritten = true;
      }
      if (!mainSyncMode && mainSlot.stream === stream) {
        markSlotHealthy(mainSlot);
        if (mainPendingQueue.length > 0 && canPumpMainStream(mainSlot.stream)) {
          pumpMainQueue();
        }
      }
    });
  } catch (err) {
    const failedFlights = removeMainInFlightsForStream(stream);
    reportSlotFailure(mainSlot, 'write', err);
    if (mainSlot.stream === stream) {
      mainSlot.stream = null;
      scheduleSlotRetry(mainSlot);
    }
    retainFatalMainEntriesOnFailure(mainSlot.dateKey, failedFlights);
    try { stream.destroy(); } catch { }
  }
}

function appendMainLinesSync(dateKey: string, payload: string, hasSentinel: boolean): boolean {
  if (!mainSlot.dir || !dateKey || !payload) return true;
  const filePath = dailyLogPath(mainSlot, dateKey);
  let toWrite = payload;
  let wroteSentinel = hasSentinel;

  if (!wroteSentinel && !(mainSlot.dateKey === dateKey && mainSlot.sentinelWritten)) {
    let isFileEmptyOrMissing = false;
    try {
      isFileEmptyOrMissing = fs.statSync(filePath).size === 0;
    } catch (err) {
      isFileEmptyOrMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (isFileEmptyOrMissing) {
      toWrite = `${formatRecordSentinelLine()}${toWrite}`;
      wroteSentinel = true;
    }
  }

  try {
    fs.appendFileSync(filePath, toWrite, 'utf8');
    if (wroteSentinel && mainSlot.dateKey === dateKey) {
      mainSlot.sentinelWritten = true;
    }
    markSlotHealthy(mainSlot);
    return true;
  } catch (err) {
    reportSlotFailure(mainSlot, 'write', err);
    if (!mainSyncMode && mainSlot.stream === null) {
      scheduleSlotRetry(mainSlot);
    }
    return false;
  }
}

export interface FlushMainLogSyncOptions {
  enterSyncMode?: boolean;
}

export function flushMainLogSync(options?: FlushMainLogSyncOptions): void {
  if (options?.enterSyncMode) {
    mainSyncMode = true;
  }
  cancelMainPump();

  if (!mainSlot.dir) {
    mainFailedRetiredFatals.length = 0;
    mainPendingQueue.length = 0;
    mainInFlights.length = 0;
    return;
  }

  const toFlush: PendingMainWrite[] = [];

  if (mainFailedRetiredFatals.length > 0) {
    toFlush.push(...mainFailedRetiredFatals.splice(0));
  }

  if (mainInFlights.length > 0) {
    const flights = mainInFlights.splice(0);
    const streamsToDestroy = new Set<fs.WriteStream>();
    for (const flight of flights) {
      toFlush.push({
        dateKey: flight.dateKey,
        line: flight.payload,
        isSentinel: flight.hasSentinel,
      });
      streamsToDestroy.add(flight.stream);
    }
    for (const staleStream of streamsToDestroy) {
      if (mainSlot.stream === staleStream) {
        mainSlot.stream = null;
      }
      try {
        staleStream.destroy();
      } catch {
      }
    }
  }

  if (mainPendingQueue.length > 0) {
    toFlush.push(...mainPendingQueue.splice(0));
  }

  let idx = 0;
  while (idx < toFlush.length) {
    const dateKey = toFlush[idx].dateKey;
    let payload = '';
    let hasSentinel = false;
    while (idx < toFlush.length && toFlush[idx].dateKey === dateKey) {
      payload += toFlush[idx].line;
      if (toFlush[idx].isSentinel) hasSentinel = true;
      idx++;
    }
    appendMainLinesSync(dateKey, payload, hasSentinel);
  }

  if (mainSyncMode && mainSlot.stream) {
    const retiring = mainSlot.stream;
    mainSlot.stream = null;
    try {
      retiring.end();
    } catch {
    }
  }

  if (mainSlot.dir && mainLogBudgetDateKey) {
    const disk = mainLogDayDiskBytes(mainLogBudgetDateKey, mainSlot.dateKey === mainLogBudgetDateKey ? mainSlot.stream : null);
    mainLogBudgetDiskBytes = disk;
    mainLogBudgetBytes = disk + mainLogDayReservedBytes(mainLogBudgetDateKey);
  }
  mainForeignReserve = {};
  publishMainLogReservation({});
}

function writeRecordFormatSentinel(slot: DailySlot): void {
  if (!slot.stream) return;
  const line = formatRecordSentinelLine();
  if (slot === mainSlot) {
    mainPendingQueue.unshift({ dateKey: slot.dateKey, line, isSentinel: true });
    chargeMainLogBytes(Buffer.byteLength(line));
    scheduleMainPump();
    return;
  }
  try {
    slot.stream.write(line, (err?: Error | null) => {
      if (!err) {
        slot.sentinelWritten = true;
        markSlotHealthy(slot);
      }
    });
  } catch (err) {
    reportSlotFailure(slot, 'write', err);
  }
}

function reportSlotFailure(slot: DailySlot, stage: 'open' | 'write', err: unknown): void {
  const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: string }).code : '';
  const message = err instanceof Error ? err.message : String(err);
  if (slot.lastFailure && DERIVED_STREAM_ERROR_CODES.has(code)) return;
  slot.lastFailure = { stage, code, message, at: Date.now() };
  const signature = `${stage}:${code}:${message}`;
  if (slot.reportedFailure === signature) return;
  slot.reportedFailure = signature;
  const where = `${slot.prefix}${slot.dateKey}${slot.ext}`;
  try {
    origStderr(`[logger] ${where} ${stage} failed: ${code ? `${code} ` : ''}${message}\n`);
  } catch {
  }
}

function scheduleSlotRetry(slot: DailySlot): void {
  slot.nextRetryAt = Date.now() + slot.retryDelayMs;
  slot.retryDelayMs = Math.min(slot.retryDelayMs * 2, STREAM_RETRY_MAX_MS);
}

function markSlotHealthy(slot: DailySlot): void {
  slot.retryDelayMs = STREAM_RETRY_MIN_MS;
  slot.lastFailure = null;
  slot.reportedFailure = '';
}

function slotDay(slot: DailySlot, now: Date): string {
  return (logsSealed && slot.dateKey) || dateKeyLocal(now);
}

function ensureDailySlot(slot: DailySlot, now: Date): void {
  if (!slot.dir) return;
  const key = slotDay(slot, now);
  if (key === slot.dateKey) {
    if (slot.stream) return;
    if (Date.now() < slot.nextRetryAt) return;
  } else {
    if (slot.stream) {
      if (slot === mainSlot) {
        flushQueuedLinesForOldStream(slot.stream, slot.dateKey);
      }
      try { slot.stream.end(); } catch { }
      slot.stream = null;
    }
    if (slot === mainSlot) {
      dropStaleMainQueueEntries(key);
    }
    slot.dateKey = key;
    slot.sentinelWritten = false;
  }
  try {
    const filePath = dailyLogPath(slot, key);
    const stream = fs.createWriteStream(filePath, { flags: 'a' });
    slot.stream = stream;
    if (slot !== mainSlot && slot !== agentSlot) {
      sessionStreams.add(stream);
      stream.once('close', () => sessionStreams.delete(stream));
    }
    if (slot === mainSlot) updateCurrentMainLogPointers(filePath);
    let opened = false;
    stream.on('open', () => {
      opened = true;
      if (slot === mainSlot) {
        updateCurrentMainLogPointers(filePath);
        scheduleMainPump();
      }
    });
    stream.on('error', (err) => {
      if (slot === mainSlot) {
        const failedFlights = removeMainInFlightsForStream(stream);
        if (slot.stream === stream) {
          retainFatalMainEntriesOnFailure(slot.dateKey, failedFlights);
        } else if (!mainSyncMode && failedFlights.length > 0) {
          retainFailedRetiredFatals(failedFlights);
        }
      }
      if (slot.stream === stream) {
        slot.stream = null;
        scheduleSlotRetry(slot);
      }
      reportSlotFailure(slot, opened ? 'write' : 'open', err);
    });
  } catch (err) {
    slot.stream = null;
    scheduleSlotRetry(slot);
    reportSlotFailure(slot, 'open', err);
  }
  if (slot === mainSlot && !slot.sentinelWritten) writeRecordFormatSentinel(slot);
  const cleanup = cleanupOldDailyLogs(slot.dir, slot.prefix, slot.ext).finally(() => { dailyCleanups.delete(cleanup); });
  dailyCleanups.add(cleanup);
}

function sessionAgentSlot(sessionId: string): DailySlot | null {
  if (!logRootDir) return null;
  const existing = sessionSlots.get(sessionId);
  if (existing) {
    sessionSlots.delete(sessionId);
    sessionSlots.set(sessionId, existing);
    return existing;
  }
  if (sessionSlots.size >= MAX_OPEN_SESSION_SLOTS) {
    const oldest = sessionSlots.keys().next().value as string | undefined;
    if (oldest !== undefined) {
      const ev = sessionSlots.get(oldest);
      if (ev?.stream) { try { ev.stream.end(); } catch { } }
      sessionSlots.delete(oldest);
    }
  }
  const dir = path.join(logRootDir, SESSIONS_DIR, sessionId);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { }
  const slot = createDailySlot(dir, '', AGENT_LOG_EXT);
  sessionSlots.set(sessionId, slot);
  return slot;
}

export async function sealLogsForExit(): Promise<void> {
  publishMainLogReservation({});
  logsSealed = true;
  sessionSlots.clear();
  await Promise.all([sessionCleanup, ...dailyCleanups, ...[...sessionStreams].map(stream => new Promise<void>(resolve => {
    stream.once('close', resolve);
    stream.end();
  }))]);
}

async function cleanupOldSessions(rootDir: string): Promise<void> {
  const base = path.join(rootDir, SESSIONS_DIR);
  let dirs: fs.Dirent[];
  try { dirs = await fs.promises.readdir(base, { withFileTypes: true }); } catch { return; }
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const d of dirs) {
    if (logsSealed) return;
    if (!d.isDirectory()) continue;
    const sdir = path.join(base, d.name);
    let newest = 0;
    try {
      const files = await fs.promises.readdir(sdir);
      for (const f of files) {
        try { newest = Math.max(newest, (await fs.promises.stat(path.join(sdir, f))).mtimeMs); } catch { }
      }
    } catch { continue; }
    if (newest > 0 && newest < cutoff) {
      try { await fs.promises.rm(sdir, { recursive: true, force: true }); } catch { }
    }
  }
}

function hasStructuredContext(args: unknown[]): boolean {
  if (args.length < 2) return false;
  return args.some((arg) => typeof arg === 'object' && arg !== null);
}

function foldRepeatedWarnLine(scope: string, msg: string, foldable: boolean): string | null {
  const nodeKind = NODE_PROC_WARNING_PREFIX.test(msg) ? NODE_PROC_WARNING_KIND.exec(msg)?.[1] : undefined;
  if (!nodeKind && !foldable) return msg;
  const key = nodeKind ? `node:${nodeKind}` : `${scope}\u0000${msg}`;
  const now = performance.now();
  const fold = warnFolds.get(key);
  if (fold && now < fold.nextAt) {
    fold.suppressed++;
    return null;
  }
  if (!fold) {
    if (warnFolds.size >= WARN_FOLD_MAX_KEYS) warnFolds.clear();
    warnFolds.set(key, { nextAt: now + WARN_FOLD_WINDOW_MS, suppressed: 0 });
    return msg;
  }
  fold.nextAt = now + WARN_FOLD_WINDOW_MS;
  const suppressed = fold.suppressed;
  fold.suppressed = 0;
  return suppressed > 0 ? `${msg} suppressed=${suppressed}` : msg;
}

function mainLogDayReservedBytes(dateKey: string): number {
  let bytes = 0;
  for (const entry of mainPendingQueue) {
    if (entry.dateKey === dateKey) bytes += Buffer.byteLength(entry.line);
  }
  for (const flight of mainInFlights) {
    if (flight.dateKey === dateKey) bytes += Buffer.byteLength(flight.payload);
  }
  for (const entry of mainFailedRetiredFatals) {
    if (entry.dateKey === dateKey) bytes += Buffer.byteLength(entry.line);
  }
  return bytes;
}

function openStreamSizeBytes(stream: fs.WriteStream | null | undefined): number {
  const fd = (stream as { fd?: unknown } | null | undefined)?.fd;
  if (typeof fd !== 'number') return -1;
  try { return fs.fstatSync(fd).size; } catch { return -1; }
}

function mainLogDayDiskBytes(dateKey: string, stream?: fs.WriteStream | null): number {
  if (!mainSlot.dir || !dateKey) return 0;
  const openBytes = openStreamSizeBytes(stream);
  if (openBytes >= 0) return openBytes;
  try { return fs.statSync(dailyLogPath(mainSlot, dateKey)).size; } catch { return 0; }
}

function mainLogDayUsedBytes(dateKey: string, stream?: fs.WriteStream | null): number {
  return mainLogDayDiskBytes(dateKey, stream) + mainLogDayReservedBytes(dateKey);
}

function mainLogReservedMapByDate(): Record<string, number> {
  const map: Record<string, number> = {};
  const add = (dateKey: string, bytes: number): void => {
    if (!dateKey || bytes <= 0) return;
    map[dateKey] = (map[dateKey] ?? 0) + bytes;
  };
  for (const entry of mainPendingQueue) add(entry.dateKey, Buffer.byteLength(entry.line));
  for (const flight of mainInFlights) add(flight.dateKey, Buffer.byteLength(flight.payload));
  for (const entry of mainFailedRetiredFatals) add(entry.dateKey, Buffer.byteLength(entry.line));
  return map;
}

function roundMainLogReserveBytes(bytes: number): number {
  if (bytes <= 0) return 0;
  const chunk = mainLogDayByteLimit >= 1024 * 1024 ? 4096 : 1;
  return Math.ceil(bytes / chunk) * chunk;
}

function publishMainLogReservation(source?: Record<string, number>): boolean {
  if (logsSealed || !mainSlot.dir || !mainLogReserveFileName) return true;
  const incoming = source ?? mainLogReservedMapByDate();
  const ordered: Record<string, number> = {};
  for (const key of Object.keys(incoming).sort()) {
    const bytes = incoming[key];
    if (!Number.isFinite(bytes) || bytes <= 0) continue;
    const value = key === mainLogBudgetDateKey ? roundMainLogReserveBytes(bytes) : Math.ceil(bytes);
    if (value > 0) ordered[key] = value;
  }
  const payload = Object.keys(ordered).length === 0 ? '' : JSON.stringify(ordered);
  if (payload === mainLogReservePublished) return true;
  const filePath = path.join(mainSlot.dir, mainLogReserveFileName);
  try {
    if (!payload) {
      try { fs.unlinkSync(filePath); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    } else {
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, filePath);
    }
    mainLogReservePublished = payload;
    return true;
  } catch {
    return false;
  }
}

function refreshForeignMainLogReserve(): void {
  if (!mainLogBudgetDateKey) {
    mainForeignReserve = {};
    return;
  }
  const foreign: Record<string, number> = {};
  for (const [key, bytes] of Object.entries(mainLogReservedMapByDate())) {
    if (key !== mainLogBudgetDateKey) foreign[key] = bytes;
  }
  mainForeignReserve = foreign;
}

function publishActiveMainLogReservation(): boolean {
  if (!mainSlot.dir || !mainLogReserveFileName || !mainLogBudgetDateKey) return true;
  const pending = Math.max(0, mainLogBudgetBytes - mainLogBudgetDiskBytes) + mainLogAdmitReserveBytes;
  const map: Record<string, number> = { ...mainForeignReserve };
  if (pending > 0) map[mainLogBudgetDateKey] = pending;
  else delete map[mainLogBudgetDateKey];
  return publishMainLogReservation(map);
}

function parseMainLogReserveOwner(name: string): { pid: number; instance: string } | null {
  if (!name.startsWith(MAIN_LOG_RESERVE_PREFIX) || name.endsWith('.tmp')) return null;
  const parts = name.slice(MAIN_LOG_RESERVE_PREFIX.length).split('-');
  if (parts.length !== 3 || !/^\d+$/.test(parts[0])) return null;
  const pid = Number(parts[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const instance = parts[1];
  if (instance !== MAIN_LOG_RESERVE_INSTANCE_UNKNOWN && !/^[lm]\d+$/.test(instance)) return null;
  return { pid, instance };
}

function processLooksAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type ProcessStartIdentity =
  | { status: 'found'; key: string }
  | { status: 'missing' }
  | { status: 'unavailable' };

type NativeCall = (...args: unknown[]) => number | bigint;
interface NativeLibrary {
  func(signature: string): NativeCall;
}
interface KoffiBinding {
  load(name: string): NativeLibrary;
  errno(value?: number): number;
}
interface WindowsStartApi {
  openProcess: NativeCall;
  closeHandle: NativeCall;
  getLastError: NativeCall;
  setLastError: NativeCall;
  getProcessTimes: NativeCall;
}
interface DarwinLibprocApi {
  procPidinfo: (...args: unknown[]) => number;
  errno(value?: number): number;
}

const WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WINDOWS_ERROR_INVALID_PARAMETER = 87;
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;
const MAX_WINDOWS_PID = 0xffffffff;
const DARWIN_PROC_PIDTBSDINFO = 3;
const DARWIN_PROC_BSDINFO_SIZE = 136;
const DARWIN_PROC_BSDINFO_PID_OFFSET = 12;
const DARWIN_PROC_BSDINFO_START_SEC_OFFSET = 120;
const DARWIN_PROC_BSDINFO_START_USEC_OFFSET = 128;
const DARWIN_ESRCH = 3;

let koffiBinding: KoffiBinding | null | undefined;
let windowsStartApi: WindowsStartApi | null | undefined;
let darwinLibprocApi: DarwinLibprocApi | null | undefined;

function loadKoffi(): KoffiBinding | null {
  if (koffiBinding !== undefined) return koffiBinding;
  koffiBinding = null;
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    koffiBinding = createRequire(filename)('koffi') as KoffiBinding;
  } catch {
    koffiBinding = null;
  }
  return koffiBinding;
}

function loadWindowsStartApi(): WindowsStartApi | null {
  if (windowsStartApi !== undefined) return windowsStartApi;
  windowsStartApi = null;
  if (process.platform !== 'win32') return windowsStartApi;
  const ffi = loadKoffi();
  if (!ffi) return windowsStartApi;
  try {
    const kernel32 = ffi.load('kernel32.dll');
    windowsStartApi = {
      openProcess: kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)'),
      closeHandle: kernel32.func('int CloseHandle(uintptr_t)'),
      getLastError: kernel32.func('uint32_t GetLastError()'),
      setLastError: kernel32.func('void SetLastError(uint32_t)'),
      getProcessTimes: kernel32.func('int GetProcessTimes(uintptr_t, void *, void *, void *, void *)'),
    };
  } catch {
    windowsStartApi = null;
  }
  return windowsStartApi;
}

function loadDarwinLibprocApi(): DarwinLibprocApi | null {
  if (darwinLibprocApi !== undefined) return darwinLibprocApi;
  darwinLibprocApi = null;
  if (process.platform !== 'darwin') return darwinLibprocApi;
  const ffi = loadKoffi();
  if (!ffi) return darwinLibprocApi;
  try {
    const lib = ffi.load('/usr/lib/libproc.dylib');
    darwinLibprocApi = {
      procPidinfo: lib.func('int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)') as (...args: unknown[]) => number,
      errno: (value?: number) => (value === undefined ? ffi.errno() : ffi.errno(value)),
    };
  } catch {
    darwinLibprocApi = null;
  }
  return darwinLibprocApi;
}

function parseLinuxStartTicks(raw: string): string | null {
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const ticks = raw.slice(close + 2).trim().split(/\s+/)[19];
  return ticks && /^\d+$/.test(ticks) ? `l${ticks}` : null;
}

function probeLinuxProcessStart(pid: number): ProcessStartIdentity {
  try {
    const key = parseLinuxStartTicks(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return key ? { status: 'found', key } : { status: 'unavailable' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? { status: 'missing' } : { status: 'unavailable' };
  }
}

function probeWindowsProcessStart(pid: number): ProcessStartIdentity {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) return { status: 'missing' };
  const api = loadWindowsStartApi();
  if (!api) return { status: 'unavailable' };
  try {
    api.setLastError(0);
    const handle = api.openProcess(WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!handle || BigInt(handle) === 0n) {
      return Number(api.getLastError()) === WINDOWS_ERROR_INVALID_PARAMETER
        ? { status: 'missing' }
        : { status: 'unavailable' };
    }
    try {
      const creation = Buffer.alloc(8);
      const exit = Buffer.alloc(8);
      const kernel = Buffer.alloc(8);
      const user = Buffer.alloc(8);
      if (!api.getProcessTimes(handle, creation, exit, kernel, user)) return { status: 'unavailable' };
      if (exit.readBigUInt64LE(0) !== 0n) return { status: 'missing' };
      const ticks = creation.readBigUInt64LE(0);
      if (ticks <= WINDOWS_TO_UNIX_EPOCH_TICKS) return { status: 'unavailable' };
      const ms = Number((ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10_000n);
      return Number.isSafeInteger(ms) && ms > 0 ? { status: 'found', key: `m${ms}` } : { status: 'unavailable' };
    } finally {
      api.closeHandle(handle);
    }
  } catch {
    return { status: 'unavailable' };
  }
}

function probeDarwinProcessStart(pid: number): ProcessStartIdentity {
  const api = loadDarwinLibprocApi();
  if (!api) return { status: 'unavailable' };
  try {
    const buffer = Buffer.alloc(DARWIN_PROC_BSDINFO_SIZE);
    api.errno(0);
    const size = api.procPidinfo(pid, DARWIN_PROC_PIDTBSDINFO, 0, buffer, DARWIN_PROC_BSDINFO_SIZE);
    if (size < DARWIN_PROC_BSDINFO_SIZE || buffer.readUInt32LE(DARWIN_PROC_BSDINFO_PID_OFFSET) !== pid) {
      return api.errno() === DARWIN_ESRCH ? { status: 'missing' } : { status: 'unavailable' };
    }
    const seconds = Number(buffer.readBigUInt64LE(DARWIN_PROC_BSDINFO_START_SEC_OFFSET));
    const micros = Number(buffer.readBigUInt64LE(DARWIN_PROC_BSDINFO_START_USEC_OFFSET));
    if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(micros)) return { status: 'unavailable' };
    return { status: 'found', key: `m${Math.round(seconds * 1000 + micros / 1000)}` };
  } catch {
    return { status: 'unavailable' };
  }
}

function probeProcessStartIdentity(pid: number): ProcessStartIdentity {
  if (!processLooksAlive(pid)) return { status: 'missing' };
  if (process.platform === 'linux') return probeLinuxProcessStart(pid);
  if (process.platform === 'darwin') return probeDarwinProcessStart(pid);
  if (process.platform === 'win32') return probeWindowsProcessStart(pid);
  return { status: 'unavailable' };
}

function processStartIdentitiesMatch(recorded: string, current: string): boolean {
  if (recorded === current) return true;
  if (recorded[0] !== 'm' || current[0] !== 'm') return false;
  const recordedMs = Number(recorded.slice(1));
  const currentMs = Number(current.slice(1));
  return Number.isFinite(recordedMs) && Number.isFinite(currentMs)
    && Math.abs(recordedMs - currentMs) <= PROCESS_START_IDENTITY_TOLERANCE_MS;
}

function reservationOwnerAlive(pid: number, instance: string): boolean {
  if (instance === MAIN_LOG_RESERVE_INSTANCE_UNKNOWN) return processLooksAlive(pid);
  if (pid === process.pid) {
    return mainLogReserveInstance === MAIN_LOG_RESERVE_INSTANCE_UNKNOWN
      || processStartIdentitiesMatch(instance, mainLogReserveInstance);
  }
  const probe = probeProcessStartIdentity(pid);
  if (probe.status === 'missing') return false;
  if (probe.status === 'unavailable') return processLooksAlive(pid);
  return processStartIdentitiesMatch(instance, probe.key);
}

function readPeerMainLogReservedBytes(dateKey: string): number | null {
  if (!mainSlot.dir) return 0;
  let names: string[];
  try { names = fs.readdirSync(mainSlot.dir); } catch { return null; }
  let total = 0;
  for (const name of names) {
    if (!name.startsWith(MAIN_LOG_RESERVE_PREFIX) || name === mainLogReserveFileName || name.endsWith('.tmp')) continue;
    const filePath = path.join(mainSlot.dir, name);
    const owner = parseMainLogReserveOwner(name);
    if (!owner || !reservationOwnerAlive(owner.pid, owner.instance)) {
      if (!logsSealed) try { fs.unlinkSync(filePath); } catch { }
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      total += mainLogDayByteLimit;
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { total += mainLogDayByteLimit; continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      total += mainLogDayByteLimit;
      continue;
    }
    const value = (parsed as Record<string, unknown>)[dateKey];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += Math.ceil(value);
  }
  return total;
}

function syncMainLogDayBudget(dateKey: string): void {
  if (mainLogBudgetDateKey === dateKey) return;
  mainLogBudgetDateKey = dateKey;
  const disk = mainLogDayDiskBytes(dateKey, mainSlot.dateKey === dateKey ? mainSlot.stream : null);
  mainLogBudgetDiskBytes = disk;
  mainLogBudgetBytes = disk + mainLogDayReservedBytes(dateKey);
  refreshForeignMainLogReserve();
  publishMainLogReservation();
}

function recomputeMainLogDayBudget(dateKey: string, stream?: fs.WriteStream | null): void {
  if (dateKey !== mainLogBudgetDateKey) {
    if (mainLogBudgetDateKey) {
      refreshForeignMainLogReserve();
      publishActiveMainLogReservation();
    }
    return;
  }
  const disk = mainLogDayDiskBytes(dateKey, stream);
  mainLogBudgetDiskBytes = disk;
  mainLogBudgetBytes = disk + mainLogDayReservedBytes(dateKey);
  publishActiveMainLogReservation();
}

function chargeMainLogBytes(bytes: number): void {
  mainLogBudgetBytes += bytes;
  publishActiveMainLogReservation();
}

function releaseMainLogBytes(dateKey: string, bytes: number): void {
  if (dateKey !== mainLogBudgetDateKey) return;
  mainLogBudgetBytes = Math.max(0, mainLogBudgetBytes - bytes);
  publishActiveMainLogReservation();
}

function writeMainLogLimitNotice(now: Date, dateKey: string): void {
  if (mainLogBudgetNoticeDates.has(dateKey)) return;
  mainLogBudgetNoticeDates.add(dateKey);
  const notice = `[${localTimestamp(now)}] [${LEVEL_TAG.warn}] [logger] main log day size limit (${mainLogDayByteLimit} bytes) reached; dropping non-fatal records\n`;
  writeMainLine(notice, now, true);
}

function admitMainLogLine(line: string, now: Date, isFatal: boolean): boolean {
  const dateKey = slotDay(mainSlot, now);
  syncMainLogDayBudget(dateKey);
  if (isFatal) return true;
  const bytes = Buffer.byteLength(line);
  if (mainLogBudgetBytes + bytes > mainLogDayByteLimit) {
    writeMainLogLimitNotice(now, dateKey);
    return false;
  }
  mainLogAdmitReserveBytes = bytes;
  if (!publishActiveMainLogReservation()) {
    mainLogAdmitReserveBytes = 0;
    writeMainLogLimitNotice(now, dateKey);
    return false;
  }
  const peerReserved = readPeerMainLogReservedBytes(dateKey);
  const diskNow = mainLogDayDiskBytes(dateKey, mainSlot.dateKey === dateKey ? mainSlot.stream : null);
  const freshUsed = mainLogBudgetBytes + Math.max(0, diskNow - mainLogBudgetDiskBytes);
  if (peerReserved === null || freshUsed + peerReserved + bytes > mainLogDayByteLimit) {
    mainLogBudgetDiskBytes = diskNow;
    mainLogBudgetBytes = freshUsed;
    mainLogAdmitReserveBytes = 0;
    publishActiveMainLogReservation();
    writeMainLogLimitNotice(now, dateKey);
    return false;
  }
  return true;
}

function writeMainLine(line: string, now: Date, isFatal = false): void {
  if (!mainSlot.dir) return;
  mainLogAdmitReserveBytes = 0;
  if (!admitMainLogLine(line, now, isFatal)) return;
  const bytes = Buffer.byteLength(line);
  if (mainSyncMode) {
    const key = slotDay(mainSlot, now);
    if (key !== mainSlot.dateKey) {
      mainSlot.dateKey = key;
      mainSlot.sentinelWritten = false;
      updateCurrentMainLogPointers(dailyLogPath(mainSlot, key));
    }
    mainLogAdmitReserveBytes = 0;
    if (appendMainLinesSync(key, line, false)) {
      recomputeMainLogDayBudget(key, mainSlot.dateKey === key ? mainSlot.stream : null);
    } else {
      publishActiveMainLogReservation();
    }
    return;
  }
  ensureDailySlot(mainSlot, now);
  if (!mainSlot.stream) {
    if (isFatal && mainPendingQueue.length < MAX_BACKOFF_FATAL_QUEUE) {
      mainPendingQueue.push({ dateKey: mainSlot.dateKey || dateKeyLocal(now), line, isFatal: true });
      chargeMainLogBytes(bytes);
    } else {
      mainLogAdmitReserveBytes = 0;
      publishActiveMainLogReservation();
    }
    return;
  }
  mainPendingQueue.push({ dateKey: mainSlot.dateKey, line, isFatal });
  mainLogAdmitReserveBytes = 0;
  chargeMainLogBytes(bytes);
  scheduleMainPump();
}

function writeAgentRecord(rec: Omit<AgentLogRecord, 'seq'>, retryable = false): boolean {
  const msg = rec.msg.length > 128 * 1024
    ? `${rec.msg.slice(0, 128 * 1024)} [log record truncated]` : rec.msg;
  const full = { ...rec, msg, seq: agentSeq, ...(droppedAgentRecords ? { droppedRecords: droppedAgentRecords } : {}) };
  const line = `${JSON.stringify(full)}\n`;
  const rejected = (): false => {
    if (!retryable) droppedAgentRecords = Math.min(Number.MAX_SAFE_INTEGER, droppedAgentRecords + 1);
    return false;
  };
  if (!agentLogWriter.canAccept(line)) return rejected();
  const slot = rec.sessionId && !logsSealed ? sessionAgentSlot(rec.sessionId) : agentSlot;
  if (!slot) return rejected();
  ensureDailySlot(slot, new Date(rec.ts));
  const settled = (err?: Error | null): void => {
    if (!err) markSlotHealthy(slot);
  };
  if (!slot.stream || !agentLogWriter.write(slot.stream, line, settled)) return rejected();
  agentSeq++;
  droppedAgentRecords = 0;
  return true;
}

const CC_DEBUG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[(\w+)\]\s*(?:\[([^\]]+)\])?\s*([\s\S]*)$/;
export function writeCcDebugLine(rawLine: string, sessionId = ''): boolean {
  const m = CC_DEBUG_LINE_RE.exec(rawLine);
  let ts: number;
  let level: LogLevel;
  let scope: string;
  let msg: string;
  if (m) {
    ts = Date.parse(m[1]);
    if (!Number.isFinite(ts)) ts = Date.now();
    level = parseLevel(m[2], 'debug');
    scope = m[3] ? `cc/${m[3]}` : 'cc';
    msg = m[4];
  } else {
    ts = Date.now();
    level = 'debug';
    scope = 'cc';
    msg = rawLine;
  }
  return writeAgentRecord({ ts, tz: -new Date(ts).getTimezoneOffset(), level, source: 'cc-debug', scope, sessionId, msg }, true);
}

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  if (!shouldLog(level)) return;
  const now = new Date();
  const ts = localTimestamp(now);
  let msg: string;
  try {
    msg = args.length === 0 ? '' : util.format(...(args as [unknown, ...unknown[]]));
  } catch {
    msg = args.map((a) => String(a)).join(' ');
  }

  if (level === 'warn' && !isAgentScope(scope) && mainSlot.dir) {
    const folded = foldRepeatedWarnLine(scope, msg, !scope.startsWith('r:') && !hasStructuredContext(args));
    if (folded === null) return;
    msg = folded;
  }

  if (isAgentScope(scope)) {
    writeAgentRecord({
      ts: now.getTime(),
      tz: -now.getTimezoneOffset(),
      level,
      source: sourceForScope(scope),
      scope,
      sessionId: extractSessionId(scope),
      msg,
    });
    if (isDevMode) {
      const line = `[${ts}] [${LEVEL_TAG[level]}] [${scope}] ${msg}\n`;
      if (level === 'error' || level === 'fatal') writeDevTerminal(origStderr, line);
      else writeDevTerminal(origStdout, line);
    }
    return;
  }

  const line = `[${ts}] [${LEVEL_TAG[level]}] [${scope}] ${escapeMainLogContinuationLines(msg)}\n`;
  writeMainLine(line, now, level === 'fatal');
  if (isDevMode) {
    if (level === 'error' || level === 'fatal') writeDevTerminal(origStderr, line);
    else writeDevTerminal(origStdout, line);
  }
}

export interface Logger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    trace: (...args) => emit('trace', scope, args),
    debug: (...args) => emit('debug', scope, args),
    info: (...args) => emit('info', scope, args),
    warn: (...args) => emit('warn', scope, args),
    error: (...args) => emit('error', scope, args),
    fatal: (...args) => emit('fatal', scope, args),
  };
}

export function writeFromRenderer(level: LogLevel, scope: string, msg: string): void {
  emit(level, `r:${scope}`, [msg]);
}

export function maskPath(p: string | null | undefined): string {
  if (!p) return '<null>';
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(sep).filter((s) => s.length > 0);
  if (parts.length <= 2) return p;
  const tail = parts.slice(-2).join(sep);
  return `...${sep}${tail}`;
}

export function maskEmail(e: string | null | undefined): string {
  if (!e) return '<none>';
  const at = e.indexOf('@');
  if (at <= 0) return '***';
  const domain = e.slice(at);
  const local = e.slice(0, at);
  if (local.length < 2) return `***${domain}`;
  return `${local[0]}***${domain}`;
}
