import { currentWorktreeProbeSignal } from './worktreeProbeQueue.js';
import { startWorktreeProbeMetric } from './worktreeProbeDemand.js';
import { execFile, spawn, type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertGitDirectoryReady, currentOperationBudget, quarantineGitDirectory } from '../utils/operationBudget';

import { killProcessTree } from '../scheduler-host/proc-util';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { createLogger } from '../logger';
import { DEFAULT_GIT_MAX_BUFFER } from './gitOutputLimits';
import { MacGitProbeUncertainError, resolveMacGitProbe } from './macGitProbe.js';
import { isLowPriorityGitScope } from './gitPriority';
import {
  beginExecFileDiagnostic,
  execFileWithDiagnostics,
  type DiagnosticFailureLevel,
} from '../utils/execFileDiagnostics';
import {
  getGitAvailableEpoch,
  recordGitProcessObserved,
} from './gitAvailabilityState';
import { listWin32ProcessesNative } from '../utils/win32NativeProbe';
import { backgroundWorktreeCommand, isWorktreeProbe } from './worktreeProbeQueue.js';

export { getGitAvailableEpoch };

const log = createLogger('gitExec');
const EXIT_PIPE_QUIET_MS = 100;
const EXIT_PIPE_LIMIT_MS = 2_000;
export const GIT_OUTPUT_INCOMPLETE = 'ERR_GIT_OUTPUT_INCOMPLETE';

type GitScope = { assertCurrent(): void; bindCwd?: (directory: string) => string };
type GitAdmission = GitScope & { committedRead?: GitScope; readingResult?: boolean };
const worktreeAdmission = new AsyncLocalStorage<GitAdmission>();

export function withWorktreeGitAdmission<T>(
  assertCurrent: () => void, run: () => Promise<T>, bindCwd?: GitAdmission['bindCwd'], committedRead?: GitScope,
): Promise<T> {
  return worktreeAdmission.run({ assertCurrent, bindCwd, committedRead }, run);
}

export async function readCommittedGitResult<T>(read: (readOnly: boolean) => Promise<T>): Promise<T> {
  const admission = worktreeAdmission.getStore();
  const scope = admission?.committedRead;
  if (!admission || !scope) return read(false);
  scope.assertCurrent();
  let writable = true;
  try { admission.assertCurrent(); } catch { writable = false; }
  if (writable) {
    try {
      const result = await read(false);
      scope.assertCurrent();
      return result;
    } catch (error) {
      let stillWritable = true;
      try { admission.assertCurrent(); } catch { stillWritable = false; }
      if (stillWritable) throw error;
    }
  }
  scope.assertCurrent();
  const result = await worktreeAdmission.run({ ...scope, readingResult: true }, () => read(true));
  scope.assertCurrent();
  return result;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export class GitExecError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly cause?: NodeJS.ErrnoException;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly cleanupUnconfirmed: boolean;
  readonly developerToolsUnavailable: boolean;

  constructor(opts: {
    args: readonly string[];
    exitCode: number | null;
    stderr: string;
    stdout: string;
    cause?: NodeJS.ErrnoException;
    message?: string;
    timedOut?: boolean;
    aborted?: boolean;
    cleanupUnconfirmed?: boolean;
    developerToolsUnavailable?: boolean;
  }) {
    super(
      opts.message ?? `git ${opts.args.join(' ')} failed${
        opts.exitCode === null ? ' (spawn error)' : ` with exit code ${opts.exitCode}`
      }: ${opts.stderr.trim() || opts.cause?.message || '<no stderr>'}`,
    );
    this.name = 'GitExecError';
    this.args = opts.args;
    this.exitCode = opts.exitCode;
    this.stderr = opts.stderr;
    this.stdout = opts.stdout;
    this.cause = opts.cause;
    this.timedOut = opts.timedOut ?? false;
    this.aborted = opts.aborted ?? false;
    this.cleanupUnconfirmed = opts.cleanupUnconfirmed ?? false;
    this.developerToolsUnavailable = opts.developerToolsUnavailable ?? false;
  }
}

