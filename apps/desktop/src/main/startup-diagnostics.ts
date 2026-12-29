import { app, crashReporter } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRunningUnderArm64Translation } from './arm64Translation';
import { createLogger } from './logger';
import { readProcessStartTimes } from './processIdentity';
import { logLinuxInputMethodEnv } from './linuxInputMethodEnv';

const log = createLogger('startup-diagnostics');

const HEARTBEAT_INTERVAL_MS = 30_000;
const PID_REUSE_TOLERANCE_MS = 2_000;
const PID_REUSE_CHECK_DELAY_MS = 15_000;
const PID_REUSE_QUERY_TIMEOUT_MS = 10_000;
const DUMP_SCAN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const DUMP_LIST_CAP = 10;
const MARKER_READ_MAX_ATTEMPTS = 3;
const MARKER_READ_RETRY_DELAY_MS = 15;
const MARKER_SCAN_RETRY_BUDGET = 6;
const BENIGN_FSYNC_ERROR_CODES = new Set([
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EROFS',
  'EPERM',
]);
const TRANSIENT_READ_ERROR_CODES = new Set(['EBUSY', 'EACCES', 'EPERM', 'EAGAIN']);
const WINDOWS_TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [20, 50, 100];

let _sleepScratch: Int32Array | null = null;
function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    _sleepScratch ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(_sleepScratch, 0, 0, ms);
  } catch {
  }
}

function extractErrnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]{1,31}$/.test(code) ? code : 'UNKNOWN';
}

function isBenignFsyncError(err: unknown): boolean {
  return BENIGN_FSYNC_ERROR_CODES.has(extractErrnoCode(err));
}

function syncDirBestEffort(dir: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') return;
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dir, 'r');
    fs.fsyncSync(dirFd);
  } catch {
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {
      }
    }
  }
}

async function syncDirBestEffortAsync(dir: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') return;
  let dirHandle: fs.promises.FileHandle | null = null;
  try {
    dirHandle = await fs.promises.open(dir, 'r');
    await dirHandle.sync();
  } catch {
  } finally {
    if (dirHandle !== null) {
      try {
        await dirHandle.close();
      } catch {
      }
    }
  }
}

function isValidRunMarker(value: unknown): value is RunMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.pid === 'number' &&
    Number.isInteger(m.pid) &&
    m.pid > 0 &&
    (m.state === 'running' || m.state === 'shutdown-begin' || m.state === 'exited')
  );
}

export const WINDOWS_SESSION_END_REASON = 'session-end';

export type RunMarkerState = 'running' | 'shutdown-begin' | 'exited';

export interface RunMarker {
  pid: number;
  version: string;
  startedAt: string;
  heartbeatAt: string;
  heartbeatIntervalMs: number;
  state: RunMarkerState;
  shutdownReason?: string;
  shutdownAt?: string;
  disposedAt?: string;
  exitCode?: number;
  exitedAt?: string;
  suspendedAt?: string;
}

export type CorruptMarkerReason = 'empty' | 'null-bytes' | 'invalid-json' | 'invalid-schema';

export type PreviousRunReportKind =
  | 'clean'
  | 'crash-exit'
  | 'shutdown-incomplete'
  | 'abnormal'
  | 'ended-asleep'
  | 'still-running'
  | 'corrupt'
  | 'unreadable';

export interface PreviousRunReport {
  kind: PreviousRunReportKind;
  file: string;
  marker?: RunMarker;
  pidReusedSince?: string;
  aliveAtLeastSec?: number;
  corruptReason?: CorruptMarkerReason;
  fileSizeBytes?: number;
  errorCode?: string;
}

type MarkerReadOutcome =
  | { status: 'ok'; marker: RunMarker }
  | { status: 'missing' }
  | { status: 'unreadable'; errorCode: string }
  | { status: 'corrupt'; reason: CorruptMarkerReason; sizeBytes: number };

function aliveLowerBoundSec(marker: RunMarker): number | null {
  const started = Date.parse(marker.startedAt);
  const lastBeat = Date.parse(marker.heartbeatAt);
  if (!Number.isFinite(started) || !Number.isFinite(lastBeat)) return null;
  return Math.max(0, Math.floor((lastBeat - started) / 1000));
}

