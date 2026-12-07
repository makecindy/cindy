/**
 * git-review git runner.
 *
 * Unlike worktree/gitExec, this runner supports stdin, timeouts, allowed
 * non-zero exit codes, and explicit stdout guards for large diff reads.
 */

import { observeCloneProgress } from './cloneProgress.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';

export interface GitRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitRunBufferResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export class GitRunError extends Error {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set only when this runner's deadline expires. */
  readonly timeoutMs?: number;
  readonly cloneStalled?: boolean;
  /** False when Windows clone termination could not be confirmed; retain its directory. */
  readonly cloneCleanupSafe?: boolean;
  readonly cause?: Error;

  constructor(opts: {
    args: readonly string[];
    cwd?: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timeoutMs?: number;
    cloneStalled?: boolean;
    cloneCleanupSafe?: boolean;
    cause?: Error;
    message?: string;
  }) {
    super(
      opts.message ??
        `git ${opts.args.join(' ')} failed${
          opts.exitCode === null ? '' : ` with exit code ${opts.exitCode}`
        }: ${opts.stderr.trim() || opts.cause?.message || '<no stderr>'}`,
    );
    this.name = 'GitRunError';
    this.args = opts.args;
    this.cwd = opts.cwd;
    this.exitCode = opts.exitCode;
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
    this.timeoutMs = opts.timeoutMs;
    this.cloneStalled = opts.cloneStalled;
    this.cloneCleanupSafe = opts.cloneCleanupSafe;
    this.cause = opts.cause;
  }
}

export interface GitRunOptions {
  cwd?: string;
  stdin?: string | Buffer;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  allowedExitCodes?: readonly number[];
  extraEnv?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /**
   * Run git in its own process group and end the whole group on timeout or abort. Network commands
   * (`pull` starts `fetch`, which starts the transport helper) otherwise leave children running that
   * hold the output pipes; POSIX only, except project clones also terminate their Windows tree.
   */
  killProcessGroup?: boolean;
}

export interface GitRunBufferOptions extends GitRunOptions {
  maxStdoutBytes?: number;
}

/**
 * Request-scoped Git execution surface. SSH review installs one of these for
 * the lifetime of an IPC request, while local review keeps using spawn below.
 * AsyncLocalStorage prevents concurrent local/remote review panes from sharing
 * a host or working directory.
 */
export interface GitExecutionBackend {
  run(args: readonly string[], opts?: GitRunOptions): Promise<GitRunResult>;
  runBuffer(args: readonly string[], opts?: GitRunBufferOptions): Promise<GitRunBufferResult>;
}

const executionBackend = new AsyncLocalStorage<GitExecutionBackend>();

export function withGitExecutionBackend<T>(backend: GitExecutionBackend, task: () => Promise<T>): Promise<T> {
  return executionBackend.run(backend, task);
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Ends a git process: its whole group when it has one, else itself. */
function stopChild(child: ChildProcess, group: boolean) {
  if (group && child.pid !== undefined) {
    try { process.kill(-child.pid, 'SIGTERM'); return; } catch { /* the group is already gone */ }
  }
  child.kill();
}

/** Keep the clone root alive until taskkill has traversed this request's tree. Never retry a PID. */
function stopWindowsClone(child: ChildProcess): Promise<boolean> {
  if (child.pid === undefined || child.exitCode != null || child.signalCode != null) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    let closed = false;
    let treeStopped = false;
    const finish = (safe: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      child.removeListener('close', onClose);
      resolve(safe);
    };
    const onClose = () => {
      closed = true;
      if (treeStopped) finish(true);
    };
    const deadline = setTimeout(() => {
      child.kill();
      finish(false);
    }, 5_000);
    child.once('close', onClose);
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, timeout: 5_000,
    }, (error) => {
      if (done) return;
      if (error) {
        // Only the original ChildProcess handle may be used for the fallback.
        child.kill();
        finish(false);
        return;
      }
      treeStopped = true;
      if (closed) finish(true);
    });
  });
}

function buildEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LC_ALL: 'C',
    ...extraEnv,
  };
}

interface GitTextRunOptions extends GitRunOptions {
  /** For project clone --progress only. Consume progress without retaining its output. */
  cloneIdleTimeoutMs?: number;
}