export interface GitExecOpts {
  settleAfterExit?: boolean;
  disableAutoMaintenance?: boolean;
  enableLongPaths?: boolean;
  disableFsMonitor?: boolean;
  reuseBuiltinFsMonitor?: boolean;
  repairSafeDirectory?: boolean;
  avoidMacGitInstallPrompt?: boolean;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  deadlineAtMs?: number;
  signal?: AbortSignal;
  assertBeforeSpawn?: () => void;
  onSpawn?: (pid: number) => void;
  onStderrLine?: (line: string) => void;
  maxBuffer?: number;
  lowPriority?: boolean;
  input?: string | Buffer;
  posixUmask?: number;
  spawnEnoentDiagnosticLevel?: DiagnosticFailureLevel;
}

function remainingDeadlineMs(deadlineAtMs: number | undefined, args: readonly string[]): number | undefined {
  if (deadlineAtMs === undefined) return undefined;
  const remaining = Math.ceil(deadlineAtMs - performance.now());
  if (remaining <= 0) {
    throw new GitExecError({
      args, exitCode: null, stdout: '', stderr: 'Git operation deadline exceeded', timedOut: true,
    });
  }
  return remaining;
}

async function discoverMacGit(
  args: readonly string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  opts: GitExecOpts,
  offset: number,
): ReturnType<typeof resolveMacGitProbe> {
  const remaining = remainingDeadlineMs(opts.deadlineAtMs, args) ?? opts.timeoutMs;
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = remaining && remaining > 0 ? setTimeout(() => {
    controller.abort(new GitExecError({
      args, exitCode: null, stdout: '', stderr: 'Git discovery deadline exceeded', timedOut: true,
    }));
  }, remaining) : undefined;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const selected = await Promise.race([cancelled, resolveMacGitProbe(cwd, env, signal, offset)]);
    signal.throwIfAborted();
    remainingDeadlineMs(opts.deadlineAtMs, args);
    return selected;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
const POSIX_KILL_GRACE_MS = 1_500;
const POSIX_GROUP_POLL_INTERVAL_MS = 100;
export const KILL_CLEANUP_BUDGET_MS = 3_000;
const WIN32_PS_QUERY_TIMEOUT_MS = 3_000;
const WIN32_SNAPSHOT_TIMEOUT_MS = 1_000;
const WIN32_DESCENDANT_POLL_INTERVAL_MS = 250;

interface Win32ProcRow {
  pid: number;
  ppid: number;
  created: string;
}

async function queryWin32ProcessTable(
  timeoutMs: number = WIN32_PS_QUERY_TIMEOUT_MS,
): Promise<Win32ProcRow[] | null> {
  const nativeRows = listWin32ProcessesNative({
    includeMemory: false,
    includeCommandLine: false,
    includeExecutablePath: false,
  });
  if (nativeRows !== null) {
    return nativeRows.map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      created: row.creationTimeTicks ?? '',
    }));
  }
  try {
    const { stdout } = await execFileWithDiagnostics({
      source: 'worktree.git.process-table',
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress',
      ],
      options: { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
      failureLevel: 'info',
    });
    const raw: unknown = JSON.parse(stdout);
    const rows = Array.isArray(raw) ? raw : [raw];
    return rows
      .map((r) => {
        const row = r as {
          ProcessId?: unknown;
          ParentProcessId?: unknown;
          CreationDate?: unknown;
        };
        return {
          pid: Number(row.ProcessId),
          ppid: Number(row.ParentProcessId),
          created: String(row.CreationDate ?? ''),
        };
      })
      .filter((r) => Number.isFinite(r.pid));
  } catch {
    return null;
  }
}

export async function isGitProcessTreeAlive(pid: number): Promise<boolean> {
  if (pid <= 0) return true;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }
  if (pidMayBeAliveForGit(pid)) return true;
  const rows = await queryWin32ProcessTable();
  if (!rows) return true;
  if (!rows.some((row) => row.pid === pid)) return true;
  const descendants = new Set([pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
    }
  }
  return descendants.size > 1;
}

