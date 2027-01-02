import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readFile, readdir, rename, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { spawnPosixScopedProcess } from '../scheduler-host/posix-scoped-process.js';
import { spawnWindowsBackgroundProcess } from '../scheduler-host/windows-background-process.js';
import { ownChildProcess, type ObservedProcess, type ProcessExit } from '../utils/process-observation.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { awaitingInlineResult, backgroundDeliveryId, watchInlineResult } from './backgroundCommandReceipts.js';
import { createBackgroundReportQueue, type ReportDelivery } from './backgroundReportQueue.js';
import {
  isShellDesktopInputCommand,
  SHELL_DESKTOP_INPUT_DENIAL_CODE,
  SHELL_DESKTOP_INPUT_DENIAL_REASON,
} from '@cindy/maker-core';
import type { SchedulerQueuedPromptRequest } from '../maker-ipc/register.js';

export const BACKGROUND_COMMAND_MAX_MS = 24 * 60 * 60 * 1000;
export const BACKGROUND_COMMAND_MAX_CONCURRENT = 8;
export const BACKGROUND_COMMAND_META_STALE_MS = 5_000;
export const BACKGROUND_COMMAND_RECONCILE_RECHECK_MS = 6_000;

const BACKGROUND_COMMAND_FLUSH_BUDGET_MS = 1_500;
const TERMINATION_WAIT_MS = 5_000;
export const BACKGROUND_COMMAND_LOG_CAP_BYTES = 5 * 1024 * 1024;
const TAIL_CAP_BYTES = 64 * 1024;
const LOG_READ_HINT = '，可用 terminal_read 读取。';
const REPORT_RETRY_DELAY_MS = 60_000;
const REPORT_RETRY_MAX_DELAY_MS = 300_000;
const LOG_RETENTION_DAYS = 14;
export const BACKGROUND_COMMAND_START_GRACE_MS = 3_000;

export interface BackgroundCommandStartInput {
  sessionId: string;
  sessionInstanceId?: string;
  program: { command: string; args: string[] };
  environment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStarted?(job: BackgroundJob): void;
  cwd: string;
  timeoutMs?: number;
}

export interface BackgroundJob {
  id: string;
  pid?: number;
  startedAt: number;
  logPath: string;
  exit: Omit<CompletedCommand, 'tail'> | null;
  released: Promise<true>;
  stop?: () => void;
}

function resolveProgram(command: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32' || path.isAbsolute(command)) return command;
  const file = path.extname(command) ? command : command + '.exe';
  if (/[\\/]/.test(command)) return path.resolve(cwd, file);
  for (const directory of (env.Path ?? env.PATH ?? '').split(path.delimiter)) {
    const dir = directory.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, file);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  throw new Error('PROGRAM_NOT_FOUND');
}

type CommandExit = ProcessExit & {
  timedOut: boolean;
  spawnError?: string;
};
type ObservedExit = CommandExit & { outputCapped: boolean };
type LogSnapshot = { tail: string; logState: 'snapshot' | 'final' | 'capped' | 'unavailable' };
type CompletedCommand = ObservedExit & LogSnapshot & { treeUnconfirmed: boolean; hostKilled: boolean };
type CommandReport = { text: string; persistedContent: string };

function recoveredReport(text: string, persistedContent: string, logPath: string): CommandReport {
  const legacyTail = text.indexOf('\n日志尾部：\n---\n');
  if (legacyTail >= 0) {
    return {
      text: text.slice(0, legacyTail) + '\n日志文件：' + logPath,
      persistedContent: persistedContent.split(' · 末尾「', 1)[0],
    };
  }
  return {
    text: text.endsWith(LOG_READ_HINT) ? text.slice(0, -LOG_READ_HINT.length) + '：' + logPath : text,
    persistedContent,
  };
}
type CommandIdentity = { sessionId: string; runId: string; command: string };

export type BackgroundCommandStartResult =
  | {
      ok: true;
      runId: string;
      logPath: string;
      pid: number | undefined;
      completed?: CompletedCommand;
      deliveryId?: string;
      deferInline?: () => void;
    }
  | {
      ok: false;
      errorCode: 'INVALID_ARGS' | 'TOO_MANY_RUNS' | 'SPAWN_FAILED' | 'LOG_FAILED' | 'DISPOSED' | 'DESKTOP_INPUT_BLOCKED';
      message: string;
    };

export type BackgroundCommandReportRequest = SchedulerQueuedPromptRequest & {
  onSnapshotPersisted?: () => void;
};