function readProcessStartedAtMs(): number | null {
  const getCreationTime = (process as { getCreationTime?: () => number | null }).getCreationTime;
  const created = typeof getCreationTime === 'function' ? getCreationTime.call(process) : null;
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) return created;
  const uptimeSec = process.uptime();
  return Number.isFinite(uptimeSec) && uptimeSec > 0 ? Date.now() - uptimeSec * 1000 : null;
}

function endedWhileAsleep(marker: RunMarker, bootTimeMs: number | null): boolean {
  if (marker.state !== 'running' || !marker.suspendedAt || bootTimeMs === null) return false;
  const suspendedAtMs = Date.parse(marker.suspendedAt);
  const heartbeatAtMs = Date.parse(marker.heartbeatAt);
  if (!Number.isFinite(suspendedAtMs) || !Number.isFinite(heartbeatAtMs)) return false;
  const interval = marker.heartbeatIntervalMs > 0 ? marker.heartbeatIntervalMs : HEARTBEAT_INTERVAL_MS;
  return heartbeatAtMs <= suspendedAtMs + interval && bootTimeMs > suspendedAtMs;
}

function classifyEndedRun(marker: RunMarker, bootTimeMs: number | null): PreviousRunReportKind {
  if (marker.state === 'exited') {
    const failed = marker.shutdownReason === 'uncaughtException' ||
      (marker.exitCode != null && marker.exitCode !== 0);
    return failed ? 'crash-exit' : 'clean';
  }
  if (marker.state === 'shutdown-begin') return 'shutdown-incomplete';
  return endedWhileAsleep(marker, bootTimeMs) ? 'ended-asleep' : 'abnormal';
}

function defaultBootTimeMs(): number | null {
  const uptimeSec = os.uptime();
  return Number.isFinite(uptimeSec) && uptimeSec > 0 ? Date.now() - uptimeSec * 1000 : null;
}

export interface RunMarkerStoreDeps {
  dir: string;
  pid: number;
  version: string;
  now?: () => Date;
  isPidAlive?: (pid: number) => boolean;
  bootTimeMs?: () => number | null;
  processStartedAtMs?: () => number | null;
  sleepSync?: (ms: number) => void;
  platform?: NodeJS.Platform;
  warn?: (msg: string, err?: unknown) => void;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class RunMarkerStore {
  private readonly dir: string;
  private readonly pid: number;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly bootTimeMs: () => number | null;
  private readonly processStartedAtMs: () => number | null;
  private readonly sleepSync: (ms: number) => void;
  private readonly platform: NodeJS.Platform;
  private readonly warn: (msg: string, err?: unknown) => void;
  private current: RunMarker | null = null;
  private writeFailureLogged = false;
  private persistSeq = 0;
  private asyncPersistInFlight = false;
  private asyncPersistRequested = false;

  constructor(deps: RunMarkerStoreDeps) {
    this.dir = deps.dir;
    this.pid = deps.pid;
    this.version = deps.version;
    this.now = deps.now ?? (() => new Date());
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
    this.bootTimeMs = deps.bootTimeMs ?? defaultBootTimeMs;
    this.processStartedAtMs = deps.processStartedAtMs ?? readProcessStartedAtMs;
    this.sleepSync = deps.sleepSync ?? defaultSleepSync;
    this.platform = deps.platform ?? process.platform;
    this.warn = deps.warn ?? ((msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err)));
  }

  private get markerPath(): string {
    return path.join(this.dir, `run-${this.pid}.json`);
  }