function pidMayBeAliveForGit(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function execDetachedGit(
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void,
): ChildProcess {
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: true });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let done = false;
  const finish = (error: NodeJS.ErrnoException | null) => {
    if (done) return;
    done = true;
    callback(error, Buffer.concat(stdout).toString('utf8'), Buffer.concat(stderr).toString('utf8'));
  };
  for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
    let size = 0;
    stream?.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > (options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER)) {
        finish(Object.assign(new Error('Git output exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
        return;
      }
      chunks.push(chunk);
    });
  }
  child.once('error', finish);
  child.once('close', (code, signal) => {
    finish(code === 0 && signal === null ? null : Object.assign(
      new Error(`Git exited with ${signal ?? code}`),
      { code, signal },
    ) as unknown as NodeJS.ErrnoException);
  });
  return child;
}

async function execFileOnce(
  args: readonly string[],
  cwd?: string,
  opts?: GitExecOpts,
  isVersionProbe = false,
): Promise<GitExecResult> {
  const env = opts?.extraEnv ? { ...process.env, ...opts.extraEnv } : undefined;
  if (process.platform !== 'darwin' || !opts?.avoidMacGitInstallPrompt) {
    return execSelectedGit('git', args, cwd, env, opts, isVersionProbe);
  }
  let offset = 0;
  let developerToolsUnavailable = false;
  let attempted = false;
  const probeEnv = env ?? { ...process.env };
  const budget = opts.deadlineAtMs === undefined && opts.timeoutMs && opts.timeoutMs > 0
    ? { ...opts, deadlineAtMs: performance.now() + opts.timeoutMs } : opts;
  for (;;) {
    const selected = await discoverMacGit(args, cwd, probeEnv, budget, offset);
    if (!selected) {
      const cause = Object.assign(new Error(developerToolsUnavailable
        ? 'Apple Git requires macOS developer tools' : 'No executable Git on PATH'), { code: 'ENOENT' });
      if (!attempted && !developerToolsUnavailable) {
        const diagnostic = beginExecFileDiagnostic('worktree.git', {
          gitArgs: args, lowPriority: opts?.lowPriority ?? isLowPriorityGitScope(),
        });
        diagnostic.fail(cause, opts?.spawnEnoentDiagnosticLevel
          ? { failureLevel: opts.spawnEnoentDiagnosticLevel } : undefined);
      }
      throw new GitExecError({
        args, exitCode: null, stdout: '', stderr: '', developerToolsUnavailable,
        cause,
      });
    }
    offset = selected.next;
    if (!selected.file) {
      developerToolsUnavailable = true;
      continue;
    }
    attempted = true;
    try {
      return await execSelectedGit(selected.file, args, cwd, probeEnv, budget, isVersionProbe);
    } catch (error) {
      if (!(error instanceof MissingGitExecutable)) throw error;
    }
  }
}

class MissingGitExecutable extends GitExecError {}

