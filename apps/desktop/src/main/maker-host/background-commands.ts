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
import { ownChildProcess } from '../utils/process-observation.js';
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
const REPORT_RETRY_DELAY_MS = 60_000;
const REPORT_RETRY_MAX_DELAY_MS = 300_000;
const LOG_RETENTION_DAYS = 14;
const SETTLE_READ_DELAY_MS = 200;
export const BACKGROUND_COMMAND_START_GRACE_MS = 3_000;

export interface BackgroundCommandStartInput {
  sessionId: string;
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
      file = existsSync(pwsh) ? pwsh : 'powershell.exe';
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

export type BackgroundCommandStartResult =
  | {
      ok: true;
      runId: string;
      logPath: string;
      pid: number | undefined;
      completed?: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
        tail: string;
      };
    }
  | {
      ok: false;
      errorCode: 'INVALID_ARGS' | 'TOO_MANY_RUNS' | 'SPAWN_FAILED' | 'LOG_FAILED' | 'DISPOSED' | 'DESKTOP_INPUT_BLOCKED';
      message: string;
    };

export type BackgroundCommandReportRequest = SchedulerQueuedPromptRequest & {
  onSnapshotPersisted?: () => void;
  onAcceptedCommit?: () => void;
};

export interface BackgroundCommandServiceDeps {
  enqueueReport: (
    req: BackgroundCommandReportRequest,
  ) => Promise<{ clientId: string } | { duplicate: true } | { retry: true }>;
  resolveLogDir: () => string;
  reportRetryDelayMs?: number;
  reportRetryMaxDelayMs?: number;
  reconcileRecheckDelayMs?: number;
  startGraceMs?: number;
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
    startedAt: number;
    logPath: string;
    metaPath: string | null;
    terminationDelivered: boolean;
    terminationHandoff?: Promise<void>;
    timeoutTimer: NodeJS.Timeout;
    groupPoll: NodeJS.Timeout | null;
    killTree: () => Promise<boolean>;
    capPoll: NodeJS.Timeout;
    active: boolean;
  }>();
  const disposalRetries = new Map(running);
  const activeCommandCount = (): number => {
    let n = 0;
    for (const entry of running.values()) if (entry.active) n += 1;
    return n;
  };
  const pendingReports = new Map<string, BackgroundCommandPendingReport>();
  const activeDeliveryTouches = new Set<() => void>();
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let orphanPoll: NodeJS.Timeout | null = null;

  function pruneOldLogs(): void {
    const logDir = deps.resolveLogDir();
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    void readdir(logDir)
      .then((entries) => {
        for (const entry of entries) {
          if (!entry.startsWith('bg-') || !entry.endsWith('.log')) continue;
          const full = path.join(logDir, entry);
          stat(full)
            .then((info) => {
              if (info.mtimeMs < cutoff) return unlink(full);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  const orphanLogSizes = new Map<string, number>();
  function truncateOrphanLogs(): void {
    const logDir = deps.resolveLogDir();
    const owned = new Set<string>();
    for (const entry of running.values()) owned.add(entry.logPath);
    void readdir(logDir)
      .then((entries) => {
        for (const entry of entries) {
          if (!entry.startsWith('bg-') || !entry.endsWith('.log')) continue;
          const full = path.join(logDir, entry);
          if (owned.has(full)) continue;
          stat(full)
            .then((info) => {
              const last = orphanLogSizes.get(full);
              orphanLogSizes.set(full, info.size);
              if (last === undefined) return;
              if (info.size > last) return;
              if (info.size <= BACKGROUND_COMMAND_LOG_CAP_BYTES) return;
              return truncate(full, BACKGROUND_COMMAND_LOG_CAP_BYTES);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  function buildReport(input: {
    command: string;
    logPath: string;
    logTruncated: boolean;
    durationMs: number;
    exit: {
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      spawnError?: string;
      hostTerminated?: boolean;
      hostKilled?: boolean;
      treeUnconfirmed?: boolean;
    };
    tail: string;
  }): { text: string; persistedContent: string } {
    const seconds = Math.max(0, Math.round(input.durationMs / 1000));
    const duration =
      seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    const status = input.exit.hostTerminated
      ? '宿主失去观察（应用退出/重启/崩溃），结果未知——命令可能仍在运行、已完成或已终止'
      : input.exit.hostKilled
        ? `被宿主终止（${
            input.exit.signal
              ? `信号 ${input.exit.signal}`
              : input.exit.code !== null
                ? `exit ${input.exit.code}`
                : '结果确定'
          }）——切账号/作废时宿主主动结束，非命令自身失败`
        : input.exit.spawnError
        ? `启动失败（${input.exit.spawnError}）`
        : input.exit.timedOut
          ? `超过时限（${input.exit.code !== null ? `exit ${input.exit.code}` : `信号 ${input.exit.signal ?? 'unknown'}`}；若命令有副作用请先核实）`
          : input.exit.code !== null
            ? `exit ${input.exit.code}`
            : `被信号终止（${input.exit.signal ?? 'unknown'}）`;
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
      input.exit.code !== null;
    const logLine = input.logTruncated
      ? `输出超过 ${BACKGROUND_COMMAND_LOG_CAP_BYTES} 字节上限，${input.exit.hostTerminated || input.exit.treeUnconfirmed ? '已请求终止，进程树终止未确认' : '进程树已被终止'}。日志文件（终止前的记录）：${input.logPath}`
      : `完整日志：${input.logPath}`;
    const intro = input.exit.hostTerminated
      ? `〔后台命令观察中断〕宿主退出/重启/崩溃，不再观察这条命令：它可能仍在运行、可能已完成、也可能已终止。不要凭空重跑；先核实副作用（读日志尾部、查进程或产物），确认已停止且未完成才重新启动。`
      : `〔后台命令完成〕这条消息由宿主在后台命令结束时自动发来，不是用户输入。`;
    const text =
      `${intro}\n` +
      `命令：${head}\n状态：${status}\n耗时：${duration}\n` +
      (input.tail.trim() ? `日志尾部：\n---\n${input.tail}\n---\n` : '') +
      `${logLine}\n` +
      (input.exit.treeUnconfirmed ? '资源状态：进程树终止未确认。\n' : '') +
      (plainExit
        ? `请以日志尾部判断成败：exit ${input.exit.code} 只说明进程怎么结束——0 也可能带着错误走完，非 0 也可能是预期结果。\n`
        : '') +
      `请根据结果继续推进任务；不需要用户决策时向用户简短汇报即可。`;
    return {
      text,
      persistedContent: `${input.exit.hostTerminated ? '后台命令观察中断' : '后台命令完成'} · ${status} · ${duration} · ${digest} · ${shortHead}`,
    };
  }

  function deliverReport(params: {
    sessionId: string;
    runId: string;
    command: string;
    logPath: string;
    logTruncated: boolean;
    durationMs: number;
    tail?: string;
    exit: {
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      spawnError?: string;
      hostTerminated?: boolean;
    };
    preset?: { text: string; persistedContent: string };
    metaPath?: string;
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
    const releaseReceipt = (): void => {
      if (receiptReleased) return;
      receiptReleased = true;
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
      attempts += 1;
      const { text, persistedContent } = params.preset ?? buildReport({ ...params, tail: params.tail ?? '' });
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
        result = await deps.enqueueReport({
          sessionId: params.sessionId,
          text,
          persistedContent,
          inheritTargetPlanMode: true,
          origin: {
            kind: 'scheduler',
            scheduleId: `bgcmd:${params.runId}`,
            scheduleName: '后台命令',
          },
          onAccepted: () => {},
          onDiscarded: () => {
            releaseReceipt();
          },
          onSnapshotPersisted: releaseReceipt,
          onAcceptedCommit: releaseReceipt,
        });
      } catch (error) {
        stopMetaTouch();
        setPending('failed');
        deps.logger.warn?.('[background-command] report delivery failed', {
          runId: params.runId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (result && 'retry' in result) {
        setPending('retrying');
        const base = deps.reportRetryDelayMs ?? REPORT_RETRY_DELAY_MS;
        const cap = deps.reportRetryMaxDelayMs ?? REPORT_RETRY_MAX_DELAY_MS;
        const delay = Math.min(base * 2 ** (attempts - 1), cap);
        if (attempts === 1) {
          deps.logger.warn?.(
            '[background-command] report delivery retrying: session queue did not accept (busy or paused)',
            { runId: params.runId, sessionId: params.sessionId, attempts, nextDelayMs: delay },
          );
        }
        const timer = setTimeout(() => void attempt(), delay);
        timer.unref?.();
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
      } else {
      }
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
            }
          }),
        );
        if (deferred.length === 0) return;
        const recheck = setTimeout(() => {
          for (const item of deferred) {
            void (async () => {
              let info: Awaited<ReturnType<typeof stat>>;
              try {
                info = await stat(item.full);
              } catch {
                return;
              }
              if (info.mtimeMs > item.seenMtimeMs) return;
              await reconcileOne(item.full, Date.now());
            })().catch(() => {});
          }
        }, deps.reconcileRecheckDelayMs ?? BACKGROUND_COMMAND_RECONCILE_RECHECK_MS);
        recheck.unref?.();
      })
      .catch(() => {});
  }

  async function reconcileOne(full: string, now: number): Promise<void> {
    let meta: {
      sessionId?: string;
      command?: string;
      runId?: string;
      logPath?: string;
      startedAt?: number;
      state?: string;
      report?: { text?: string; persistedContent?: string };
    };
    try {
      meta = JSON.parse(await readFile(full, 'utf8'));
    } catch {
      meta = {};
    }
    if (!meta.sessionId || !meta.command || !meta.runId || !meta.logPath) {
      return void unlink(full).catch(() => {});
    }
    const durationMs = Math.max(0, now - (meta.startedAt ?? now));
    const preset:
      | { text: string; persistedContent: string }
      | undefined =
      meta.state === 'settled' && meta.report?.text && meta.report?.persistedContent
        ? { text: meta.report.text, persistedContent: meta.report.persistedContent }
        : undefined;
    const observationReport =
      preset ??
      buildReport({
        command: meta.command,
        logPath: meta.logPath,
        logTruncated: false,
        durationMs,
        exit: { code: null, signal: null, timedOut: false, hostTerminated: true },
        tail: readTailFromFile(meta.logPath),
      });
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
      logPath: meta.logPath,
      logTruncated: false,
      durationMs,
      exit: { code: null, signal: null, timedOut: false },
      tail: '',
      preset: observationReport,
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
      const closeHostFd = (): void => {
        try {
          closeSync(logFd);
        } catch {
        }
      };

      let child: ChildProcess;
      try {
        child = spawn(invocation.file, invocation.args, {
          cwd: input.cwd,
          windowsHide: true,
          stdio: ['ignore', logFd, logFd],
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
            PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
          },
        });
      } catch (error) {
        closeHostFd();
        return {
          ok: false,
          errorCode: 'SPAWN_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      const owner = ownChildProcess(child, {
        requireTreeConfirmation: true,
        terminate: (settled) => {
          const deadline = Date.now() + TERMINATION_WAIT_MS;
          const confirm = async (delivered: boolean) => {
            if (!delivered && Date.now() >= deadline) return settled(false);
            const physical = await owner.waitForPhysical(Math.max(0, deadline - Date.now()));
            if (!physical) return settled(false);
            if (physical.kind === 'spawn-failure') return settled(true);
            if (process.platform === 'win32') return settled(delivered);
            // Signal delivery is not proof that the process group disappeared.
            while (delivered && !groupGone() && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            settled(groupGone());
          };
          if (groupGone()) void confirm(true);
          else killProcessTree(child.pid, child, delivered => { void confirm(delivered); });
        },
      });
      child.once('spawn', closeHostFd);

      const durationMs = () => Date.now() - startedAt;
      let reportSent = false;
      const readLogTail = (): string => readTailFromFile(logPath);
      const reportOnce = (exit: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        spawnError?: string;
      }, preset?: { text: string; persistedContent: string }) => {
        if (reportSent) {
          void unlink(metaPath).catch(() => {});
          return;
        }
        reportSent = true;
        void deliverReport({
          sessionId: input.sessionId,
          runId,
          command,
          logPath,
          logTruncated: outputCapped,
          durationMs: durationMs(),
          exit,
          tail: readLogTail(),
          preset,
          metaPath,
        });
      };

      let groupPoll: NodeJS.Timeout | null = null;
      const releaseSlot = () => {
        const entry = running.get(runId);
        if (entry) entry.active = false;
      };
      const endGovernance = () => {
        if (!running.has(runId)) return;
        running.delete(runId);
        clearTimeout(timeoutTimer);
        if (groupPoll) clearInterval(groupPoll);
        clearInterval(capPoll);
      };
      const groupGone = (): boolean => {
        if (process.platform === 'win32' || !child.pid) return false;
        try {
          process.kill(-child.pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      };
      if (process.platform !== 'win32' && child.pid) {
        const checkGroupGone = () => {
          if (owner.exit && groupGone()) owner.confirmTree();
        };
        const firstCheck = setTimeout(checkGroupGone, 1_000);
        firstCheck.unref?.();
        groupPoll = setInterval(checkGroupGone, 30_000);
        groupPoll.unref?.();
      }
      let timedOut = false;
      let hostKilled = false;
      let terminationRequested = false;
      const requestTermination = async () => {
        terminationRequested = true;
        owner.boundCompletion(TERMINATION_WAIT_MS, () => {});
        const confirmed = await owner.terminate(TERMINATION_WAIT_MS);
        if (!confirmed) deps.logger.warn?.('[background-command] process tree termination unconfirmed', { runId });
        return confirmed;
      };
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        const childAlive =
          typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string';
        requestTermination();
        deps.logger.warn?.(
          childAlive
            ? '[background-command] requested process tree termination after hard cap'
            : process.platform === 'win32'
              ? '[background-command] hard cap reached after command exit; detached descendants are not tracked'
              : '[background-command] hard cap reached after command exit; requested remaining process group termination',
          { runId, platform: process.platform },
        );
      }, timeoutMs);
      timeoutTimer.unref?.();

      let outputCapped = false;
      const capPoll = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(metaPath, now, now);
        } catch {
        }
        if (outputCapped || timedOut) {
          if (!disposed && (process.platform !== 'win32' || !owner.exit)) void requestTermination();
          return;
        }
        try {
          if (statSync(logPath).size <= BACKGROUND_COMMAND_LOG_CAP_BYTES) return;
        } catch {
          return;
        }
        outputCapped = true;
        deps.logger.warn?.(
          '[background-command] output log exceeded cap; killing process tree',
          { runId, logPath },
        );
        requestTermination();
      }, 500);
      capPoll.unref?.();

      let settled = false;
      let notifySettled:
        | ((exit: {
            code: number | null;
            signal: NodeJS.Signals | null;
            timedOut: boolean;
            outputCapped: boolean;
            spawnError?: string;
            tail: string;
          }) => void)
        | null = null;
      const settledWithinGrace = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
        tail: string;
      }>((resolve) => {
        notifySettled = resolve;
      });
      const settle = async (exit: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
      }) => {
        if (settled) return;
        settled = true;
        if (entry.terminationDelivered) return;
        const treeUnconfirmed = terminationRequested && !owner.treeConfirmed;
        const tail = readLogTail();
        const preset = buildReport({
          command,
          logPath,
          logTruncated: exit.outputCapped,
          durationMs: Date.now() - startedAt,
          exit: { ...exit, hostKilled: hostKilled && owner.treeConfirmed, treeUnconfirmed },
          tail,
        });
        try {
          writeFileSync(
            metaPath,
            JSON.stringify({
              sessionId: input.sessionId,
              command,
              runId,
              logPath,
              startedAt,
              state: 'settled',
              report: preset,
            }),
            'utf8',
          );
        } catch {
          deps.logger.warn?.('[background-command] settled meta write failed', { runId });
        }
        // Persist the actual observation before waiting for a shutdown report's
        // handoff. Only a successful handoff may suppress the completion report.
        const handoff = entry.terminationHandoff;
        if (handoff) await handoff;
        if (entry.terminationDelivered) return;
        if (!hostKilled && !handoff) notifySettled?.({ ...exit, tail });
        const grace = setTimeout(() => reportOnce(exit, preset), SETTLE_READ_DELAY_MS);
        grace.unref?.();
      };

      const metaPath = `${logPath}.meta.json`;
      try {
        writeFileSync(
          metaPath,
          JSON.stringify({
            sessionId: input.sessionId,
            command,
            runId,
            logPath,
            startedAt,
            state: 'running',
          }),
          'utf8',
        );
      } catch {
        deps.logger.warn?.('[background-command] meta sidecar write failed', { runId });
      }
      const entry: NonNullable<ReturnType<typeof running.get>> = {
        runId,
        sessionId: input.sessionId,
        command,
        startedAt,
        logPath,
        metaPath,
        terminationDelivered: false,
        timeoutTimer,
        groupPoll,
        capPoll,
        killTree: async () => {
          hostKilled = true;
          const [confirmed] = await Promise.all([requestTermination(), owner.completion]);
          return confirmed;
        },
        active: true,
      };
      running.set(runId, entry);
      void owner.ownershipReleased.then(endGovernance);
      void owner.physicalCompletion.then((physical) => {
        if (physical.kind === 'exit') {
          releaseSlot();
          // Windows has no process-group probe. Retire a naturally exited root,
          // but do not treat exit alone as confirmation of a requested tree kill.
          if (process.platform === 'win32' && !terminationRequested) owner.confirmTree();
          return;
        }
        deps.logger.warn?.('[background-command] spawn error', { runId, error: physical.error.message });
        closeHostFd();
      });
      void owner.physicalCompletion.then(async (result) => {
        const exit = result.kind === 'exit'
          ? { code: result.code, signal: result.signal, timedOut, outputCapped }
          : { code: null, signal: null, timedOut, outputCapped, spawnError: result.error.message };
        // Disposal has no synchronous receipt; allow its bounded confirmation
        // attempt to settle before describing the resource status in the report.
        if (hostKilled) await owner.waitForRelease(TERMINATION_WAIT_MS);
        await settle(exit);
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
        reportSent = true;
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

    getStatusSnapshot(): BackgroundCommandStatusSnapshot {
      const now = Date.now();
      for (const [key, value] of pendingReports) {
        if (value.state !== 'retrying' && now - value.sinceMs > 2 * 3600_000) pendingReports.delete(key);
      }
      return {
        entries: [...running.values()]
          .filter((entry) => entry.active || pendingReports.has(entry.runId))
          .map((entry) => ({
            runId: entry.runId,
            sessionId: entry.sessionId,
            commandPreview: entry.command.length > 120 ? `${entry.command.slice(0, 120)}…` : entry.command,
            startedAt: entry.startedAt,
            logPath: entry.logPath,
            active: entry.active,
          })),
        pendingReports: [...pendingReports.values()],
      };
    },

    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      if (orphanPoll) clearInterval(orphanPoll);
      for (const stop of [...activeDeliveryTouches]) stop();
      for (const [runId, entry] of running) {
        clearTimeout(entry.timeoutTimer);
        if (entry.groupPoll) clearInterval(entry.groupPoll);
        clearInterval(entry.capPoll);
        entry.active = false;
        disposalRetries.set(runId, entry);
      }
      running.clear();
      const draining = [...disposalRetries].map(async ([runId, entry]) => {
        if (await entry.killTree()) disposalRetries.delete(runId);
      });
      disposal = Promise.allSettled(draining).then(() => {
        if (disposalRetries.size) disposal = undefined;
      });
      return disposal;
    },

    async flushTerminationReports(): Promise<void> {
      if (disposed) return;
      const pending = [...running.values()].filter(
        (entry) => entry.active && !entry.terminationDelivered && !entry.terminationHandoff,
      );
      await Promise.allSettled(
        pending.map((entry) => entry.terminationHandoff = (async () => {
          const { text, persistedContent } = buildReport({
            command: entry.command,
            logPath: entry.logPath,
            logTruncated: false,
            durationMs: Math.max(0, Date.now() - entry.startedAt),
            exit: { code: null, signal: null, timedOut: false, hostTerminated: true },
            tail: readTailFromFile(entry.logPath),
          });
          const deadline = Date.now() + BACKGROUND_COMMAND_FLUSH_BUDGET_MS;
          let persisted: (() => void) | undefined;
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
              result = await deps.enqueueReport({
                sessionId: entry.sessionId,
                text,
                persistedContent,
                inheritTargetPlanMode: true,
                origin: {
                  kind: 'scheduler',
                  scheduleId: `bgcmd:${entry.runId}`,
                  scheduleName: '后台命令',
                },
                onAccepted: () => {},
                onSnapshotPersisted: persisted,
                onAcceptedCommit: persisted,
              });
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