  private renameMarkerIntoPlace(tmp: string): void {
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, this.markerPath);
        return;
      } catch (err) {
        if (
          this.platform !== 'win32' ||
          attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length ||
          !WINDOWS_TRANSIENT_RENAME_ERROR_CODES.has(extractErrnoCode(err))
        ) {
          throw err;
        }
        this.sleepSync(WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!);
      }
    }
  }

  private persist(): void {
    if (!this.current) return;
    this.persistSeq += 1;
    const tmp = `${this.markerPath}.${this.pid}.tmp`;
    let fd: number | null = null;
    let tmpCreated = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const data = JSON.stringify(this.current);
      fd = fs.openSync(tmp, 'w');
      tmpCreated = true;
      fs.writeFileSync(fd, data, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch (syncErr) {
        if (!isBenignFsyncError(syncErr)) throw syncErr;
      }
      const handle = fd;
      fd = null;
      fs.closeSync(handle);
      this.renameMarkerIntoPlace(tmp);
      tmpCreated = false;
      this.writeFailureLogged = false;
      syncDirBestEffort(this.dir, this.platform);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
        }
        fd = null;
      }
      if (tmpCreated) {
        try {
          fs.unlinkSync(tmp);
        } catch {
        }
      }
      if (!this.writeFailureLogged) {
        this.writeFailureLogged = true;
        this.warn(`failed to persist run marker (code=${extractErrnoCode(err)}; will not repeat)`);
      }
    }
  }

  private async persistAsync(): Promise<void> {
    if (!this.current || this.current.state !== 'running') return;
    if (this.asyncPersistInFlight) {
      this.asyncPersistRequested = true;
      return;
    }
    const seq = this.persistSeq;
    const payload = JSON.stringify(this.current);
    const tmp = `${this.markerPath}.${this.pid}.async.tmp`;
    this.asyncPersistInFlight = true;
    let fh: fs.promises.FileHandle | null = null;
    let tmpCreated = false;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      fh = await fs.promises.open(tmp, 'w');
      tmpCreated = true;
      await fh.writeFile(payload, 'utf8');
      try {
        await fh.sync();
      } catch (syncErr) {
        if (!isBenignFsyncError(syncErr)) throw syncErr;
      }
      const handle = fh;
      fh = null;
      await handle.close();
      if (this.persistSeq !== seq || this.current?.state !== 'running') {
        await fs.promises.unlink(tmp).catch(() => {});
        tmpCreated = false;
        return;
      }
      this.renameMarkerIntoPlace(tmp);
      tmpCreated = false;
      this.writeFailureLogged = false;
      await syncDirBestEffortAsync(this.dir, this.platform);
    } catch (err) {
      if (fh !== null) {
        try {
          await fh.close();
        } catch {
        }
        fh = null;
      }
      if (tmpCreated) {
        await fs.promises.unlink(tmp).catch(() => {});
      }
      if (!this.writeFailureLogged) {
        this.writeFailureLogged = true;
        this.warn(`failed to persist run marker (code=${extractErrnoCode(err)}; will not repeat)`);
      }
    } finally {
      this.asyncPersistInFlight = false;
      if (this.asyncPersistRequested && this.current?.state === 'running') {
        this.asyncPersistRequested = false;
        await this.persistAsync();
      } else {
        this.asyncPersistRequested = false;
      }
    }
  }

  private startedAtIso(fallbackIso: string): string {
    const startedAtMs = this.processStartedAtMs();
    return startedAtMs !== null && Number.isFinite(startedAtMs) && startedAtMs > 0
      ? new Date(startedAtMs).toISOString()
      : fallbackIso;
  }

  begin(): void {
    const nowIso = this.now().toISOString();
    this.current = {
      pid: this.pid,
      version: this.version,
      startedAt: this.startedAtIso(nowIso),
      heartbeatAt: nowIso,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      state: 'running',
    };
    this.persist();
  }

  heartbeat(): void {
    if (!this.current) return;
    this.current.heartbeatAt = this.now().toISOString();
    this.persist();
  }

  heartbeatAsync(): Promise<void> {
    if (!this.current || this.current.state !== 'running') return Promise.resolve();
    this.current.heartbeatAt = this.now().toISOString();
    return this.persistAsync();
  }

  markSuspended(): void {
    if (!this.current) return;
    this.current.suspendedAt = this.now().toISOString();
    this.persist();
  }

  markResumed(): void {
    if (!this.current?.suspendedAt) return;
    delete this.current.suspendedAt;
    this.persist();
  }

  markShutdownBegin(reason: string): void {
    if (!this.current) return;
    if (this.current.state === 'running') {
      this.current.state = 'shutdown-begin';
      this.current.shutdownReason = reason;
      this.current.shutdownAt = this.now().toISOString();
      this.persist();
    }
  }

  markUncaughtExceptionDuringQuit(): void {
    if (this.current?.shutdownReason !== 'before-quit') return;
    this.current.shutdownReason = 'uncaughtException';
    this.persist();
  }

  markDisposed(): void {
    if (!this.current) return;
    this.current.disposedAt = this.now().toISOString();
    this.persist();
  }

  markExited(exitCode: number): void {
    if (!this.current) return;
    this.current.state = 'exited';
    this.current.exitCode = exitCode;
    this.current.exitedAt = this.now().toISOString();
    this.persist();
  }

  analyzePreviousRuns(): PreviousRunReport[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const reports: PreviousRunReport[] = [];
    let remainingRetryBudget = MARKER_SCAN_RETRY_BUDGET;
    for (const name of entries) {
      const tmpMatch = /^run-(\d+)\.json\.(\d+)(?:\.async)?\.tmp$/.exec(name);
      if (tmpMatch) {
        const writerPid = Number(tmpMatch[2]);
        if (writerPid !== this.pid && !this.isPidAlive(writerPid)) {
          this.remove(path.join(this.dir, name));
        }
        continue;
      }
      const markerMatch = /^run-(\d+)\.json$/.exec(name);
      if (!markerMatch) continue;
      const filePid = Number(markerMatch[1]);
      if (filePid === this.pid) continue;
      const file = path.join(this.dir, name);
      const outcome = this.readMarkerFile(file, () => {
        if (remainingRetryBudget <= 0) return false;
        remainingRetryBudget -= 1;
        return true;
      });
      if (outcome.status === 'missing') continue;
      if (outcome.status === 'unreadable') {
        reports.push({ kind: 'unreadable', file, errorCode: outcome.errorCode });
        continue;
      }
      if (outcome.status === 'corrupt') {
        reports.push({
          kind: 'corrupt',
          file,
          corruptReason: outcome.reason,
          fileSizeBytes: outcome.sizeBytes,
        });
        this.remove(file);
        continue;
      }
      const { marker } = outcome;
      if (marker.pid === this.pid) continue;
      if (this.isPidAlive(marker.pid)) {
        reports.push({
          kind: 'still-running',
          file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
        });
        continue;
      }
      reports.push({
        kind: classifyEndedRun(marker, this.bootTimeMs()),
        file,
        marker,
        aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
      });
      this.remove(file);
    }
    return reports;
  }

  async resolveReusedPids(
    stillRunning: readonly PreviousRunReport[],
    readStartTimes: (pids: readonly number[]) => Promise<ReadonlyMap<number, number>>,
  ): Promise<PreviousRunReport[]> {
    const pids = stillRunning.flatMap((r) => (r.marker ? [r.marker.pid] : []));
    if (pids.length === 0) return [...stillRunning];
    const startTimes = await readStartTimes(pids);
    return stillRunning.flatMap((report) => {
      if (!report.marker) return [report];
      const marker = this.readMarker(report.file);
      if (!marker || marker.pid !== report.marker.pid) return [];
      if (marker.state === 'exited') {
        this.remove(report.file);
        return [{
          kind: classifyEndedRun(marker, this.bootTimeMs()),
          file: report.file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
        }];
      }
      const ownerStartedAtMs = startTimes.get(marker.pid);
      const markerStartedAtMs = Date.parse(marker.startedAt);
      if (
        ownerStartedAtMs === undefined ||
        !Number.isFinite(markerStartedAtMs) ||
        ownerStartedAtMs <= markerStartedAtMs + PID_REUSE_TOLERANCE_MS
      ) {
        return [{ ...report, marker, aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined }];
      }
      this.remove(report.file);
      return [
        {
          kind: classifyEndedRun(marker, this.bootTimeMs()),
          file: report.file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
          pidReusedSince: new Date(ownerStartedAtMs).toISOString(),
        },
      ];
    });
  }

  private readMarkerFile(
    file: string,
    consumeRetryBudget: () => boolean = () => true,
  ): MarkerReadOutcome {
    let raw: Buffer;
    for (let attempt = 1; ; attempt += 1) {
      try {
        raw = fs.readFileSync(file);
        break;
      } catch (err) {
        const code = extractErrnoCode(err);
        if (code === 'ENOENT') return { status: 'missing' };
        if (
          attempt < MARKER_READ_MAX_ATTEMPTS &&
          TRANSIENT_READ_ERROR_CODES.has(code) &&
          consumeRetryBudget()
        ) {
          this.sleepSync(MARKER_READ_RETRY_DELAY_MS);
          continue;
        }
        return { status: 'unreadable', errorCode: code };
      }
    }
    if (raw.length === 0) {
      return { status: 'corrupt', reason: 'empty', sizeBytes: 0 };
    }
    if (raw.every((byte) => byte === 0)) {
      return { status: 'corrupt', reason: 'null-bytes', sizeBytes: raw.length };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return { status: 'corrupt', reason: 'invalid-json', sizeBytes: raw.length };
    }
    if (!isValidRunMarker(parsed)) {
      return { status: 'corrupt', reason: 'invalid-schema', sizeBytes: raw.length };
    }
    return { status: 'ok', marker: parsed };
  }

  private readMarker(file: string): RunMarker | null {
    const outcome = this.readMarkerFile(file);
    return outcome.status === 'ok' ? outcome.marker : null;
  }

  private remove(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      const code = extractErrnoCode(err);
      if (code === 'ENOENT') return;
      this.warn(`failed to remove processed run marker ${path.basename(file)} (code=${code})`);
    }
  }
}