export interface BackgroundCommandServiceDeps {
  reportDelivery?: ReportDelivery;
  enqueueReport: (
    req: BackgroundCommandReportRequest,
  ) => Promise<{ clientId: string } | { duplicate: true } | { retry: true }>;
  resolveLogDir: () => string;
  hasDelivered?: (sessionId: string, deliveryId: string) => Promise<boolean>;
  reportRetryDelayMs?: number;
  reportRetryMaxDelayMs?: number;
  reconcileRecheckDelayMs?: number;
  startGraceMs?: number;
  windowsProcessJobAddon?: string;
  posixScopeLauncher?: string;
  logger: {
    info?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

export function createBackgroundCommandService(deps: BackgroundCommandServiceDeps) {
  const reports = deps.reportDelivery && createBackgroundReportQueue(deps.reportDelivery, deps.enqueueReport);
  const running = new Map<string, {
    runId: string;
    sessionId: string;
    command: string;
    startedAt: number;
    logPath: string;
    metaPath: string | null;
    terminationDelivered: boolean;
    terminalRecorded: boolean;
    readonly rootExit: ProcessExit | undefined;
    readonly logState: LogSnapshot['logState'];
    terminationHandoff?: Promise<void>;
    killTree: () => Promise<boolean>;
    active: boolean;
  }>();
  const activeCommandCount = (): number => {
    let n = 0;
    for (const entry of running.values()) if (entry.active) n += 1;
    return n;
  };
  const pendingReports = new Map<string, BackgroundCommandPendingReport>();
  const activeDeliveryTouches = new Set<() => void>();
  const releasedWaiters: Array<() => void> = [];
  const notifyReleased = () => {
    if (running.size || !releasedWaiters.length) return;
    for (const resolve of releasedWaiters.splice(0)) resolve();
  };
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let orphanPoll: NodeJS.Timeout | null = null;

  function scanLogs(visit: (full: string, info: import('node:fs').Stats) => void | Promise<void>, excluded?: Set<string>): void {
    const logDir = deps.resolveLogDir();
    void readdir(logDir)
      .then((entries) => {
        for (const entry of entries) {
          if (!entry.startsWith('bg-') || !entry.endsWith('.log')) continue;
          const full = path.join(logDir, entry);
          if (excluded?.has(full)) continue;
          void stat(full).then(info => visit(full, info)).catch(() => {});
        }
      })
      .catch(() => {});
  }

  function pruneOldLogs(): void {
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    scanLogs((full, info) => {
      if (info.mtimeMs < cutoff) return unlink(full);
    });
  }

  const orphanLogSizes = new Map<string, number>();
  function truncateOrphanLogs(): void {
    const owned = new Set([...running.values()].map(entry => entry.logPath));
    scanLogs((full, info) => {
      const last = orphanLogSizes.get(full);
      orphanLogSizes.set(full, info.size);
      if (last === undefined || info.size > last || info.size <= BACKGROUND_COMMAND_LOG_CAP_BYTES) return;
      return truncate(full, BACKGROUND_COMMAND_LOG_CAP_BYTES);
    }, owned);
  }

  function buildReport(input: {
    runId: string;
    command: string;
    logPath: string;
    logTruncated: boolean;
    durationMs: number;
    exit: CommandExit & {
      hostTerminated?: boolean;
      hostKilled?: boolean;
      treeUnconfirmed?: boolean;
    };
    log: LogSnapshot;
  }): CommandReport {
    const seconds = Math.max(0, Math.round(input.durationMs / 1000));
    const duration =
      seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    const exitStatus = input.exit.code !== null
      ? `exit ${input.exit.code}`
      : input.exit.signal ? `被信号终止（${input.exit.signal}）` : '退出结果未知';
    const status = input.exit.hostTerminated
      ? '宿主失去观察（应用退出/重启/崩溃），结果未知——命令可能仍在运行、已完成或已终止'
      : input.exit.hostKilled
        ? `宿主请求终止（${exitStatus}）`
        : input.exit.spawnError
          ? `启动失败（${input.exit.spawnError}）`
          : input.exit.timedOut
            ? `超过时限（${exitStatus}；若命令有副作用请先核实）`
            : input.logTruncated
              ? `输出超限（${exitStatus}）`
              : exitStatus;
    const { logState } = input.log;
    const shortHead = input.command.length > 60 ? `${input.command.slice(0, 60)}…` : input.command;
    const releaseUnconfirmed = input.exit.hostTerminated || input.exit.treeUnconfirmed;
    const logLabel = logState === 'final' ? '完整日志'
      : logState === 'unavailable' ? '暂时无法读取日志'
      : logState === 'capped' ? `输出超过 ${BACKGROUND_COMMAND_LOG_CAP_BYTES} 字节上限，日志可能截断`
      : '日志快照，后续仍可能写入';
    const rootExited = input.exit.code !== null || input.exit.signal !== null;
    const title = input.exit.hostTerminated ? '后台命令观察中断'
      : releaseUnconfirmed && rootExited ? '后台命令根进程已退出'
      : releaseUnconfirmed ? '后台命令释放未确认' : '后台命令完成';
    const summary = `${title} · ${status}${releaseUnconfirmed ? ' · 资源释放未确认' : ''} · ${duration}`;
    const detail = input.exit.hostTerminated
      ? `命令：${shortHead}。先核实进程和产物，避免重复执行。日志：${input.logPath}`
      : logLabel + LOG_READ_HINT;
    return {
      text: `〔${title}〕运行 ID：${input.runId}，状态：${status}。\n` +
        (releaseUnconfirmed ? '资源状态：进程树终止未确认。' : '') +
        (input.logTruncated && !releaseUnconfirmed ? '已确认受管理的进程树终止。' : '') + detail,
      persistedContent: `${summary} · ${shortHead}`,
    };
  }

  function interruptedReport(runId: string, command: string, logPath: string, durationMs: number): CommandReport {
    return buildReport({
      runId, command, logPath, logTruncated: false, durationMs,
      exit: { code: null, signal: null, timedOut: false, hostTerminated: true, treeUnconfirmed: true },
      log: readLogSnapshot(logPath, false, false),
    });
  }

  function enqueueReport(identity: CommandIdentity, report: CommandReport, persisted: () => void, discarded?: () => void, assertDispatchCurrent?: () => void) {
    const submit = reports && assertDispatchCurrent ? reports.retain : deps.enqueueReport;
    return submit({
      sessionId: identity.sessionId,
      clientId: backgroundDeliveryId(identity.runId),
      ...report,
      inheritTargetPlanMode: true,
      origin: { kind: 'scheduler', scheduleId: backgroundDeliveryId(identity.runId), scheduleName: '后台命令' },
      onAccepted: () => {},
      ...(discarded ? { onDiscarded: discarded } : {}),
      onSnapshotPersisted: persisted,
      onAcceptedCommit: persisted,
      assertDispatchCurrent,
    });
  }

  function deliverReport(params: CommandIdentity & {
    report: CommandReport;
    metaPath: string;
    snapshotBackfilled?: boolean;
  }): Promise<void> {
    let attempts = 0;
    const clientId = backgroundDeliveryId(params.runId);
    const stopWatching = watchInlineResult(params.sessionId, clientId, () => {
      reports?.consume(params.sessionId, clientId);
      releaseReceipt();
    });
    let metaTouch: NodeJS.Timeout | undefined;
    const stopMetaTouch = (): void => {
      stopWatching();
      if (metaTouch) clearInterval(metaTouch);
      metaTouch = undefined;
      activeDeliveryTouches.delete(stopMetaTouch);
    };
    if (params.metaPath) {
      const touch = () => {
        void utimes(params.metaPath!, new Date(), new Date()).catch(() => {});
      };
      touch();
      metaTouch = setInterval(touch, 2_000);
      metaTouch.unref?.();
      activeDeliveryTouches.add(stopMetaTouch);
    }
    let receiptReleased = false;
    let retryTimer: NodeJS.Timeout | undefined;
    const releaseReceipt = (): void => {
      if (receiptReleased) return;
      receiptReleased = true;
      clearTimeout(retryTimer);
      pendingReports.delete(params.runId);
      stopMetaTouch();
      if (params.metaPath) void unlink(params.metaPath).catch(() => undefined);
    };
    const textPreview = params.command.length > 120 ? `${params.command.slice(0, 120)}…` : params.command;
    const setPending = (state: BackgroundCommandPendingReport['state']) => {
      pendingReports.set(params.runId, {
        runId: params.runId,
        sessionId: params.sessionId,
        textPreview,
        attempts,
        state,
        sinceMs: Date.now(),
      });
    };
    setPending('retrying');
    const attempt = async (): Promise<void> => {
      if (receiptReleased) return;
      attempts += 1;
      if (disposed) {
        stopMetaTouch();
        setPending('discarded');
        deps.logger.warn?.('[background-command] report dropped: service disposed (account boundary)', {
          runId: params.runId,
        });
        return;
      }
      let result: Awaited<ReturnType<typeof deps.enqueueReport>>;
      try {
        result = await enqueueReport(params, params.report, releaseReceipt, releaseReceipt, () => {
          if (receiptReleased || disposed) throw new Error('Background command report delivery is no longer current');
        });
      } catch (error) {
        if (receiptReleased) return;
        setPending('failed');
        deps.logger.warn?.('[background-command] report delivery failed', {
          runId: params.runId,
          error: error instanceof Error ? error.message : String(error),
        });
        scheduleRetry();
        return;
      }
      if (receiptReleased) return;
      if (result && 'retry' in result) {
        setPending('retrying');
        const delay = scheduleRetry();
        if (attempts === 1) {
          deps.logger.warn?.(
            '[background-command] report delivery retrying: session queue did not accept (busy or paused)',
            { runId: params.runId, sessionId: params.sessionId, attempts, nextDelayMs: delay },
          );
        }
      } else if (result && 'duplicate' in result) {
        pendingReports.delete(params.runId);
        stopMetaTouch();
        if (params.snapshotBackfilled) {
          if (params.metaPath) void unlink(params.metaPath).catch(() => undefined);
        }
        deps.logger.info?.(
          '[background-command] report already queued; delivery responsibility transferred',
          { runId: params.runId, sessionId: params.sessionId, fromReconcile: params.snapshotBackfilled === true },
        );
      }
    };
    const scheduleRetry = (): number => {
      const base = deps.reportRetryDelayMs ?? REPORT_RETRY_DELAY_MS;
      const cap = deps.reportRetryMaxDelayMs ?? REPORT_RETRY_MAX_DELAY_MS;
      const delay = Math.min(base * 2 ** (attempts - 1), cap);
      if (!disposed && !receiptReleased) {
        retryTimer = setTimeout(() => void attempt(), delay);
        retryTimer.unref?.();
      }
      return delay;
    };
    return attempt();
  }

  function readLogSnapshot(tailPath: string, released: boolean, capped: boolean): LogSnapshot {
    try {
      const size = statSync(tailPath).size;
      const start = Math.max(0, size - TAIL_CAP_BYTES);
      const length = Math.min(size, TAIL_CAP_BYTES);
      const buffer = Buffer.alloc(length);
      const handle = openSync(tailPath, 'r');
      try {
        const bytes = readSync(handle, buffer, 0, length, start);
        return {
          tail: buffer.toString('utf8', 0, bytes),
          logState: capped ? 'capped' : released && bytes === length ? 'final' : 'snapshot',
        };
      } finally {
        closeSync(handle);
      }
    } catch {
      return { tail: '', logState: 'unavailable' };
    }
  }

  function ownsReceipt(full: string): boolean {
    const runId = path.basename(full, '.log.meta.json');
    return running.has(runId) || pendingReports.has(runId) || awaitingInlineResult(runId);
  }

  function reconcileInterruptedRuns(): void {
    const logDir = deps.resolveLogDir();
    void readdir(logDir)
      .then(async (entries) => {
        const now = Date.now();
        const candidates: string[] = [];
        for (const entry of entries) {
          if (entry.startsWith('bg-') && entry.endsWith('.meta.json')) {
            candidates.push(path.join(logDir, entry));
          }
        }
        if (candidates.length === 0) return;
        const deferred: { full: string; seenMtimeMs: number }[] = [];
        await Promise.all(
          candidates.map(async (full) => {
            try {
              const info = await stat(full);
              if (now - info.mtimeMs < BACKGROUND_COMMAND_META_STALE_MS) {
                deferred.push({ full, seenMtimeMs: info.mtimeMs });
                return;
              }
              await reconcileOne(full, now);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') deferred.push({ full, seenMtimeMs: 0 });
            }
          }),
        );
        if (deferred.length === 0) return;
        const recheck = (items: typeof deferred) => {
          if (disposed || !items.length) return;
          const timer = setTimeout(() => {
            if (disposed) return;
            void Promise.all(items.map(async item => {
              try {
                const info = await stat(item.full);
                if (ownsReceipt(item.full)) return;
                if (info.mtimeMs > item.seenMtimeMs) {
                  return { full: item.full, seenMtimeMs: info.mtimeMs };
                }
                await reconcileOne(item.full, Date.now());
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return item;
              }
            })).then(next => recheck(next.filter(item => item !== undefined)));
          }, deps.reconcileRecheckDelayMs ?? BACKGROUND_COMMAND_RECONCILE_RECHECK_MS);
          timer.unref?.();
        };
        recheck(deferred);
      })
      .catch(() => {});
  }

  async function reconcileOne(full: string, now: number): Promise<void> {
    if (disposed || ownsReceipt(full)) return;
    let meta: {
      sessionId?: string;
      command?: string;
      runId?: string;
      logPath?: string;
      startedAt?: number;
      state?: string;
      report?: { text?: string; persistedContent?: string };
    };
    const contents = await readFile(full, 'utf8');
    try {
      meta = JSON.parse(contents);
    } catch {
      return;
    }
    if (!meta.sessionId || !meta.command || !meta.runId || !meta.logPath) {
      return void unlink(full).catch(() => {});
    }
    if (await deps.hasDelivered?.(meta.sessionId, backgroundDeliveryId(meta.runId))) {
      await unlink(full).catch(() => {});
      return;
    }
    if (disposed || ownsReceipt(full)) return;
    const durationMs = Math.max(0, now - (meta.startedAt ?? now));
    const preset:
      | { text: string; persistedContent: string }
      | undefined =
      meta.state === 'settled' && meta.report?.text && meta.report?.persistedContent
        ? recoveredReport(meta.report.text, meta.report.persistedContent, meta.logPath)
        : undefined;
    const observationReport = preset ?? interruptedReport(meta.runId, meta.command, meta.logPath, durationMs);
    const staging = `${full}.reconcile.tmp`;
    try {
      await writeFile(
        staging,
        JSON.stringify({
          sessionId: meta.sessionId,
          command: meta.command,
          runId: meta.runId,
          logPath: meta.logPath,
          startedAt: meta.startedAt ?? now,
          state: 'settled',
          report: observationReport,
        }),
        'utf8',
      );
      await rename(staging, full);
    } catch {
      await unlink(staging).catch(() => {});
    }
    deliverReport({
      sessionId: meta.sessionId,
      runId: meta.runId,
      command: meta.command,
      report: observationReport,
      metaPath: full,
      snapshotBackfilled: true,
    });
  }
  reconcileInterruptedRuns();

  return {
    async start(input: BackgroundCommandStartInput): Promise<BackgroundCommandStartResult> {
      if (disposed) {
        return {
          ok: false,
          errorCode: 'DISPOSED',
          message: 'service disposed (account boundary); a fresh service is created on next use',
        };
      }
      const { program } = input;
      if (!program?.command.trim() || !input.sessionId || !input.cwd ||
        [program.command, ...program.args].some(value => value.includes('\0'))) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'program, sessionId and cwd are required' };
      }
      const command = [program.command, ...program.args].join(' ');
      if (isShellDesktopInputCommand(command) || program.args.some(arg => isShellDesktopInputCommand(arg))) {
        return {
          ok: false,
          errorCode: 'DESKTOP_INPUT_BLOCKED',
          message: `${SHELL_DESKTOP_INPUT_DENIAL_CODE}: ${SHELL_DESKTOP_INPUT_DENIAL_REASON}`,
        };
      }
      if (process.platform !== 'win32' && !deps.posixScopeLauncher?.trim()) {
        return { ok: false, errorCode: 'SPAWN_FAILED', message: 'POSIX scope launcher is not configured' };
      }
      const activeCommands = activeCommandCount();
      if (activeCommands >= BACKGROUND_COMMAND_MAX_CONCURRENT) {
        return {
          ok: false,
          errorCode: 'TOO_MANY_RUNS',
          message: `already ${activeCommands} background commands running (max ${BACKGROUND_COMMAND_MAX_CONCURRENT})`,
        };
      }
      const timeoutMs = Math.min(
        Math.max(input.timeoutMs ?? BACKGROUND_COMMAND_MAX_MS, 1000),
        BACKGROUND_COMMAND_MAX_MS,
      );
      const runId = 'bg-' + randomUUID();
      const logDir = deps.resolveLogDir();
      const logPath = path.join(logDir, `${runId}.log`);
      const startedAt = Date.now();
      pruneOldLogs();
      if (!orphanPoll) {
        orphanPoll = setInterval(truncateOrphanLogs, 1000);
        orphanPoll.unref?.();
      }

      try {
        mkdirSync(logDir, { recursive: true });
      } catch {
        return {
          ok: false,
          errorCode: 'LOG_FAILED',
          message: `cannot create background command log (dir not writable?): ${logDir}`,
        };
      }
      let logFd: number;
      try {
        logFd = openSync(logPath, 'w');
      } catch {
        return {
          ok: false,
          errorCode: 'LOG_FAILED',
          message: `cannot open background command log (dir not writable?): ${logPath}`,
        };
      }
      let logFdClosed = false;
      const closeHostFd = (): void => {
        if (logFdClosed) return;
        logFdClosed = true;
        try {
          closeSync(logFd);
        } catch {
          return;
        }
      };

      const identity = { sessionId: input.sessionId, runId, command };
      const record = { ...identity, logPath, startedAt };
      const metaPath = logPath + '.meta.json';
      try {
        writeFileSync(metaPath, JSON.stringify({ ...record, state: 'running' }), 'utf8');
      } catch {
        closeHostFd();
        return { ok: false, errorCode: 'LOG_FAILED', message: 'cannot persist background command ownership record' };
      }

      let child: ObservedProcess;
      let posixSpawnError: Error | undefined;
      let posixScope: ReturnType<typeof spawnPosixScopedProcess> | undefined;
      let windowsJob: ReturnType<typeof spawnWindowsBackgroundProcess> | undefined;
      const env = { ...(input.environment ?? process.env) };
      env.PYTHONUTF8 ??= '1';
      env.PYTHONIOENCODING ??= 'utf-8';
      try {
        const file = resolveProgram(program.command, input.cwd, env);
        if (process.platform === 'win32') {
          windowsJob = spawnWindowsBackgroundProcess(file, program.args, input.cwd, env, logFd, deps.windowsProcessJobAddon);
          child = windowsJob.child;
          closeHostFd();
        } else {
          posixScope = spawnPosixScopedProcess({
            file,
            args: program.args,
            cwd: input.cwd,
            stdio: ['ignore', logFd, logFd],
            env,
            launcher: deps.posixScopeLauncher!,
          });
          const scopedChild = posixScope.child;
          let exited = false;
          const observed = Object.assign(new EventEmitter(), {
            pid: undefined as number | undefined,
            stdin: scopedChild.stdin,
            stdout: scopedChild.stdout,
            stderr: scopedChild.stderr,
          });
          Object.defineProperty(observed, 'pid', { get: () => scopedChild.pid });
          scopedChild.once('exit', (code, signal) => {
            exited = true;
            observed.emit('exit', code, signal);
          });
          scopedChild.once('close', (code, signal) => observed.emit('close', code, signal));
          scopedChild.on('error', error => {
            if (!exited && scopedChild.pid === undefined) {
              posixSpawnError = error;
              exited = true;
              observed.emit('exit', null, null);
            }
            observed.emit('error', error);
          });
          child = observed;
          closeHostFd();
        }
      } catch (error) {
        closeHostFd();
        void unlink(metaPath).catch(() => {});
        return {
          ok: false,
          errorCode: 'SPAWN_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      const owner = ownChildProcess(child, {
        scopeEmpty: windowsJob?.scopeEmpty ?? posixScope!.scopeEmpty,
        terminate: (settled) => {
          let finished = false;
          const finish = (confirmed: boolean) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadlineTimer);
            settled(confirmed);
          };
          const deadlineTimer = setTimeout(() => finish(false), TERMINATION_WAIT_MS);
          deadlineTimer.unref?.();
          if (windowsJob) windowsJob.terminate(finish);
          else posixScope!.terminate(finish);
        },
      });