function execSelectedGit(
  file: string,
  args: readonly string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  opts: GitExecOpts | undefined,
  isVersionProbe = false,
): Promise<GitExecResult> {
  const pending = new Promise<GitExecResult>((resolve, reject) => {
    opts?.signal?.throwIfAborted();
    opts?.assertBeforeSpawn?.();
    const remaining = remainingDeadlineMs(opts?.deadlineAtMs, args);
    const timeoutMs = remaining === undefined ? opts?.timeoutMs
      : Math.min(remaining, opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : remaining);
    const directProbe = process.platform === 'darwin' && opts?.avoidMacGitInstallPrompt && isWorktreeProbe();
    const lowPriority = directProbe || (opts?.lowPriority ?? isLowPriorityGitScope());
    const diagnostic = beginExecFileDiagnostic('worktree.git', { gitArgs: args, lowPriority });
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let reaper: ReturnType<typeof setTimeout> | undefined;
    let groupPoll: ReturnType<typeof setInterval> | undefined;
    let finishWatchdog: ReturnType<typeof setTimeout> | undefined;
    let stdioReleased = false;
    let onStdioReleased: (() => void) | undefined;
    let abortListener: (() => void) | undefined;
    let stopExitSettle: (() => void) | undefined;
    let finishAfterPipeError: ((cause: Error) => boolean) | undefined;
    let flushStderrTail: (() => void) | undefined;
    let settlingAfterExit = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (reaper !== undefined) clearTimeout(reaper);
      if (groupPoll !== undefined) clearInterval(groupPoll);
      if (finishWatchdog !== undefined) clearTimeout(finishWatchdog);
      if (abortListener) opts?.signal?.removeEventListener('abort', abortListener);
      stopExitSettle?.();
      fn();
    };

    const spawnOptions: ExecFileOptions & { detached: boolean } = {
      cwd,
      maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const rejectWithGitError = (error: GitExecError) =>
      settle(() => {
        if (error.exitCode === null) {
          const isSpawnEnoent =
            !error.timedOut &&
            !error.aborted &&
            error.cause?.code === 'ENOENT';
          diagnostic.fail(
            error.cause ?? error,
            isSpawnEnoent && opts?.spawnEnoentDiagnosticLevel
              ? { failureLevel: opts.spawnEnoentDiagnosticLevel }
              : undefined,
          );
        } else {
          recordGitProcessObserved();
          diagnostic.succeed();
        }
        reject(error);
      });
    const resolveWithResult = (result: GitExecResult) =>
      settle(() => {
        recordGitProcessObserved();
        diagnostic.succeed();
        resolve(result);
      });

    let child: ChildProcess;
    try {
      const bind = worktreeAdmission.getStore()?.bindCwd;
      if (bind && (cwd || !isVersionProbe)) {
        if (!cwd) throw new Error('Missing authorized Git directory');
        const bound = bind(cwd);
        const opened = statSync(bound, { bigint: true });
        const named = statSync(cwd, { bigint: true });
        if (!opened.isDirectory() || !opened.ino || named.dev !== opened.dev || named.ino !== opened.ino) {
          throw new Error('Git directory identity changed');
        }
        spawnOptions.cwd = bound;
      }
      const posixUmask = opts?.posixUmask;
      if (posixUmask !== undefined && (process.platform === 'win32'
        || !Number.isInteger(posixUmask) || posixUmask < 0 || posixUmask > 0o777)) {
        throw new Error('Invalid POSIX Git file creation mask');
      }
      const program = posixUmask === undefined ? file : '/bin/sh';
      const gitArgs = posixUmask === undefined
        ? [...args]
        : ['-c', 'umask "$1" && shift && exec git "$@"', 'cindy-git', posixUmask.toString(8), ...args];
      const { command, prefix } = isWorktreeProbe() && !directProbe
        ? backgroundWorktreeCommand(program)
        : { command: program, prefix: [] };
      child = (process.platform === 'win32' ? execFile : execDetachedGit)(
        command,
        [...prefix, ...gitArgs],
        spawnOptions,
        (err, stdout, stderr) => {
          if (timedOut) {
            stdioReleased = true;
            onStdioReleased?.();
            return;
          }
          const stdoutAny = stdout as unknown;
          const stderrAny = stderr as unknown;
          const stdoutStr =
            typeof stdoutAny === 'string'
              ? stdoutAny
              : Buffer.isBuffer(stdoutAny)
                ? stdoutAny.toString('utf8')
                : '';
          const stderrStr =
            typeof stderrAny === 'string'
              ? stderrAny
              : Buffer.isBuffer(stderrAny)
                ? stderrAny.toString('utf8')
                : '';
          if (err) {
            const errno = err as NodeJS.ErrnoException;
            const numericCode = (err as unknown as { code?: unknown }).code;
            const exitCode = typeof numericCode === 'number' ? numericCode : null;
            if (errno.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
              stdioReleased = process.platform === 'win32';
              queueMicrotask(() => startTreeCleanup((treeConfirmedGone) => new GitExecError({
                args, exitCode, stderr: stderrStr, stdout: '', cause: errno,
                cleanupUnconfirmed: !treeConfirmedGone,
              })));
              return;
            }
            const Failure = opts?.avoidMacGitInstallPrompt && command === file
              && errno.code === 'ENOENT' && child?.pid === undefined
              ? MissingGitExecutable : GitExecError;
            rejectWithGitError(
              new Failure({
                args,
                exitCode,
                stderr: stderrStr,
                stdout: stdoutStr,
                cause: errno,
              }),
            );
            return;
          }
          resolveWithResult({ stdout: stdoutStr, stderr: stderrStr });
        },
      );
      if (child.pid !== undefined) {
        child.once('close', startWorktreeProbeMetric(args.includes('rev-parse') ? 'rev-parse'
          : args.includes('worktree') && args.includes('list') ? 'worktree list'
            : args.includes('status') ? 'status' : 'git other'));
        if (lowPriority) {
          try {
            os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
          } catch {
          }
        }
        opts?.onSpawn?.(child.pid);
      }
      if (opts?.input !== undefined) {
        child.stdin?.once('error', () => undefined);
        child.stdin?.end(opts.input);
      }
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      rejectWithGitError(
        new GitExecError({
          args,
          exitCode: null,
          stderr: '',
          stdout: '',
          cause: cause as NodeJS.ErrnoException,
        }),
      );
      return;
    }

    const handleChildProcessError = (error: unknown, fromPipe = false) => {
      if (timedOut || settled) return;
      const cause = error instanceof Error ? error : new Error(String(error));
      if (fromPipe && finishAfterPipeError?.(cause)) return;
      const failure = new GitExecError({
        args,
        exitCode: null,
        stderr: '',
        stdout: '',
        cause: cause as NodeJS.ErrnoException,
      });
      startTreeCleanup((treeConfirmedGone) => new GitExecError({
        args, exitCode: null, stderr: failure.stderr, stdout: failure.stdout,
        cause: failure.cause, cleanupUnconfirmed: !treeConfirmedGone,
      }));
    };
    const handlePipeError = (error: Error) => handleChildProcessError(error, true);
    child.once('error', handleChildProcessError);
    child.stdout?.once('error', handlePipeError);
    child.stderr?.once('error', handlePipeError);

    if (opts?.idleTimeoutMs && opts.idleTimeoutMs > 0) {
      const idleMs = opts.idleTimeoutMs;
      let pending = '';
      const counters = new Map<string, { objects: number; bytes: number }>();
      const renew = () => {
        if (settled || timedOut || settlingAfterExit) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          startTreeCleanup((gone) => new GitExecError({
            args,
            exitCode: null,
            stdout: '',
            timedOut: true,
            cleanupUnconfirmed: !gone,
            stderr: `no Git progress for ${idleMs}ms; process tree ${gone ? 'terminated' : 'cleanup unconfirmed'}`,
          }));
        }, idleMs);
      };
      const onProgress = (chunk: Buffer | string) => {
        if (settled || timedOut) return;
        const records = (pending + chunk.toString()).split(/[\r\n]/);
        pending = records.pop()!.slice(-1024);
        for (const record of records) {
          const match = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Checking connectivity|Updating files|Checking out files):\s*(?:\d+%\s*\((\d+)\/\d+\)|(\d+))(?:,\s*([\d.]+)\s*(bytes|KiB|MiB|GiB))?/.exec(record.trim());
          if (!match) continue;
          const objects = Number(match[2] ?? match[3]);
          const units: Record<string, number> = { bytes: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };
          const bytes = Number(match[4] ?? 0) * (units[match[5]] ?? 1);
          const previous = counters.get(match[1]);
          if (!previous || objects > previous.objects || bytes > previous.bytes) {
            counters.set(match[1], {
              objects: Math.max(objects, previous?.objects ?? 0),
              bytes: Math.max(bytes, previous?.bytes ?? 0),
            });
            renew();
          }
        }
      };
      child.stderr?.on('data', onProgress);
      child.once('close', () => child.stderr?.removeListener('data', onProgress));
      renew();
    }

    if (opts?.onStderrLine && child.stderr) {
      const emitLine = opts.onStderrLine;
      let pendingStderr = '';
      const onStderrData = (chunk: Buffer | string) => {
        if (settled || timedOut) return;
        const lines = (pendingStderr + chunk.toString()).split(/[\r\n]/);
        pendingStderr = (lines.pop() ?? '').slice(-1024);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            emitLine(trimmed);
          } catch {
          }
        }
      };
      flushStderrTail = () => {
        child.stderr?.removeListener('data', onStderrData);
        const tail = pendingStderr.trim();
        pendingStderr = '';
        if (tail && !settled && !timedOut) {
          try {
            emitLine(tail);
          } catch {
          }
        }
      };
      child.stderr.on('data', onStderrData);
      child.prependOnceListener('close', flushStderrTail);
    }

    if (opts?.settleAfterExit) {
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      let waitForQuiet: (() => void) | undefined;
      const pipes = [child.stdout, child.stderr];
      const output = pipes.map((): Buffer[] => []);
      let outputTooLarge = false;
      const listeners = output.map((chunks) => {
        let size = 0;
        return (chunk: Buffer | string) => {
          if (settled || timedOut || outputTooLarge) return;
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          size += bytes.length;
          outputTooLarge = size > (spawnOptions.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER);
          if (!outputTooLarge) chunks.push(bytes);
          waitForQuiet?.();
        };
      });
      pipes.forEach((pipe, i) => pipe?.on('data', listeners[i]!));
      stopExitSettle = () => {
        clearTimeout(quietTimer);
        pipes.forEach((pipe, i) => pipe?.removeListener('data', listeners[i]!));
        output.forEach((chunks) => { chunks.length = 0; });
      };
      child.once('exit', (code, signal) => {
        if (settled || timedOut || signal !== null) return;
        settlingAfterExit = true;
        clearTimeout(timer);
        clearTimeout(idleTimer);
        const hasUnreadOutput = () => pipes.some((pipe) => pipe && (pipe.readableLength > 0 || pipe.isPaused()));
        const complete = (incomplete: boolean, pipeError?: Error): boolean => {
          if (settled || timedOut || outputTooLarge) return false;
          if (!incomplete) flushStderrTail?.();
          if (settled || timedOut) return false;
          const stdout = Buffer.concat(output[0]!).toString('utf8');
          const stderr = Buffer.concat(output[1]!).toString('utf8');
          if (!incomplete && code === 0 && signal === null) {
            resolveWithResult({ stdout, stderr });
          } else {
            const message = incomplete ? `Git exited with ${signal ?? code}, but its output could not be fully read` : undefined;
            rejectWithGitError(new GitExecError({
              args, exitCode: code, stdout, stderr, message,
              cause: Object.assign(new Error(message ?? `Git exited with ${signal ?? code}`, { cause: pipeError }),
                { code: incomplete ? GIT_OUTPUT_INCOMPLETE : code, signal }) as unknown as NodeJS.ErrnoException,
            }));
          }
          return true;
        };
        if (code !== null && signal === null) finishAfterPipeError = (cause) => complete(true, cause);
        waitForQuiet = () => {
          clearTimeout(quietTimer);
          const scheduled = setTimeout(() => setImmediate(() => {
            if (scheduled === quietTimer && !hasUnreadOutput()) complete(false);
          }), EXIT_PIPE_QUIET_MS);
          quietTimer = scheduled;
        };
        timer = setTimeout(() => setImmediate(() => complete(hasUnreadOutput())), EXIT_PIPE_LIMIT_MS);
        waitForQuiet();
      });
    }

    function startTreeCleanup(
      createFailure: (treeConfirmedGone: boolean) => GitExecError,
    ): void {
      if (timedOut || settled) return;
      timedOut = true;
      const finishCleanup = (treeConfirmedGone: boolean) =>
        rejectWithGitError(createFailure(treeConfirmedGone));
      finishWatchdog = setTimeout(() => finishCleanup(false), KILL_CLEANUP_BUDGET_MS);
      finishWatchdog.unref?.();
      if (process.platform === 'win32') {
        void (async () => {
          const rootPid = child.pid;
          const preKillTable =
            rootPid != null ? await queryWin32ProcessTable(WIN32_SNAPSHOT_TIMEOUT_MS) : null;
          if (preKillTable === null || rootPid == null) {
            killProcessTree(child.pid, child, () => {
              if (settled) return;
              if (stdioReleased) finishCleanup(false);
              else onStdioReleased = () => finishCleanup(false);
            });
            return;
          }
          const trackedKeys = new Set<string>();
          const knownPids = new Set<number>([rootPid]);
          const absorb = (t: Win32ProcRow[]) => {
            const rootRow = t.find((r) => r.pid === rootPid);
            if (rootRow) trackedKeys.add(`${rootRow.pid}:${rootRow.created}`);
            let grew = true;
            while (grew) {
              grew = false;
              for (const row of t) {
                const key = `${row.pid}:${row.created}`;
                if (knownPids.has(row.ppid) && !trackedKeys.has(key)) {
                  trackedKeys.add(key);
                  knownPids.add(row.pid);
                  grew = true;
                }
              }
            }
          };
          const treePresent = (t: Win32ProcRow[]): boolean => {
            const present = new Set(t.map((r) => `${r.pid}:${r.created}`));
            for (const key of trackedKeys) if (present.has(key)) return true;
            return false;
          };
          absorb(preKillTable);
          const settleWhenStdioAlsoReleased = () => {
            if (stdioReleased) finishCleanup(true);
            else onStdioReleased = () => finishCleanup(true);
          };
          killProcessTree(child.pid, child, () => {
            if (settled) return;
            const pollOnce = () => {
              void queryWin32ProcessTable().then((t) => {
                if (settled) return;
                if (t !== null) {
                  absorb(t);
                  if (!treePresent(t)) {
                    settleWhenStdioAlsoReleased();
                    return;
                  }
                }
                groupPoll = setTimeout(pollOnce, WIN32_DESCENDANT_POLL_INTERVAL_MS);
                groupPoll.unref?.();
              });
            };
            pollOnce();
          });
        })();
        return;
      }
      const groupEmpty = (): boolean => {
        if (child.pid == null) return true;
        try {
          process.kill(-child.pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      };
      if (!groupEmpty()) {
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
          }
        }
      }
      if (groupEmpty()) {
        finishCleanup(true);
        return;
      }
      groupPoll = setInterval(() => {
        if (groupEmpty()) finishCleanup(true);
      }, POSIX_GROUP_POLL_INTERVAL_MS);
      groupPoll.unref?.();
      reaper = setTimeout(() => {
        killProcessTree(child.pid, child, () => {
          if (groupEmpty()) finishCleanup(true);
        });
      }, POSIX_KILL_GRACE_MS);
      reaper.unref?.();
    }

    abortListener = () => startTreeCleanup((treeConfirmedGone) => new GitExecError({
      args, exitCode: null, stdout: '',
      stderr: treeConfirmedGone ? 'cancelled; process tree terminated' : 'cancelled; process tree cleanup unconfirmed',
      aborted: true, cleanupUnconfirmed: !treeConfirmedGone,
    }));
    if (!settled) {
      opts?.signal?.addEventListener('abort', abortListener, { once: true });
      if (opts?.signal?.aborted) abortListener();
    }
    if (!settled && timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        startTreeCleanup((treeConfirmedGone) =>
          new GitExecError({
            args,
            exitCode: null,
            stderr: treeConfirmedGone
              ? `timed out after ${timeoutMs}ms; process tree terminated`
              : `timed out after ${timeoutMs}ms; process tree cleanup unconfirmed`,
            stdout: '',
            timedOut: true,
            cleanupUnconfirmed: !treeConfirmedGone,
          }),
        );
      }, timeoutMs);
    }
  });
  return currentOperationBudget()?.track(pending) ?? pending;
}