async function runGitOnce(args: readonly string[], opts: GitTextRunOptions = {}): Promise<GitRunResult> {
  const allowed = new Set(opts.allowedExitCodes ?? [0]);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new GitRunError({
      args,
      cwd: opts.cwd,
      exitCode: null,
      stdout: '',
      stderr: '',
      message: `git ${args.join(' ')} aborted`,
    });
  }

  return new Promise((resolve, reject) => {
    const group = opts.killProcessGroup === true && process.platform !== 'win32';
    const child = spawn('git', [...args], {
      cwd: opts.cwd,
      env: buildEnv(opts.extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(group ? { detached: true } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    let stdoutTooLarge = false;
    let timer: NodeJS.Timeout | null = null;

    let idleTimer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(idleTimer);
      opts.signal?.removeEventListener('abort', abort);
      fn();
    };

    const rejectStopped = (details: ConstructorParameters<typeof GitRunError>[0]) => {
      finish(() => {
        if (process.platform === 'win32' && opts.killProcessGroup && opts.cloneIdleTimeoutMs !== undefined) {
          void stopWindowsClone(child).then((cloneCleanupSafe) => {
            reject(new GitRunError({ ...details, cloneCleanupSafe }));
          });
        } else {
          stopChild(child, group);
          reject(new GitRunError(details));
        }
      });
    };

    const abort = () => {
      rejectStopped({
        args,
        cwd: opts.cwd,
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        message: `git ${args.join(' ')} aborted`,
      });
    };

    // Ordinary commands settle immediately; Windows clones get a bounded tree-exit wait.
    const expire = (budget: number, cloneStalled = false) => {
      rejectStopped({
        args,
        cwd: opts.cwd,
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timeoutMs: budget,
        cloneStalled,
        message: `git ${args.join(' ')} timed out after ${budget}ms`,
      });
    };
    timer = setTimeout(() => expire(timeoutMs), timeoutMs);
    const idleMs = opts.cloneIdleTimeoutMs;
    if (idleMs !== undefined) idleTimer = setTimeout(() => expire(idleMs, true), idleMs);
    const readProgress = idleTimer ? observeCloneProgress(() => idleTimer?.refresh()) : undefined;

    opts.signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled || readProgress) return; // Clone results only need the exit status.
      stdoutBytes += chunk.length;
      if (opts.maxStdoutBytes !== undefined && stdoutBytes > opts.maxStdoutBytes) {
        stdoutTooLarge = true;
        child.kill();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (readProgress) readProgress(chunk);
      else stderrChunks.push(chunk);
    });
    child.on('error', (err) => {
      finish(() => {
        reject(
          new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            cause: err,
          }),
        );
      });
    });
    child.on('close', (code) => {
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (stdoutTooLarge) {
          reject(
            new GitRunError({
              args,
              cwd: opts.cwd,
              exitCode: code,
              stdout,
              stderr,
              message: `git ${args.join(' ')} exceeded stdout limit of ${opts.maxStdoutBytes} bytes`,
            }),
          );
          return;
        }
        if (readProgress && code === null) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode: null, stdout, stderr }));
          return;
        }
        const exitCode = code ?? 0;
        if (!allowed.has(exitCode)) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode, stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });
    });

    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

async function runGitBufferOnce(args: readonly string[], opts: GitRunBufferOptions = {}): Promise<GitRunBufferResult> {
  const allowed = new Set(opts.allowedExitCodes ?? [0]);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new GitRunError({
      args,
      cwd: opts.cwd,
      exitCode: null,
      stdout: '',
      stderr: '',
      message: `git ${args.join(' ')} aborted`,
    });
  }

  return new Promise((resolve, reject) => {
    const group = opts.killProcessGroup === true && process.platform !== 'win32';
    const child = spawn('git', [...args], {
      cwd: opts.cwd,
      env: buildEnv(opts.extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(group ? { detached: true } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    let stdoutTooLarge = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      fn();
    };

    const abort = () => {
      stopChild(child, group);
      finish(() => {
        reject(
          new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            message: `git ${args.join(' ')} aborted`,
          }),
        );
      });
    };

    // A timeout settles right away: children of git that outlive it may keep the pipes open.
    timer = setTimeout(() => {
      stopChild(child, group);
      finish(() => reject(new GitRunError({
        args,
        cwd: opts.cwd,
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timeoutMs,
        message: `git ${args.join(' ')} timed out after ${timeoutMs}ms`,
      })));
    }, timeoutMs);

    opts.signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (opts.maxStdoutBytes !== undefined && stdoutBytes > opts.maxStdoutBytes) {
        stdoutTooLarge = true;
        child.kill();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      finish(() => {
        reject(
          new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            cause: err,
          }),
        );
      });
    });
    child.on('close', (code) => {
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks);
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (stdoutTooLarge) {
          reject(
            new GitRunError({
              args,
              cwd: opts.cwd,
              exitCode: code,
              stdout: stdout.toString('utf8'),
              stderr,
              message: `git ${args.join(' ')} exceeded stdout limit of ${opts.maxStdoutBytes} bytes`,
            }),
          );
          return;
        }
        const exitCode = code ?? 0;
        if (!allowed.has(exitCode)) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode, stdout: stdout.toString('utf8'), stderr }));
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });
    });

    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

async function localReviewArgs(args: readonly string[], opts: GitRunOptions): Promise<readonly string[]> {
  if (!getDeviceLinkInvokeContext()?.sharedTask) return args;
  const { gitDriverIsolationArgs, snapshotGitIsolationArgs } = await import('../git-snapshot/isolatedGitExec.js');
  const base = snapshotGitIsolationArgs(process.platform === 'win32' ? 'NUL' : '/dev/null');
  const keys = await runGitOnce([...base, 'config', '--null', '--name-only', '--list'], { cwd: opts.cwd });
  const command = args[0] === 'diff' ? ['diff', '--no-textconv', '--no-ext-diff', ...args.slice(1)] : args;
  return ['--no-optional-locks', ...base, ...gitDriverIsolationArgs(keys.stdout), ...command];
}

export async function runGit(args: readonly string[], opts: GitTextRunOptions = {}): Promise<GitRunResult> {
  const backend = executionBackend.getStore();
  return backend ? backend.run(args, opts) : runGitOnce(await localReviewArgs(args, opts), opts);
}

export async function runGitBuffer(args: readonly string[], opts: GitRunBufferOptions = {}): Promise<GitRunBufferResult> {
  const backend = executionBackend.getStore();
  return backend ? backend.runBuffer(args, opts) : runGitBufferOnce(await localReviewArgs(args, opts), opts);
}
