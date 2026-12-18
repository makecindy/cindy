import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { access, readFile, readdir, rename, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { killProcessTree } from '../scheduler-host/proc-util.js';
import { spawnWindowsBackgroundProcess } from '../scheduler-host/windows-background-process.js';
import { ownChildProcess, type ObservedProcess } from '../utils/process-observation.js';
import { renameWithYieldingRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import {
  isShellDesktopInputCommand,
  SHELL_DESKTOP_INPUT_DENIAL_CODE,
  SHELL_DESKTOP_INPUT_DENIAL_REASON,
} from '@cindy/maker-core';
import type { SchedulerQueuedPromptRequest } from '../maker-ipc/register.js';
import type { InboxExecutionTerminalOutcome } from '../localDb/taskInboxIngress.js';

export const BACKGROUND_COMMAND_MAX_MS = 24 * 60 * 60 * 1000;
export const BACKGROUND_COMMAND_MAX_CONCURRENT = 8;
export const BACKGROUND_COMMAND_META_STALE_MS = 5_000;
export const BACKGROUND_COMMAND_RECONCILE_RECHECK_MS = 6_000;

const BACKGROUND_COMMAND_FLUSH_BUDGET_MS = 1_500;
const TERMINATION_WAIT_MS = 5_000;
export const BACKGROUND_COMMAND_LOG_CAP_BYTES = 5 * 1024 * 1024;
const TAIL_CAP_BYTES = 64 * 1024;
const REPORT_RETRY_DELAY_MS = 60_000;
const REPORT_RETRY_MAX_DELAY_MS = 300_000;
const LOG_RETENTION_DAYS = 14;
const SETTLE_READ_DELAY_MS = 200;
export const BACKGROUND_COMMAND_START_GRACE_MS = 3_000;

export interface BackgroundCommandStartInput {
  sessionId: string;
  sessionClearedAt?: number | null;
  sessionInstanceId?: string;
  command: string;
  shell?: BackgroundCommandShell;
  cwd: string;
  timeoutMs?: number;
}

export type BackgroundCommandShell = 'bash' | 'powershell';

let cachedGitBash: string | null = null;
function resolveGitBash(): string {
  if (process.platform !== 'win32') return '/bin/bash';
  if (cachedGitBash !== null) return cachedGitBash;
  const fromEnv = process.env['CINDY_GIT_BASH'];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const fromClaudeEnv = process.env['CLAUDE_CODE_GIT_BASH_PATH'];
  if (fromClaudeEnv && existsSync(fromClaudeEnv)) return fromClaudeEnv;
  const candidates: string[] = [];
  const where = (name: string): string[] => {
    try {
      return execFileSync('where.exe', [name], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  for (const git of where('git')) {
    const lower = git.toLowerCase();
    const root = lower.includes('\\mingw64\\bin\\git.exe')
      ? path.dirname(path.dirname(path.dirname(git)))
      : lower.includes('\\cmd\\git.exe') || lower.includes('\\bin\\git.exe')
        ? path.dirname(path.dirname(git))
        : null;
    if (!root) continue;
    candidates.push(path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe'));
  }
  for (const bash of where('bash')) {
    const lower = bash.toLowerCase();
    if (lower.includes('\\system32\\') || lower.includes('\\windowsapps\\')) continue;
    candidates.push(bash);
  }
  const roots = [
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], 'Programs'),
  ];
  for (const root of roots) {
    if (!root) continue;
    candidates.push(path.join(root, 'Git', 'bin', 'bash.exe'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return (cachedGitBash = candidate);
  }
  return (cachedGitBash = '');
}

function buildShellInvocation(
  shell: BackgroundCommandShell,
  command: string,
): { file: string; args: string[] } | { error: string } {
  if (shell === 'powershell') {
    let file = 'pwsh';
    if (process.platform === 'win32') {
      const pwsh = path.join(
        process.env['ProgramFiles'] ?? 'C:\\Program Files',
        'PowerShell',
        '7',
        'pwsh.exe',
      );
      file = existsSync(pwsh) ? pwsh : path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    }
    const text = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
    return {
      file,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(text, 'utf16le').toString('base64'),
      ],
    };
  }
  const bash = resolveGitBash();
  if (!bash) {
    return {
      error: '未找到 Git Bash:请安装 Git for Windows,或设 CINDY_GIT_BASH 环境变量指向 bash.exe,或改用 shell:"powershell"',
    };
  }
  return { file: bash, args: ['-lc', command] };
}

type CommandExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: string;
};
type ObservedExit = CommandExit & { outputCapped: boolean };
type CompletedCommand = ObservedExit & { tail: string; treeUnconfirmed: boolean; hostKilled: boolean };
type CommandReport = { text: string; persistedContent: string; terminalOutcome?: InboxExecutionTerminalOutcome };
type CommandIdentity = { sessionId: string; runId: string; command: string; sessionClearedAt?: number | null };

function isTerminalOutcome(value: unknown): value is InboxExecutionTerminalOutcome {
  return value === 'completed' || value === 'failed' || value === 'timeout' || value === 'cancelled' || value === 'abnormal-exit' || value === 'observation-lost';
}

export type BackgroundCommandStartResult =
  | {
      ok: true;
      runId: string;
      logPath: string;
      pid: number | undefined;
      completed?: CompletedCommand;
    }
  | {
      ok: false;
      errorCode: 'INVALID_ARGS' | 'TOO_MANY_RUNS' | 'SPAWN_FAILED' | 'LOG_FAILED' | 'DISPOSED' | 'DESKTOP_INPUT_BLOCKED';
      message: string;
    };

export type BackgroundCommandReportRequest = SchedulerQueuedPromptRequest & {
  onSnapshotPersisted?: () => void;
  commandPreview?: string;
  terminalOutcome?: InboxExecutionTerminalOutcome;
  sessionClearedAt?: number | null;
};

export interface BackgroundCommandServiceDeps {
  enqueueReport: (
    req: BackgroundCommandReportRequest,
  ) => Promise<{ clientId: string } | { duplicate: true } | { retry: true }>;
  closeReportInbox?: () => void;
  pendingReportStatus?: () => BackgroundCommandPendingReport[];
  resolveLogDir: () => string;
  reportRetryDelayMs?: number;
  reportRetryMaxDelayMs?: number;
  reconcileRecheckDelayMs?: number;
  startGraceMs?: number;
  windowsProcessJobAddon?: string;
  logger: {
    info?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

export function createBackgroundCommandService(deps: BackgroundCommandServiceDeps) {
  const running = new Map<string, {
    runId: string;
    sessionId: string;
    command: string;
    sessionClearedAt?: number | null;
    startedAt: number;
    logPath: string;
    metaPath: string | null;
    terminationDelivered: boolean;
    terminalRecorded: boolean;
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
    tail: string;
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
    const head = input.command.length > 160 ? `${input.command.slice(0, 160)}…` : input.command;
    const lastLines = input.tail
      .split(/[\r\n]+/)
      .map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim())
      .filter(Boolean)
      .slice(-2)
      .map((line) => (line.length > 100 ? `${line.slice(0, 100)}…` : line));
    const digest = lastLines.length ? `末尾「${lastLines.join('」「')}」` : '无输出';
    const shortHead = input.command.length > 60 ? `${input.command.slice(0, 60)}…` : input.command;
    const plainExit =
      !input.exit.hostTerminated &&
      !input.exit.spawnError &&
      !input.exit.timedOut &&
      !input.exit.hostKilled &&
      !input.logTruncated &&
      input.exit.code !== null;
    const releaseUnconfirmed = input.exit.hostTerminated || input.exit.treeUnconfirmed;
    const logLine = input.logTruncated
      ? `输出超过 ${BACKGROUND_COMMAND_LOG_CAP_BYTES} 字节上限，${releaseUnconfirmed ? '已请求终止，进程树终止未确认' : '已确认受管理的进程树终止'}。日志文件（终止前的记录）：${input.logPath}`
      : `${releaseUnconfirmed ? '当前日志' : '完整日志'}：${input.logPath}`;
    const title = input.exit.hostTerminated ? '后台命令观察中断' : input.exit.treeUnconfirmed ? '后台命令释放未确认' : '后台命令完成';
    const intro = input.exit.hostTerminated
      ? `〔${title}〕宿主退出/重启/崩溃，不再观察这条命令：它可能仍在运行、可能已完成、也可能已终止。不要凭空重跑；先核实副作用（读日志尾部、查进程或产物），确认已停止且未完成才重新启动。`
      : input.exit.treeUnconfirmed
        ? `〔${title}〕宿主尚未确认受管理的进程树已停止。不要凭空重跑；先核实资源状态及副作用。`
        : `〔${title}〕这条消息由宿主在后台命令结束时自动发来，不是用户输入。`;
    const text =
      `${intro}\n` +
      `运行 ID：${input.runId}\n命令：${head}\n状态：${status}\n耗时：${duration}\n` +
      (input.tail.trim() ? `日志尾部：\n---\n${input.tail}\n---\n` : '') +
      `${logLine}\n` +
      (input.exit.treeUnconfirmed ? '资源状态：进程树终止未确认。\n' : '') +
      (plainExit
        ? `请以日志尾部判断成败：exit ${input.exit.code} 只说明进程怎么结束——0 也可能带着错误走完，非 0 也可能是预期结果。\n`
        : '') +
      `请根据结果继续推进任务；不需要用户决策时向用户简短汇报即可。`;
    const observedExit = input.exit.code !== null || input.exit.signal !== null || input.exit.spawnError !== undefined;
    const terminalOutcome: InboxExecutionTerminalOutcome = input.exit.hostTerminated || !observedExit
      ? 'observation-lost'
      : input.exit.hostKilled ? 'cancelled'
        : input.exit.timedOut ? 'timeout'
          : input.exit.spawnError || input.logTruncated ? 'failed'
            : input.exit.signal ? 'abnormal-exit'
              : input.exit.code === 0 ? 'completed' : 'failed';
    return {
      text,
      persistedContent: `${title} · ${status}${releaseUnconfirmed ? ' · 资源释放未确认' : ''} · ${duration} · ${digest} · ${shortHead}`,
      ...(terminalOutcome ? { terminalOutcome } : {}),
    };
  }

  function interruptedReport(runId: string, command: string, logPath: string, durationMs: number): CommandReport {
    return buildReport({
      runId, command, logPath, logTruncated: false, durationMs,
      exit: { code: null, signal: null, timedOut: false, hostTerminated: true, treeUnconfirmed: true },
      tail: readTailFromFile(logPath),
    });
  }

  function enqueueReport(identity: CommandIdentity, report: CommandReport, persisted: () => void, discarded?: () => void, assertDispatchCurrent?: () => void) {
    return deps.enqueueReport({
      sessionId: identity.sessionId,
      ...report,
      ...(identity.sessionClearedAt !== undefined ? { sessionClearedAt: identity.sessionClearedAt } : {}),
      commandPreview: identity.command.length > 120 ? `${identity.command.slice(0, 120)}…` : identity.command,
      inheritTargetPlanMode: true,
      origin: { kind: 'scheduler', scheduleId: `bgcmd:${identity.runId}`, scheduleName: '后台命令' },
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
    let metaTouch: NodeJS.Timeout | undefined;
    const stopMetaTouch = (): void => {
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

  function readTailFromFile(tailPath: string): string {
    try {
      const size = statSync(tailPath).size;
      const start = Math.max(0, size - TAIL_CAP_BYTES);
      const length = Math.min(size, TAIL_CAP_BYTES);
      const buffer = Buffer.alloc(length);
      const handle = openSync(tailPath, 'r');
      try {
        readSync(handle, buffer, 0, length, start);
      } finally {
        closeSync(handle);
      }
      return buffer.toString('utf8');
    } catch {
      return '';
    }
  }

  function ownsReceipt(full: string): boolean {
    const runId = path.basename(full, '.meta.json');
    return running.has(runId) || pendingReports.has(runId);
  }

  let reconcileRetry: ReturnType<typeof setTimeout> | undefined;
  function retryReconciliation(): void {
    if (disposed || reconcileRetry) return;
    reconcileRetry = setTimeout(() => {
      reconcileRetry = undefined;
      if (!disposed) reconcileInterruptedRuns();
    }, deps.reconcileRecheckDelayMs ?? BACKGROUND_COMMAND_RECONCILE_RECHECK_MS);
    reconcileRetry.unref?.();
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
            } catch {
              retryReconciliation();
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
              } catch {
                retryReconciliation();
              }
            })).then(next => recheck(next.filter(item => item !== undefined)));
          }, deps.reconcileRecheckDelayMs ?? BACKGROUND_COMMAND_RECONCILE_RECHECK_MS);
          timer.unref?.();
        };
        recheck(deferred);
      })
      .catch(retryReconciliation);
  }

  async function reconcileOne(full: string, now: number): Promise<void> {
    if (disposed || ownsReceipt(full)) return;
    let meta: {
      sessionId?: string;
      command?: string;
      runId?: string;
      logPath?: string;
      startedAt?: number;
      sessionClearedAt?: number | null;
      state?: string;
      report?: { text?: string; persistedContent?: string; terminalOutcome?: InboxExecutionTerminalOutcome };
    };
    const contents = await readFile(full, 'utf8');
    try {
      meta = JSON.parse(contents);
    } catch {
      meta = {};
    }
    if (!meta.sessionId || !meta.command || !meta.runId || !meta.logPath) {
      return void unlink(full).catch(() => {});
    }
    if (meta.state === 'reported') return void unlink(full).catch(() => {});
    const durationMs = Math.max(0, now - (meta.startedAt ?? now));
    const preset:
      | CommandReport
      | undefined =
      meta.state === 'settled' && meta.report?.text && meta.report?.persistedContent
        ? { text: meta.report.text, persistedContent: meta.report.persistedContent,
            ...(isTerminalOutcome(meta.report.terminalOutcome) ? { terminalOutcome: meta.report.terminalOutcome } : {}) }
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
          ...(meta.sessionClearedAt === null || Number.isSafeInteger(meta.sessionClearedAt) ? { sessionClearedAt: meta.sessionClearedAt } : {}),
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
      ...(meta.sessionClearedAt === null || Number.isSafeInteger(meta.sessionClearedAt) ? { sessionClearedAt: meta.sessionClearedAt } : {}),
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
      const command = input.command?.trim();
      if (!command || !input.sessionId || !input.cwd) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'command, sessionId and cwd are required',
        };
      }
      const shell = input.shell ?? 'bash';
      if (shell !== 'bash' && shell !== 'powershell') {
        return { ok: false, errorCode: 'INVALID_ARGS', message: `unknown shell: ${shell}` };
      }
      const invocation = buildShellInvocation(shell, command);
      if ('error' in invocation) {
        return { ok: false, errorCode: 'SPAWN_FAILED', message: invocation.error };
      }
      if (isShellDesktopInputCommand(command)) {
        return {
          ok: false,
          errorCode: 'DESKTOP_INPUT_BLOCKED',
          message: `${SHELL_DESKTOP_INPUT_DENIAL_CODE}: ${SHELL_DESKTOP_INPUT_DENIAL_REASON}`,
        };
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
      const runId = `bg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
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
        }
      };

      const identity = { sessionId: input.sessionId, runId, command, ...(input.sessionClearedAt !== undefined ? { sessionClearedAt: input.sessionClearedAt } : {}) };
      const record = { ...identity, logPath, startedAt };
      const metaPath = logPath + '.meta.json';
      try {
        writeFileSync(metaPath, JSON.stringify({ ...record, state: 'running' }), 'utf8');
      } catch {
        closeHostFd();
        return { ok: false, errorCode: 'LOG_FAILED', message: 'cannot persist background command ownership record' };
      }

      let child: ObservedProcess;
      let posixChild: ChildProcess | undefined;
      let windowsJob: ReturnType<typeof spawnWindowsBackgroundProcess> | undefined;
      const env = {
        ...process.env,
        PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
        PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
      };
      try {
        if (process.platform === 'win32') {
          windowsJob = spawnWindowsBackgroundProcess(invocation.file, invocation.args, input.cwd, env, logFd, deps.windowsProcessJobAddon);
          child = windowsJob.child;
          closeHostFd();
        } else {
          posixChild = spawn(invocation.file, invocation.args, {
            cwd: input.cwd,
            windowsHide: true,
            stdio: ['ignore', logFd, logFd],
            detached: true,
            env,
          });
          child = posixChild;
          posixChild.once('spawn', closeHostFd);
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
      const groupGone = (): boolean => {
        if (!posixChild?.pid) return false;
        try {
          process.kill(-posixChild.pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      };
      const owner = ownChildProcess(child, {
        scopeEmpty: windowsJob?.scopeEmpty ?? groupGone,
        terminate: (settled) => {
          const deadline = Date.now() + TERMINATION_WAIT_MS;
          let finished = false;
          const finish = (confirmed: boolean) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadlineTimer);
            settled(confirmed);
          };
          const deadlineTimer = setTimeout(() => finish(false), TERMINATION_WAIT_MS);
          deadlineTimer.unref?.();
          if (windowsJob) { windowsJob.terminate(finish); return; }
          const confirm = async (delivered: boolean) => {
            if (finished) return;
            if (!delivered && Date.now() >= deadline) return finish(false);
            const physical = await owner.waitForPhysical(Math.max(0, deadline - Date.now()));
            if (!physical) return finish(false);
            if (physical.kind === 'spawn-failure') return finish(true);
            while (delivered && !groupGone() && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            finish(groupGone());
          };
          if (groupGone()) void confirm(true);
          else killProcessTree(posixChild!.pid, posixChild!, delivered => { void confirm(delivered); });
        },
      });

      let reportSent = false;
      const reportOnce = (report: CommandReport) => {
        if (reportSent) {
          void unlink(metaPath).catch(() => {});
          return;
        }
        reportSent = true;
        void deliverReport({ ...identity, report, metaPath });
      };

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
          terminalWait = owner.waitForRelease(TERMINATION_WAIT_MS).then(async released => {
            if (!released) await settle({
              code: owner.exit?.code ?? null,
              signal: owner.exit?.signal ?? null,
              timedOut,
              outputCapped,
            }, true);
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
      const capPoll = setInterval(() => {
        owner.checkScopeRelease();
        if (!settled) {
          try {
            const now = new Date();
            utimesSync(metaPath, now, now);
          } catch {
          }
        }
        if (!outputCapped) {
          try {
            outputCapped = statSync(logPath).size > BACKGROUND_COMMAND_LOG_CAP_BYTES;
          } catch {
          }
          if (outputCapped) deps.logger.warn?.(
            '[background-command] output log exceeded cap; killing process tree',
            { runId, logPath },
          );
        }
        if ((disposed || outputCapped || timedOut || terminalWait) && !terminationAttempt && Date.now() >= nextTerminationRetry) {
          void requestTermination();
        }
      }, 500);
      capPoll.unref?.();

      let settled = false;
      let notifySettled: ((exit: CompletedCommand) => void) | null = null;
      const settledWithinGrace = new Promise<CompletedCommand>((resolve) => {
        notifySettled = resolve;
      });
      const settle = async (exit: ObservedExit, treeUnconfirmed = false) => {
        if (settled) return;
        settled = true;
        entry.terminalRecorded = true;
        clearTimeout(timeoutTimer);
        if (entry.terminationDelivered) return;
        const tail = readTailFromFile(logPath);
        const preset = buildReport({
          runId,
          command,
          logPath,
          logTruncated: exit.outputCapped,
          durationMs: Date.now() - startedAt,
          exit: { ...exit, hostKilled, treeUnconfirmed },
          tail,
        });
        let staging: string | undefined;
        try {
          staging = stageExclusiveFileSync(metaPath, JSON.stringify({
            ...record,
            state: 'settled',
            report: preset,
          }), 0o600, '.bg-settle.tmp');
          if (!await renameWithYieldingRetry(staging, metaPath, () => !entry.terminationDelivered)) {
            await unlink(staging).catch(() => {});
            return;
          }
        } catch (error) {
          if (staging) void unlink(staging).catch(() => {});
          deps.logger.warn?.('[background-command] settled meta write failed', {
            runId, error: error instanceof Error ? error.message : String(error),
          });
        }
        const handoff = entry.terminationHandoff;
        if (handoff) await handoff;
        if (entry.terminationDelivered) return;
        if (!hostKilled && !handoff) notifySettled?.({ ...exit, tail, treeUnconfirmed, hostKilled });
        const grace = setTimeout(() => reportOnce(preset), SETTLE_READ_DELAY_MS);
        grace.unref?.();
      };

      const entry: NonNullable<ReturnType<typeof running.get>> = {
        ...record,
        metaPath,
        terminationDelivered: false,
        terminalRecorded: false,
        killTree: async () => {
          hostKilled = true;
          const [confirmed] = await Promise.all([requestTermination(), terminalWait]);
          return confirmed;
        },
        active: true,
      };
      running.set(runId, entry);
      void owner.ownershipReleased.then(() => {
        releaseSlot();
        endGovernance();
      });
      void owner.physicalCompletion.then((physical) => {
        if (physical.kind === 'exit') return;
        deps.logger.warn?.('[background-command] spawn error', { runId, error: physical.error.message });
        closeHostFd();
      });
      void owner.physicalCompletion.then(async (result) => {
        const exit = result.kind === 'exit'
          ? { code: result.code, signal: result.signal, timedOut, outputCapped }
          : { code: null, signal: null, timedOut, outputCapped, spawnError: result.error.message };
        if (result.kind === 'exit' && result.code !== 0 && !owner.treeConfirmed) void requestTermination();
        await owner.ownershipReleased;
        await settle({ ...exit, timedOut, outputCapped });
      });
      const graceMs = Math.min(
        Math.max(deps.startGraceMs ?? BACKGROUND_COMMAND_START_GRACE_MS, 0),
        30_000,
      );
      const outcome = await Promise.race([
        settledWithinGrace.then((exit) => ({ kind: 'exit' as const, exit })),
        new Promise<{ kind: 'grace' }>((resolve) => {
          const timer = setTimeout(() => resolve({ kind: 'grace' }), graceMs);
          timer.unref?.();
        }),
      ]);
      if (outcome.kind === 'exit') {
        try {
          writeFileSync(metaPath, JSON.stringify({ ...record, state: 'reported' }), 'utf8');
          reportSent = true;
        } catch {
          deps.logger.warn?.('[background-command] synchronous receipt flag write failed', { runId });
        }
        return {
          ok: true,
          runId,
          logPath,
          pid: child.pid,
          completed: outcome.exit,
        };
      }
      return { ok: true, runId, logPath, pid: child.pid };
    },

    runningCount(): number {
      return activeCommandCount();
    },

    ownedCount(): number {
      return running.size;
    },

    async ownsExecution(sessionId: string, runId: string, clearedAt: number | null): Promise<boolean> {
      const entry = running.get(runId);
      if (entry) return entry.sessionId === sessionId && entry.sessionClearedAt === clearedAt;
      if (!/^bg-[a-z0-9]+-[a-f0-9]{8}$/.test(runId)) return false;
      try {
        const meta = JSON.parse(await readFile(path.join(deps.resolveLogDir(), `${runId}.log.meta.json`), 'utf8'));
        return meta.runId === runId && meta.sessionId === sessionId && meta.sessionClearedAt === clearedAt
          && (meta.state === 'running' || meta.state === 'settled');
      } catch {
        return false;
      }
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
            active: entry.active,
          })),
        pendingReports: [...pendingReports.values(), ...(deps.pendingReportStatus?.() ?? [])],
      };
    },

    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      deps.closeReportInbox?.();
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