interface CrashDumpEntry {
  path: string;
  mtimeMs: number;
  sizeBytes: number;
}

interface CrashDumpScanResult {
  dumps: CrashDumpEntry[];
  errorCode: string | null;
}

export function scanCrashDumps(rootDir: string, sinceMs: number): CrashDumpScanResult {
  const dumps: CrashDumpEntry[] = [];
  let errorCode: string | null = null;
  const recordError = (err: unknown): void => {
    errorCode ??= extractErrnoCode(err);
  };
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      recordError(err);
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.dmp')) {
        try {
          const st = fs.statSync(p);
          if (st.mtimeMs >= sinceMs) {
            dumps.push({ path: p, mtimeMs: st.mtimeMs, sizeBytes: st.size });
          }
        } catch (err) {
          recordError(err);
        }
      }
    }
  };
  walk(rootDir, 0);
  dumps.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { dumps, errorCode };
}

let _store: RunMarkerStore | null = null;
let _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let _previousRunReports: PreviousRunReport[] = [];

export function formatAbnormalExitDiagnosis(
  marker: RunMarker,
  platform: NodeJS.Platform = process.platform,
): string {
  const aliveSec = aliveLowerBoundSec(marker);
  const beatIntervalSec = marker.heartbeatIntervalMs > 0 ? Math.round(marker.heartbeatIntervalMs / 1000) : null;
  const evidenceHint =
    platform === 'win32'
      ? 'A matching Windows WER (AppHang) report confirms the app stopped responding'
      : 'Check the crash dumps listed below and OS crash/system logs';
  const timestampHint =
    'align timestamps against lastHeartbeatAt and freeze/disappearance time rather than the restart time. ';
  const memoryHint = platform === 'win32'
    ? 'Check Event 2004 in Event Viewer -> Windows Logs -> System for Microsoft-Windows-Resource-Exhaustion-Detector ' +
      'and the crash dumps listed below (system commit/virtual memory exhaustion and top memory consumers). '
    : '';
  const heartbeatHint =
    'A heartbeat gap alone cannot distinguish a main-process hang, native crash, or external kill. ' +
    'Check this PID\'s logs after lastHeartbeatAt for ' +
    '"failed to persist run marker" and compare nearby [memory-usage] eventLoopDelayP99Ms and eventLoopDelayMaxMs samples. ';
  return (
    `[exit-diagnosis] previous run exited abnormally with NO exit record: pid=${marker.pid} ` +
    `v=${marker.version} startedAt=${marker.startedAt} lastHeartbeatAt=${marker.heartbeatAt} ` +
    `(${aliveSec !== null ? `alive at least ${aliveSec}s` : 'alive duration unknown'}` +
    `${beatIntervalSec !== null ? `, heartbeat interval ${beatIntervalSec}s` : ''}) — ` +
    `cause unknown. ` +
    (platform === 'win32'
      ? `${evidenceHint}; ${timestampHint}${memoryHint}${heartbeatHint}`
      : `${heartbeatHint}${evidenceHint}; ${timestampHint}`) +
    `If no matching evidence is found, the exit cause remains unknown.` +
    (platform === 'linux'
      ? ' On reproduction, record the Electron main process waitpid status from its parent to distinguish an exit code ' +
        'from SIGKILL or a crash signal. During a freeze, attach GDB to the live main PID in a test environment ' +
        'and run "thread apply all bt", then detach. Attaching pauses the process. Redact stacks before sharing.'
      : '')
  );
}

