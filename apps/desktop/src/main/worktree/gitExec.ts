import { execFile, spawn, type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync, type Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  currentOperationBudget,
  ensureGitDirectoryReady,
  type GitDirectoryQuarantineToken,
  quarantineGitDirectory,
} from '../utils/operationBudget';

import { killProcessTree } from '../scheduler-host/proc-util';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { createLogger } from '../logger';
import { DEFAULT_GIT_MAX_BUFFER } from './gitOutputLimits';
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

export { getGitAvailableEpoch };

const log = createLogger('gitExec');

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
  readonly quarantineToken?: GitDirectoryQuarantineToken;

  constructor(opts: {
    args: readonly string[];
    exitCode: number | null;
    stderr: string;
    stdout: string;
    cause?: NodeJS.ErrnoException;
    timedOut?: boolean;
    aborted?: boolean;
    cleanupUnconfirmed?: boolean;
    quarantineToken?: GitDirectoryQuarantineToken;
  }) {
    super(
      `git ${opts.args.join(' ')} failed${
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
    this.quarantineToken = opts.quarantineToken;
  }
}

export interface GitExecOpts {
  disableAutoMaintenance?: boolean;
  disableFsMonitor?: boolean;
  reuseBuiltinFsMonitor?: boolean;
  repairSafeDirectory?: boolean;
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

const POSIX_KILL_GRACE_MS = 1_500;
const POSIX_GROUP_POLL_INTERVAL_MS = 100;
export const KILL_CLEANUP_BUDGET_MS = 3_000;
const WIN32_PS_QUERY_TIMEOUT_MS = 3_000;
const WIN32_SNAPSHOT_TIMEOUT_MS = 1_000;
const WIN32_DESCENDANT_POLL_INTERVAL_MS = 250;
const QUARANTINE_REVALIDATE_TIMEOUT_MS = 2_000;
const MAX_LOCK_SCAN_ENTRIES = 16_384;
const MAX_LOCK_SCAN_DEPTH = 8;

const ALLOWLISTED_GIT_SUBCOMMANDS = new Set([
  '--version', 'add', 'branch', 'cat-file', 'check-ref-format', 'checkout', 'commit', 'commit-tree',
  'config', 'diff', 'diff-index', 'fetch', 'for-each-ref', 'init', 'log', 'ls-files', 'ls-tree',
  'merge-base', 'merge-tree', 'mktree', 'multi-pack-index', 'read-tree', 'rebase', 'remote',
  'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'show', 'show-ref', 'sparse-checkout',
  'stash', 'status', 'switch', 'symbolic-ref', 'update-index', 'update-ref', 'worktree', 'write-tree',
]);

function allowlistedGitSubcommand(args: readonly string[]): string {
  let i = 0;
  while (i < args.length) {
    const arg = args[i++];
    if (arg === '-c' || arg === '-C') i++;
    else if (arg === '--no-optional-locks' || arg === '--literal-pathspecs' || arg === '--no-pager') continue;
    else return ALLOWLISTED_GIT_SUBCOMMANDS.has(arg) ? arg : 'other';
  }
  return 'other';
}

async function directoryContainsGitLockFile(
  dirPath: string,
  recursive: boolean,
  depth = 0,
  budget = { remaining: MAX_LOCK_SCAN_ENTRIES },
): Promise<boolean> {
  if (depth > MAX_LOCK_SCAN_DEPTH || budget.remaining <= 0) return true;
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return recursive ? false : true;
    return true;
  }
  for (const entry of entries) {
    budget.remaining -= 1;
    if (budget.remaining < 0) return true;
    if (entry.name.endsWith('.lock')) return true;
    if (recursive && entry.isDirectory()) {
      if (await directoryContainsGitLockFile(path.join(dirPath, entry.name), true, depth + 1, budget)) {
        return true;
      }
    }
  }
  return false;
}

export async function verifyGitDirectoryReady(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileOnce(
      [
        '-c', 'gc.auto=0',
        '-c', 'maintenance.auto=false',
        '-c', 'core.fsmonitor=',
        '-c', 'core.useBuiltinFSMonitor=false',
        '--no-optional-locks',
        'rev-parse', '--git-dir', '--git-common-dir',
      ],
      dir,
      {
        timeoutMs: QUARANTINE_REVALIDATE_TIMEOUT_MS,
        extraEnv: {
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      { trackInBudget: false },
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) return false;
    const gitDirs = new Set([
      path.resolve(dir, lines[0]),
      path.resolve(dir, lines[1]),
    ]);
    for (const gitDir of gitDirs) {
      if (await directoryContainsGitLockFile(gitDir, false)) return false;
      if (await directoryContainsGitLockFile(path.join(gitDir, 'refs'), true)) return false;
      if (await directoryContainsGitLockFile(path.join(gitDir, 'logs'), true)) return false;
      if (await directoryContainsGitLockFile(path.join(gitDir, 'reftable'), true)) return false;
    }
    return true;
  } catch (err) {
    if (err instanceof GitExecError && err.cleanupUnconfirmed) {
      quarantineGitDirectory(dir, err.quarantineToken);
    }
    return false;
  }
}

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

function execFileOnce(
  args: readonly string[],
  cwd?: string,
  opts?: GitExecOpts,
  internal?: { trackInBudget?: boolean },
): Promise<GitExecResult> {
  const trackInBudget = internal?.trackInBudget !== false;
  const budget = trackInBudget ? currentOperationBudget() : undefined;
  const pending = new Promise<GitExecResult>((resolve, reject) => {
    opts?.signal?.throwIfAborted();
    opts?.assertBeforeSpawn?.();
    const remaining = remainingDeadlineMs(opts?.deadlineAtMs, args);
    const timeoutMs = remaining === undefined ? opts?.timeoutMs
      : Math.min(remaining, opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : remaining);
    const lowPriority = opts?.lowPriority ?? isLowPriorityGitScope();
    const subcommand = allowlistedGitSubcommand(args);
    const finishGitCommand = budget?.beginGitCommand(subcommand);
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
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (reaper !== undefined) clearTimeout(reaper);
      if (groupPoll !== undefined) clearInterval(groupPoll);
      if (finishWatchdog !== undefined) clearTimeout(finishWatchdog);
      if (abortListener) opts?.signal?.removeEventListener('abort', abortListener);
      fn();
    };

    const spawnOptions: ExecFileOptions & { detached: boolean } = {
      cwd,
      maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      env: opts?.extraEnv ? { ...process.env, ...opts.extraEnv } : undefined,
      detached: process.platform !== 'win32',
      windowsHide: true,
    };
    const rejectWithGitError = (error: GitExecError) =>
      settle(() => {
        finishGitCommand?.(
          error.timedOut ? 'timed-out' : error.aborted ? 'aborted' : 'error',
        );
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
        finishGitCommand?.('ok');
        recordGitProcessObserved();
        diagnostic.succeed();
        resolve(result);
      });

    let child: ChildProcess;
    try {
      const bind = worktreeAdmission.getStore()?.bindCwd;
      if (bind && (cwd || !(args.length === 1 && args[0] === '--version'))) {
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
      child = (process.platform === 'win32' ? execFile : execDetachedGit)(
        posixUmask === undefined ? 'git' : '/bin/sh',
        posixUmask === undefined
          ? [...args]
          : ['-c', 'umask "$1" && shift && exec git "$@"', 'cindy-git', posixUmask.toString(8), ...args],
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
              queueMicrotask(() => startTreeCleanup((treeConfirmedGone, quarantineToken) => new GitExecError({
                args, exitCode, stderr: stderrStr, stdout: '', cause: errno,
                cleanupUnconfirmed: !treeConfirmedGone,
                quarantineToken,
              })));
              return;
            }
            rejectWithGitError(
              new GitExecError({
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
      child.once('close', () => {
        stdioReleased = true;
        onStdioReleased?.();
      });
      if (child.pid !== undefined) {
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

    const handleChildProcessError = (error: unknown) => {
      if (timedOut || settled) return;
      const cause = error instanceof Error ? error : new Error(String(error));
      const failure = new GitExecError({
        args,
        exitCode: null,
        stderr: '',
        stdout: '',
        cause: cause as NodeJS.ErrnoException,
      });
      startTreeCleanup((treeConfirmedGone, quarantineToken) => new GitExecError({
        args, exitCode: null, stderr: failure.stderr, stdout: failure.stdout,
        cause: failure.cause, cleanupUnconfirmed: !treeConfirmedGone,
        quarantineToken,
      }));
    };
    child.once('error', handleChildProcessError);
    child.stdout?.once('error', handleChildProcessError);
    child.stderr?.once('error', handleChildProcessError);

    if (opts?.idleTimeoutMs && opts.idleTimeoutMs > 0) {
      const idleMs = opts.idleTimeoutMs;
      let pending = '';
      const counters = new Map<string, { objects: number; bytes: number }>();
      const renew = () => {
        if (settled || timedOut) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          startTreeCleanup((gone, quarantineToken) => new GitExecError({
            args,
            exitCode: null,
            stdout: '',
            timedOut: true,
            cleanupUnconfirmed: !gone,
            quarantineToken,
            stderr: `no Git progress for ${idleMs}ms; process tree ${gone ? 'terminated' : 'cleanup unconfirmed'}`,
          }));
        }, idleMs);
      };
      const onProgress = (chunk: Buffer | string) => {
        if (settled || timedOut) return;
        const records = (pending + chunk.toString()).split(/[\r\n]/);
        pending = records.pop()!.slice(-1024);
        for (const record of records) {
          const match = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Checking connectivity):\s*(?:\d+%\s*\((\d+)\/\d+\)|(\d+))(?:,\s*([\d.]+)\s*(bytes|KiB|MiB|GiB))?/.exec(record.trim());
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
      const onStderrClose = () => {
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
      child.prependOnceListener('close', onStderrClose);
    }

    function startTreeCleanup(
      createFailure: (
        treeConfirmedGone: boolean,
        quarantineToken?: GitDirectoryQuarantineToken,
      ) => GitExecError,
    ): void {
      if (timedOut || settled) return;
      timedOut = true;
      const rootPid = child.pid;
      let killSettled = false;
      let killTreeTerminated = false;
      let win32PreKillSnapshotCaptured = false;
      let win32RootCreated: string | undefined;
      const win32TrackedKeys = new Set<string>();
      const win32KnownPids = new Set<number>(rootPid != null ? [rootPid] : []);
      const absorbWin32 = (t: Win32ProcRow[]) => {
        if (rootPid != null) {
          const rootRow = t.find((r) => r.pid === rootPid);
          if (rootRow && (win32RootCreated === undefined || rootRow.created === win32RootCreated)) {
            win32RootCreated = rootRow.created;
            win32TrackedKeys.add(`${rootRow.pid}:${rootRow.created}`);
          }
        }
        let grew = true;
        while (grew) {
          grew = false;
          for (const row of t) {
            const key = `${row.pid}:${row.created}`;
            if (win32KnownPids.has(row.ppid) && !win32TrackedKeys.has(key)) {
              win32TrackedKeys.add(key);
              win32KnownPids.add(row.pid);
              grew = true;
            }
          }
        }
      };
      const win32TreePresent = (t: Win32ProcRow[]): boolean => {
        const present = new Set(t.map((r) => `${r.pid}:${r.created}`));
        for (const key of win32TrackedKeys) if (present.has(key)) return true;
        return false;
      };
      const groupEmpty = (): boolean => {
        if (rootPid == null) return true;
        try {
          process.kill(-rootPid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      };
      const buildQuarantineToken = (): GitDirectoryQuarantineToken | undefined => {
        if (rootPid == null) return undefined;
        if (process.platform === 'win32') {
          if (!win32PreKillSnapshotCaptured) return undefined;
          return {
            confirmProcessTreeExited: async () => {
              if (!stdioReleased || !killSettled) return false;
              if (win32TrackedKeys.size === 0 && !killTreeTerminated) return false;
              if (win32RootCreated === undefined && pidMayBeAliveForGit(rootPid)) return false;
              const table = await queryWin32ProcessTable();
              if (table === null) return false;
              absorbWin32(table);
              return !win32TreePresent(table);
            },
            verifyDirectoryReady: verifyGitDirectoryReady,
          };
        }
        return {
          confirmProcessTreeExited: async () => {
            if (!stdioReleased) return false;
            return groupEmpty();
          },
          verifyDirectoryReady: verifyGitDirectoryReady,
        };
      };
      const finishCleanup = (treeConfirmedGone: boolean) =>
        rejectWithGitError(
          createFailure(treeConfirmedGone, treeConfirmedGone ? undefined : buildQuarantineToken()),
        );
      finishWatchdog = setTimeout(() => finishCleanup(false), KILL_CLEANUP_BUDGET_MS);
      finishWatchdog.unref?.();
      if (process.platform === 'win32') {
        void (async () => {
          const preKillTable =
            rootPid != null ? await queryWin32ProcessTable(WIN32_SNAPSHOT_TIMEOUT_MS) : null;
          if (preKillTable === null || rootPid == null) {
            killProcessTree(child.pid, child, (terminated) => {
              killSettled = true;
              killTreeTerminated = terminated === true;
              if (settled) return;
              if (stdioReleased) finishCleanup(false);
              else onStdioReleased = () => finishCleanup(false);
            });
            return;
          }
          win32PreKillSnapshotCaptured = true;
          absorbWin32(preKillTable);
          const settleWhenStdioAlsoReleased = () => {
            if (stdioReleased) finishCleanup(true);
            else onStdioReleased = () => finishCleanup(true);
          };
          killProcessTree(child.pid, child, (terminated) => {
            killSettled = true;
            killTreeTerminated = terminated === true;
            if (settled) return;
            const pollOnce = () => {
              void queryWin32ProcessTable().then((t) => {
                if (settled) return;
                if (t !== null) {
                  absorbWin32(t);
                  if (!win32TreePresent(t)) {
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
      if (!groupEmpty()) {
        try {
          process.kill(-rootPid!, 'SIGTERM');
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
          killSettled = true;
          if (groupEmpty()) finishCleanup(true);
        });
      }, POSIX_KILL_GRACE_MS);
      reaper.unref?.();
    }

    abortListener = () => startTreeCleanup((treeConfirmedGone, quarantineToken) => new GitExecError({
      args, exitCode: null, stdout: '',
      stderr: treeConfirmedGone ? 'cancelled; process tree terminated' : 'cancelled; process tree cleanup unconfirmed',
      aborted: true, cleanupUnconfirmed: !treeConfirmedGone,
      quarantineToken,
    }));
    if (!settled) {
      opts?.signal?.addEventListener('abort', abortListener, { once: true });
      if (opts?.signal?.aborted) abortListener();
    }
    if (!settled && timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        startTreeCleanup((treeConfirmedGone, quarantineToken) =>
          new GitExecError({
            args,
            exitCode: null,
            stderr: treeConfirmedGone
              ? `timed out after ${timeoutMs}ms; process tree terminated`
              : `timed out after ${timeoutMs}ms; process tree cleanup unconfirmed`,
            stdout: '',
            timedOut: true,
            cleanupUnconfirmed: !treeConfirmedGone,
            quarantineToken,
          }),
        );
      }, timeoutMs);
    }
  });
  return budget?.track(pending) ?? pending;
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

async function readGlobalSafeDirectories(opts?: Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs' | 'signal'>): Promise<string[]> {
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

async function ensureGlobalSafeDirectory(targetPath: string, opts?: Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs' | 'signal'>): Promise<void> {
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
    if (cwd) await ensureGitDirectoryReady(cwd);
    opts = {
      ...opts,
      signal: opts?.signal ? AbortSignal.any([opts.signal, operation.signal]) : operation.signal,
      deadlineAtMs: Math.min(opts?.deadlineAtMs ?? Infinity, operation.deadlineAtMs),
    };
  }
  const prefixArgs: string[] = [];
  if (opts?.disableAutoMaintenance) {
    prefixArgs.push('-c', 'gc.auto=0', '-c', 'maintenance.auto=false');
  }
  if (opts?.disableFsMonitor) {
    prefixArgs.push('-c', 'core.fsmonitor=', '-c', 'core.useBuiltinFSMonitor=false');
  } else if (opts?.reuseBuiltinFsMonitor) {
    prefixArgs.push('-c', 'core.fsmonitor=true');
  }
  const command = prefixArgs.length > 0 ? [...prefixArgs, ...args] : args;
  const execute = () => execFileOnce(command, cwd, opts);
  try {
    return await execute();
  } catch (err) {
    if (!(err instanceof GitExecError)) throw err;
    if (operation && cwd && err.cleanupUnconfirmed) {
      quarantineGitDirectory(cwd, err.quarantineToken);
    }
    if (err.cause?.code === 'ENOENT') throw err;

    if (opts?.repairSafeDirectory !== false && /dubious ownership/i.test(err.stderr)) {
      const dubiousPath = extractDubiousPath(err.stderr) ?? cwd;
      if (dubiousPath) {
        try {
          await ensureGlobalSafeDirectory(dubiousPath, {
            timeoutMs: opts?.timeoutMs, deadlineAtMs: opts?.deadlineAtMs, signal: opts?.signal,
          });
          return await execute();
        } catch (cause) {
          if (operation && cwd && cause instanceof GitExecError && cause.cleanupUnconfirmed) {
            quarantineGitDirectory(cwd, cause.quarantineToken);
          }
          log.warn(
            `gitExec auto safe.directory add failed for ${dubiousPath}:`,
            cause instanceof Error ? cause.message : String(cause),
          );
          opts?.signal?.throwIfAborted();
          if (cause instanceof GitExecError && (cause.timedOut || cause.aborted)) throw cause;
          throw err;
        }
      }
    }
    throw err;
  }
}