      const releaseSlot = () => {
        const entry = running.get(runId);
        if (entry) entry.active = false;
      };
      const stopGovernance = () => {
        clearTimeout(timeoutTimer);
        clearInterval(capPoll);
      };
      const endGovernance = () => {
        if (running.delete(runId)) stopGovernance();
        notifyReleased();
      };
      let timedOut = false;
      let hostKilled = false;
      let terminalWait: Promise<void> | undefined;
      let terminationAttempt: Promise<boolean> | undefined;
      let nextTerminationRetry = 0;
      const requestTermination = () => {
        if (terminationAttempt) return terminationAttempt;
        if (!terminalWait) {
          terminalWait = owner.waitForRelease(TERMINATION_WAIT_MS).then(released => {
            if (!released) settle({
              code: owner.exit?.code ?? null,
              signal: owner.exit?.signal ?? null,
              timedOut,
              outputCapped,
            });
          });
        }
        terminationAttempt = owner.terminate(TERMINATION_WAIT_MS).then(confirmed => {
          if (!confirmed) deps.logger.warn?.('[background-command] process tree termination unconfirmed', { runId });
          return confirmed;
        }).finally(() => {
          terminationAttempt = undefined;
          nextTerminationRetry = Date.now() + TERMINATION_WAIT_MS;
        });
        return terminationAttempt;
      };
      const timeoutTimer = setTimeout(() => {
        owner.checkScopeRelease();
        if (owner.treeConfirmed) return;
        timedOut = true;
        const childAlive = !owner.exit;
        requestTermination();
        deps.logger.warn?.(
          childAlive
            ? '[background-command] requested process tree termination after hard cap'
            : '[background-command] hard cap reached after command exit; requested remaining scope termination',
          { runId, platform: process.platform },
        );
      }, timeoutMs);
      timeoutTimer.unref?.();