function logPreviousRunReports(reports: PreviousRunReport[]): boolean {
  let hadAbnormal = false;
  for (const r of reports) {
    const m = r.marker;
    if (r.pidReusedSince) {
      log.info(
        `[exit-diagnosis] pid=${m!.pid} now belongs to another process started at ${r.pidReusedSince}, ` +
          `not the v=${m!.version} instance started at ${m!.startedAt} — that instance is gone:`,
      );
    }
    switch (r.kind) {
      case 'clean':
        log.info(
          `[exit-diagnosis] previous run exited cleanly: pid=${m!.pid} v=${m!.version} ` +
            `exitCode=${m!.exitCode ?? '?'} reason=${m!.shutdownReason ?? 'n/a'} ` +
            `disposersCompleted=${m!.disposedAt ? 'yes' : 'no'} exitedAt=${m!.exitedAt ?? '?'}`,
        );
        break;
      case 'crash-exit':
        hadAbnormal = true;
        log.error(
          `[exit-diagnosis] previous run exited abnormally: pid=${m!.pid} v=${m!.version} ` +
            `exitCode=${m!.exitCode ?? '?'} reason=${m!.shutdownReason ?? '?'} ` +
            `disposersCompleted=${m!.disposedAt ? 'yes' : 'no'} exitedAt=${m!.exitedAt ?? '?'} — ` +
            `process went through lifecycle shutdown but exited abnormally (renderer crash / uncaughtException / fatal signal)`,
        );
        break;
      case 'shutdown-incomplete': {
        if (m!.shutdownReason === WINDOWS_SESSION_END_REASON) {
          log.info(
            `[exit-diagnosis] previous run ended with the Windows session (shutdown / restart / sign-out): ` +
              `pid=${m!.pid} v=${m!.version} shutdownAt=${m!.shutdownAt ?? '?'} lastHeartbeatAt=${m!.heartbeatAt}`,
          );
          break;
        }
        hadAbnormal = true;
        const disposersCompleted = m!.disposedAt ? 'yes' : 'no';
        const detail = m!.disposedAt
          ? 'disposers completed but process died before exit (post-cleanup crash)'
          : 'process died mid-shutdown (disposer hang or crash during cleanup)';
        log.warn(
          `[exit-diagnosis] previous run began shutdown but never completed: pid=${m!.pid} ` +
            `v=${m!.version} reason=${m!.shutdownReason ?? '?'} shutdownAt=${m!.shutdownAt ?? '?'} ` +
            `disposersCompleted=${disposersCompleted} lastHeartbeatAt=${m!.heartbeatAt} — ${detail}`,
        );
        break;
      }
      case 'ended-asleep':
        log.info(
          `[exit-diagnosis] previous run was asleep when the system restarted or shut down ` +
            `(e.g. an OS update restart from standby): pid=${m!.pid} v=${m!.version} ` +
            `suspendedAt=${m!.suspendedAt} lastHeartbeatAt=${m!.heartbeatAt}`,
        );
        break;
      case 'abnormal': {
        hadAbnormal = true;
        log.error(formatAbnormalExitDiagnosis(m!));
        break;
      }
      case 'still-running':
        log.info(
          `[exit-diagnosis] another instance appears to be running: pid=${m!.pid} v=${m!.version} ` +
            `startedAt=${m!.startedAt} (marker kept)`,
        );
        break;
      case 'corrupt':
        hadAbnormal = true;
        log.warn(
          `[exit-diagnosis] found corrupt run marker ${path.basename(r.file)} ` +
            `(reason=${r.corruptReason ?? 'unknown'}, size=${r.fileSizeBytes ?? '?'}) — ` +
            `previous process likely died while writing it`,
        );
        break;
      case 'unreadable':
        log.warn(
          `[exit-diagnosis] unable to read run marker ${path.basename(r.file)} ` +
            `(code=${r.errorCode ?? 'UNKNOWN'}) — skipped without deleting`,
        );
        break;
    }
  }
  return hadAbnormal;
}