function extractDubiousPath(stderr: string): string | null {
  const quoted = stderr.match(/dubious ownership in repository at ['"]([^'"]+)['"]/i);
  if (quoted) return quoted[1];
  const bare = stderr.match(/dubious ownership in repository at\s+(\S+)/i);
  if (bare) return bare[1];
  return null;
}

export function globalSafeDirectoryLockPath(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `cindy-git-safe-directory-${uid}.lock`);
}

export function normalizeSafeDirectorySpelling(p: string): string {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

export function safeDirectorySpellings(p: string): string[] {
  const normalized = normalizeSafeDirectorySpelling(p);
  return normalized === p ? [p] : [normalized, p];
}

type SafeDirectoryGitOpts = Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'avoidMacGitInstallPrompt'>;

async function readGlobalSafeDirectories(opts?: SafeDirectoryGitOpts): Promise<string[]> {
  try {
    const { stdout } = await execFileOnce(['config', '--global', '--get-all', 'safe.directory'], undefined, opts);
    return stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  } catch (err) {
    if (err instanceof GitExecError && err.exitCode === 1) return [];
    throw err;
  }
}

async function ensureGlobalSafeDirectory(targetPath: string, opts?: SafeDirectoryGitOpts): Promise<void> {
  const configArgs = ['config', '--global', 'safe.directory'];
  const remaining = remainingDeadlineMs(opts?.deadlineAtMs, configArgs);
  await withCrossProcessLock(
    globalSafeDirectoryLockPath(),
    { label: 'git-safe-directory', waitMs: Math.min(1_000, remaining ?? 1_000) },
    async (status) => {
      opts?.signal?.throwIfAborted();
      remainingDeadlineMs(opts?.deadlineAtMs, configArgs);
      if (!status.held) {
        throw new Error('could not acquire the global safe.directory lock');
      }
      const normalized = normalizeSafeDirectorySpelling(targetPath);
      if ((await readGlobalSafeDirectories(opts)).some((p) => p === normalized)) return;
      await execFileOnce(['config', '--global', '--add', 'safe.directory', normalized], undefined, opts);
    },
  );
}

export async function gitExec(
  args: readonly string[],
  cwd?: string,
  opts?: GitExecOpts,
): Promise<GitExecResult> {
  const probeSignal = currentWorktreeProbeSignal();
  if (probeSignal) {
    opts = { ...opts, signal: opts?.signal ? AbortSignal.any([opts.signal, probeSignal]) : probeSignal };
  }
  const admission = worktreeAdmission.getStore();
  const assertCurrent = admission?.assertCurrent;
  if (assertCurrent) {
    const assertBeforeSpawn = opts?.assertBeforeSpawn;
    opts = {
      ...opts,
      assertBeforeSpawn: () => { assertBeforeSpawn?.(); assertCurrent(); },
      repairSafeDirectory: false,
      disableAutoMaintenance: true,
      ...(admission?.readingResult && { disableFsMonitor: true, reuseBuiltinFsMonitor: false }),
      extraEnv: { ...opts?.extraEnv, ...(admission?.readingResult && { GIT_OPTIONAL_LOCKS: '0' }), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    };
  }
  const operation = currentOperationBudget();
  operation?.check();
  if (operation) {
    if (cwd) assertGitDirectoryReady(cwd);
    opts = {
      ...opts,
      signal: opts?.signal ? AbortSignal.any([opts.signal, operation.signal]) : operation.signal,
      deadlineAtMs: Math.min(opts?.deadlineAtMs ?? Infinity, operation.deadlineAtMs),
    };
  }
  const isVersionProbe = !cwd && args.length === 1 && args[0] === '--version';
  const prefixArgs: string[] = [];
  if (opts?.disableAutoMaintenance) {
    prefixArgs.push('-c', 'gc.auto=0', '-c', 'maintenance.auto=false');
  }
  if (opts?.enableLongPaths && process.platform === 'win32') {
    prefixArgs.push('-c', 'core.longpaths=true');
  }
  if (opts?.disableFsMonitor) {
    prefixArgs.push('-c', 'core.fsmonitor=', '-c', 'core.useBuiltinFSMonitor=false');
  } else if (opts?.reuseBuiltinFsMonitor) {
    prefixArgs.push('-c', 'core.fsmonitor=true');
  }
  const command = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
  const execute = () => execFileOnce(command, cwd, opts, isVersionProbe);
  try {
    return await execute();
  } catch (err) {
    if (!(err instanceof GitExecError)) throw err;
    if (operation && cwd && err.cleanupUnconfirmed) quarantineGitDirectory(cwd);
    if (err.cause?.code === 'ENOENT' || err.cause?.code === GIT_OUTPUT_INCOMPLETE) throw err;

    if (opts?.repairSafeDirectory !== false && /dubious ownership/i.test(err.stderr)) {
      const dubiousPath = extractDubiousPath(err.stderr) ?? cwd;
      if (dubiousPath) {
        try {
          await ensureGlobalSafeDirectory(dubiousPath, {
            timeoutMs: opts?.timeoutMs, deadlineAtMs: opts?.deadlineAtMs, signal: opts?.signal,
            avoidMacGitInstallPrompt: opts?.avoidMacGitInstallPrompt,
          });
          return await execute();
        } catch (cause) {
          if (operation && cwd && cause instanceof GitExecError && cause.cleanupUnconfirmed) quarantineGitDirectory(cwd);
          log.warn(
            `gitExec auto safe.directory add failed for ${dubiousPath}:`,
            cause instanceof Error ? cause.message : String(cause),
          );
          opts?.signal?.throwIfAborted();
          if (cause instanceof MacGitProbeUncertainError) throw cause;
          if (cause instanceof GitExecError && (cause.timedOut || cause.aborted)) throw cause;
          throw err;
        }
      }
    }
    throw err;
  }
}