      let outputCapped = false;
      const checkLogCap = () => {
        if (outputCapped) return;
        try {
          outputCapped = statSync(logPath).size > BACKGROUND_COMMAND_LOG_CAP_BYTES;
        } catch {
          return;
        }
        if (outputCapped) deps.logger.warn?.('[background-command] output log exceeded cap', { runId, logPath });
      };
      const capPoll = setInterval(() => {
        owner.checkScopeRelease();
        checkLogCap();
        if (!disposal && (disposed || outputCapped || timedOut || terminalWait) && !terminationAttempt && Date.now() >= nextTerminationRetry) {
          void requestTermination();
        }
        if (entry.terminalRecorded) return;
        try {
          const now = new Date();
          utimesSync(metaPath, now, now);
        } catch {
          return;
        }
      }, 500);
      capPoll.unref?.();

      let completed: CompletedCommand | undefined;
      let resolveTerminal!: (report: CommandReport) => void;
      const terminal = new Promise<CommandReport>(resolve => { resolveTerminal = resolve; });
      const persistReport = (exit: CompletedCommand, durationMs: number) => {
        const preset = buildReport({
          runId,
          command,
          logPath,
          logTruncated: exit.outputCapped,
          durationMs,
          exit,
          log: exit,
        });
        let staging: string | undefined;
        try {
          staging = stageExclusiveFileSync(metaPath, JSON.stringify({
            ...record,
            state: 'settled',
            report: preset,
          }), 0o600, '.bg-settle.tmp');
          renameSyncWithRetry(staging, metaPath, true);
        } catch (error) {
          if (staging) void unlink(staging).catch(() => {});
          deps.logger.warn?.('[background-command] settled meta write failed', {
            runId, error: error instanceof Error ? error.message : String(error),
          });
        }
        return preset;
      };
      const settle = (exit: ObservedExit) => {
        if (entry.terminalRecorded) return;
        entry.terminalRecorded = true;
        job.exit = { ...exit, hostKilled, treeUnconfirmed: !owner.treeConfirmed,
          logState: owner.treeConfirmed ? 'final' : 'snapshot' };
        completed = { ...job.exit, ...readLogSnapshot(logPath, owner.treeConfirmed, exit.outputCapped) };
        job.exit.logState = completed.logState;
        if (!entry.terminationDelivered) resolveTerminal(persistReport(completed, Date.now() - startedAt));
      };