function logCrashDumpScan(hadAbnormal: boolean): void {
  if (!hadAbnormal) return;
  let dumpDir: string;
  try {
    dumpDir = app.getPath('crashDumps');
  } catch (err) {
    log.warn('cannot resolve crashDumps path', err);
    return;
  }
  const { dumps, errorCode } = scanCrashDumps(dumpDir, Date.now() - DUMP_SCAN_WINDOW_MS);
  if (errorCode !== null) {
    log.warn(`[exit-diagnosis] crash dump scan incomplete (code=${errorCode})`);
  }
  if (dumps.length > 0) {
    const listed = dumps
      .slice(0, DUMP_LIST_CAP)
      .map((d) => `${d.path} (${new Date(d.mtimeMs).toISOString()}, ${Math.round(d.sizeBytes / 1024)}KB)`)
      .join('; ');
    const line =
      `[exit-diagnosis] ${dumps.length} crash dump(s) in the last 14 days under ${dumpDir}: ${listed}` +
      (dumps.length > DUMP_LIST_CAP ? ` … +${dumps.length - DUMP_LIST_CAP} more` : '');
    log.warn(line);
  } else if (errorCode === null) {
    log.warn(`[exit-diagnosis] no crash dumps found under ${dumpDir} in the last 14 days`);
  }
}