      const entry: NonNullable<ReturnType<typeof running.get>> = {
        ...record,
        metaPath,
        terminationDelivered: false,
        terminalRecorded: false,
        get rootExit() { return owner.exit; },
        get logState() { return outputCapped ? 'capped' : 'snapshot'; },
        killTree: async () => {
          hostKilled = true;
          const [confirmed] = await Promise.all([requestTermination(), terminalWait]);
          return confirmed;
        },
        active: true,
      };
      const job: BackgroundJob = {
        id: runId, pid: child.pid, logPath, startedAt, exit: null,
        released: owner.ownershipReleased,
        stop: () => { void entry.killTree(); },
      };
      running.set(runId, entry);
      void owner.ownershipReleased.then(() => {
        job.stop = undefined;
        releaseSlot();
        endGovernance();
        if (entry.terminalRecorded) {
          checkLogCap();
          deps.logger.info?.('[background-command] scope released', { runId, timedOut, outputCapped, hostKilled });
        }
      });
      void owner.physicalCompletion.then((physical) => {
        if (physical.kind === 'exit') return;
        deps.logger.warn?.('[background-command] spawn error', { runId, error: physical.error.message });
        closeHostFd();
      });
      void owner.physicalCompletion.then((result) => {
        checkLogCap();
        const exit = posixSpawnError
          ? { code: null, signal: null, timedOut, outputCapped, spawnError: posixSpawnError.message }
          : result.kind === 'exit'
            ? { code: result.code, signal: result.signal, timedOut, outputCapped }
            : { code: null, signal: null, timedOut, outputCapped, spawnError: result.error.message };
        if ((exit.code !== 0 || outputCapped) && !owner.treeConfirmed) void requestTermination();
        settle(exit);
      });
      input.onStarted?.(job);
      const budgetMs = Math.min(Math.max(deps.startGraceMs ?? BACKGROUND_COMMAND_START_GRACE_MS, 0), 30_000);
      if (budgetMs > 0 && !input.signal?.aborted) {
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(deadline);
            input.signal?.removeEventListener('abort', finish);
            resolve();
          };
          const deadline = setTimeout(finish, budgetMs);
          deadline.unref?.();
          input.signal?.addEventListener('abort', finish, { once: true });
          void terminal.then(finish);
        });
      }
      const accepted = { ok: true as const, runId, logPath, pid: child.pid };
      const defer = () => {
        void terminal.then(async report => {
          if (entry.terminationHandoff) await entry.terminationHandoff;
          if (!entry.terminationDelivered && (!disposed || !owner.exit)) await deliverReport({ ...identity, report, metaPath });
        });
      };
      if (completed && !disposed && !input.signal?.aborted && !hostKilled && !entry.terminationHandoff && !entry.terminationDelivered) {
        const deliveryId = backgroundDeliveryId(runId);
        const detach = () => {
          activeDeliveryTouches.delete(detach);
          input.signal?.removeEventListener('abort', deferInline);
          return unwatch();
        };
        const deferInline = () => { if (detach()) defer(); };
        const unwatch = watchInlineResult(input.sessionId, deliveryId, () => {
          if (detach()) void unlink(metaPath).catch(() => {});
        });
        activeDeliveryTouches.add(detach);
        input.signal?.addEventListener('abort', deferInline, { once: true });
        return { ...accepted, completed, deliveryId, deferInline };
      }
      defer();
      return accepted;
    },

    runningCount(): number {
      return activeCommandCount();
    },

    ownedCount(): number {
      return running.size;
    },

    whenReleased(): Promise<void> {
      if (!running.size) return Promise.resolve();
      return new Promise<void>(resolve => { releasedWaiters.push(resolve); });
    },

    getStatusSnapshot(): BackgroundCommandStatusSnapshot {
      const now = Date.now();
      for (const [key, value] of pendingReports) {
        if (value.state !== 'retrying' && now - value.sinceMs > 2 * 3600_000) pendingReports.delete(key);
      }
      return {
        entries: [...running.values()]
          .filter((entry) => !disposed && (entry.active || pendingReports.has(entry.runId)))
          .map((entry) => ({
            runId: entry.runId,
            sessionId: entry.sessionId,
            commandPreview: entry.command.length > 120 ? `${entry.command.slice(0, 120)}…` : entry.command,
            startedAt: entry.startedAt,
            logPath: entry.logPath,
            rootExit: entry.rootExit && { ...entry.rootExit },
            logState: entry.logState,
            active: entry.active,
          })),
        pendingReports: [...pendingReports.values()],
      };
    },

    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      reports?.close();
      if (orphanPoll) clearInterval(orphanPoll);
      for (const stop of [...activeDeliveryTouches]) stop();
      const draining = [...running.values()].map(entry => {
        entry.active = false;
        return entry.killTree();
      });
      disposal = Promise.allSettled(draining).then(() => {
        if (running.size) disposal = undefined;
      });
      return disposal;
    },

    async flushTerminationReports(): Promise<void> {
      if (disposed) return;
      const pending = [...running.values()].filter(
        (entry) => entry.active && !entry.terminalRecorded && !entry.terminationDelivered && !entry.terminationHandoff,
      );
      await Promise.allSettled(
        pending.map((entry) => entry.terminationHandoff = (async () => {
          const report = interruptedReport(entry.runId, entry.command, entry.logPath, Math.max(0, Date.now() - entry.startedAt));
          const deadline = Date.now() + BACKGROUND_COMMAND_FLUSH_BUDGET_MS;
          let persisted!: () => void;
          let persistedFlag = false;
          const persistedPromise = new Promise<void>((resolve) => {
            persisted = () => {
              persistedFlag = true;
              resolve();
            };
          });
          let accepted = false;
          let transferredToQueuedRow = false;
          while (!disposed && Date.now() < deadline && !accepted) {
            let result: Awaited<ReturnType<typeof deps.enqueueReport>>;
            try {
              result = await enqueueReport(entry, report, persisted);
            } catch {
              accepted = true;
              break;
            }
            if (result && 'duplicate' in result) {
              accepted = true;
              transferredToQueuedRow = true;
              break;
            }
            if (!(result && 'retry' in result && result.retry)) {
              accepted = true;
              break;
            }
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 150);
              timer.unref?.();
            });
          }
          if (accepted && !transferredToQueuedRow) {
            await Promise.race([
              persistedPromise,
              new Promise((resolve) => {
                const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
                timer.unref?.();
              }),
            ]);
          }
          entry.terminationDelivered = persistedFlag || transferredToQueuedRow;
          if (persistedFlag && entry.metaPath) await unlink(entry.metaPath).catch(() => undefined);
        })()),
      );
      for (const entry of pending) entry.terminationHandoff = undefined;
    },
  };
}

export type BackgroundCommandService = ReturnType<typeof createBackgroundCommandService>;

export interface BackgroundCommandStatusEntry {
  runId: string;
  sessionId: string;
  commandPreview: string;
  startedAt: number;
  logPath: string;
  active: boolean;
  rootExit?: ProcessExit;
  logState: LogSnapshot['logState'];
}

export interface BackgroundCommandPendingReport {
  runId: string;
  sessionId: string;
  textPreview: string;
  attempts: number;
  state: 'retrying' | 'failed' | 'discarded';
  sinceMs: number;
}

export interface BackgroundCommandStatusSnapshot {
  entries: BackgroundCommandStatusEntry[];
  pendingReports: BackgroundCommandPendingReport[];
}