function scheduleReusedPidCheck(store: RunMarkerStore, stillRunning: PreviousRunReport[]): void {
  const timer = setTimeout(() => {
    store
      .resolveReusedPids(stillRunning, (pids) =>
        readProcessStartTimes(pids, { timeoutMs: PID_REUSE_QUERY_TIMEOUT_MS }),
      )
      .then((resolved) => logPreviousRunReports(resolved))
      .catch((err) => log.warn('run marker pid reuse check failed (non-fatal)', err));
  }, PID_REUSE_CHECK_DELAY_MS);
  timer.unref?.();
}

export function initStartupDiagnostics(): void {
  if (_store) return;
  logLinuxInputMethodEnv();
  try {
    crashReporter.start({ uploadToServer: false });
    log.info(`crashReporter started (local-only), dumps dir: ${app.getPath('crashDumps')}`);
  } catch (err) {
    log.warn('crashReporter.start failed (non-fatal)', err);
  }
  try {
    if (isRunningUnderArm64Translation()) {
      log.warn(
        `[arch] ${process.platform}-${process.arch} build is running under ARM64 translation ` +
          '(Rosetta on macOS) — startup and CPU use will be much worse than the native arm64 build',
      );
    }
  } catch (err) {
    log.warn('arm64 translation check failed (non-fatal)', err);
  }
  try {
    const store = new RunMarkerStore({
      dir: path.join(app.getPath('userData'), 'diagnostics', 'run-markers'),
      pid: process.pid,
      version: app.getVersion(),
    });
    const reports = store.analyzePreviousRuns();
    _previousRunReports = reports;
    const stillRunning = reports.filter((r) => r.kind === 'still-running');
    const hadAbnormal = logPreviousRunReports(reports.filter((r) => r.kind !== 'still-running'));
    logCrashDumpScan(hadAbnormal);
    if (stillRunning.length > 0) scheduleReusedPidCheck(store, stillRunning);
    store.begin();
    _store = store;
    _heartbeatTimer = setInterval(() => {
      void _store?.heartbeatAsync();
    }, HEARTBEAT_INTERVAL_MS);
    _heartbeatTimer.unref?.();
    process.on('exit', (code) => {
      _store?.markExited(code);
    });
  } catch (err) {
    log.warn('startup diagnostics init failed (non-fatal)', err);
  }
}

export function getPreviousRunReports(): readonly PreviousRunReport[] {
  return _previousRunReports;
}

export function noteShutdownBegin(reason: string): void {
  _store?.markShutdownBegin(reason);
}

export function noteUncaughtExceptionDuringQuit(): void {
  _store?.markUncaughtExceptionDuringQuit();
}

export function noteSystemSuspend(): void {
  _store?.markSuspended();
}

export function noteSystemResume(): void {
  _store?.markResumed();
}

export function noteQuitDisposersCompleted(): void {
  _store?.markDisposed();
}

export function noteExpectedExit(reason: string): void {
  _store?.markShutdownBegin(reason);
}
