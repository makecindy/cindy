import { WINDOWS_CLONE_CANCELLED, windowsCloneCommand } from './windowsCloneJob.js';
import { observeCloneProgress } from './cloneProgress.js';
import type { ProjectCloneProgress } from '@cindy/maker-shared/project-alias-sync';
import { constants as osConstants } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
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
  readonly timeoutMs?: number;
  readonly cloneCleanupUnconfirmed?: boolean;
  readonly signal?: NodeJS.Signals;
  readonly cloneStalled?: boolean;
  readonly aborted?: boolean;
  readonly cause?: Error;

  constructor(opts: {
    args: readonly string[];
    cwd?: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timeoutMs?: number;
    signal?: NodeJS.Signals;
    cloneStalled?: boolean;
    aborted?: boolean;
    cloneCleanupUnconfirmed?: boolean;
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
    this.aborted = opts.aborted;
    this.cloneCleanupUnconfirmed = opts.cloneCleanupUnconfirmed;
    this.cause = opts.cause;
    this.signal = opts.signal;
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
  killProcessGroup?: boolean;
  readOnly?: boolean;
  settleAfterExit?: boolean;
  keepStdoutLimitAfterExit?: boolean;
}

export interface GitRunBufferOptions extends GitRunOptions {
  maxStdoutBytes?: number;
}

export interface GitExecutionBackend {
  run(args: readonly string[], opts?: GitRunOptions): Promise<GitRunResult>;
  runBuffer(args: readonly string[], opts?: GitRunBufferOptions): Promise<GitRunBufferResult>;
}

const executionBackend = new AsyncLocalStorage<GitExecutionBackend>();

export function withGitExecutionBackend<T>(backend: GitExecutionBackend, task: () => Promise<T>): Promise<T> {
  return executionBackend.run(backend, task);
}

type GitReviewDispatchCheck = (cwd: string | undefined, args: readonly string[]) => void;
const dispatchCheck = new AsyncLocalStorage<{ check: GitReviewDispatchCheck; track?: (child: ChildProcess) => void }>();

export function withGitReviewDispatchCheck<T>(check: GitReviewDispatchCheck, run: () => Promise<T>, track?: (child: ChildProcess) => void): Promise<T> {
  return dispatchCheck.run({ check, track }, run);
}

export function checkGitReviewDispatch(cwd: string | undefined, args: readonly string[]): void {
  dispatchCheck.getStore()?.check(cwd, args);
}

const DEFAULT_TIMEOUT_MS = 30_000;
const EXIT_PIPE_QUIET_MS = 100;
const EXIT_PIPE_LIMIT_MS = 2_000;

function stopChild(child: ChildProcess, group: boolean) {
  if (group && child.pid !== undefined) {
    try { process.kill(-child.pid, 'SIGTERM'); return; } catch { }
  }
  child.kill();
}

export function gitChildEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) {
    if (/^GIT_CONFIG(?:_|$)/i.test(key) || /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|QUARANTINE_PATH)$/i.test(key))
      delete inherited[key];
  }
  return {
    ...inherited,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LC_ALL: 'C',
    ...extraEnv,
  };
}

const MAX_CLONE_DIAGNOSTIC_STDERR_BYTES = 16 * 1024;

interface GitTextRunOptions extends GitRunOptions {
  cloneIdleTimeoutMs?: number;
  onCloneProgress?: (progress: ProjectCloneProgress) => void;
}

async function runGitOnce(args: readonly string[], opts: GitTextRunOptions, operation = args): Promise<GitRunResult> {
  const allowed = new Set(opts.allowedExitCodes ?? [0]);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (opts.signal?.aborted) {
    throw new GitRunError({
      args,
      cwd: opts.cwd,
      exitCode: null,
      stdout: '',
      stderr: '',
      aborted: true,
      message: `git ${args.join(' ')} aborted`,
    });
  }

  return new Promise((resolve, reject) => {
    const group = opts.killProcessGroup === true && process.platform !== 'win32';
    checkGitReviewDispatch(opts.cwd, operation);
    const job = process.platform === 'win32' && opts.killProcessGroup && opts.stdin === undefined && opts.cloneIdleTimeoutMs !== undefined
      ? windowsCloneCommand(args) : undefined;
    const child = spawn(job?.file ?? 'git', job?.args ?? [...args], {
      cwd: opts.cwd,
      env: gitChildEnv({ ...opts.extraEnv, ...job?.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(group ? { detached: true } : {}),
    });

    dispatchCheck.getStore()?.track?.(child);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let diagnosticStderr = '';
    let stdoutBytes = 0;
    let settled = false;
    let stdoutTooLarge = false;
    let exited = false;
    let timer: NodeJS.Timeout | null = null;

    let idleTimer: NodeJS.Timeout | undefined;
    let quietTimer: NodeJS.Timeout | undefined;
    const collectStderr = () => {
      if (readProgress) {
        readProgress(null);
        return diagnosticStderr;
      }
      return Buffer.concat(stderrChunks).toString('utf8');
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(quietTimer);
      opts.signal?.removeEventListener('abort', abort);
      fn();
    };

    let stopping: { budget?: number; cloneStalled: boolean } | undefined;
    const rejectStopped = (cloneCleanupUnconfirmed = false) => {
      if (!stopping) return;
      const { budget, cloneStalled } = stopping;
      const aborted = budget === undefined;
      finish(() => reject(new GitRunError({
        args,
        cwd: opts.cwd,
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: collectStderr(),
        timeoutMs: budget,
        cloneStalled,
        ...(aborted ? { aborted: true } : {}),
        cloneCleanupUnconfirmed,
        message: aborted
          ? `git ${args.join(' ')} aborted`
          : `git ${args.join(' ')} timed out after ${budget}ms`,
      })));
    };
    const expire = (budget?: number, cloneStalled = false) => {
      if (stopping || settled) return;
      stopping = { budget, cloneStalled };
      if (job) {
        if (timer) clearTimeout(timer);
        clearTimeout(idleTimer);
        child.stdin.end();
        timer = setTimeout(() => {
          child.kill();
          rejectStopped(true);
        }, 5000);
      } else {
        stopChild(child, group);
        rejectStopped();
      }
    };
    const abort = () => expire();
    timer = setTimeout(() => expire(timeoutMs), timeoutMs);
    const idleMs = opts.cloneIdleTimeoutMs;
    if (idleMs !== undefined) idleTimer = setTimeout(() => expire(idleMs, true), idleMs);
    const readProgress =
      idleTimer || opts.onCloneProgress
        ? observeCloneProgress(
            (progress) => {
              idleTimer?.refresh();
              opts.onCloneProgress?.(progress);
            },
            (line) => {
              const next = diagnosticStderr ? `${diagnosticStderr}\n${line}` : line;
              diagnosticStderr =
                next.length > MAX_CLONE_DIAGNOSTIC_STDERR_BYTES
                  ? next.slice(-MAX_CLONE_DIAGNOSTIC_STDERR_BYTES)
                  : next;
            },
          )
        : undefined;

    opts.signal?.addEventListener('abort', abort, { once: true });

    let jobReceipt: number | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      if (job) {
        jobReceipt = jobReceipt === undefined && chunk.length === 1 ? chunk[0] : -1;
        return;
      }
      if (settled || readProgress) return;
      stdoutBytes += chunk.length;
      if (opts.maxStdoutBytes !== undefined && stdoutBytes > opts.maxStdoutBytes) {
        if (exited && !opts.keepStdoutLimitAfterExit) return;
        stdoutTooLarge = true;
        child.kill();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled || stopping) return;
      if (readProgress) readProgress(chunk);
      else stderrChunks.push(chunk);
    });
    child.on('error', (err) => {
      if (stopping) {
        rejectStopped(Boolean(job));
        return;
      }
      finish(() => {
        reject(
          new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode: null,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: collectStderr(),
            cause: err,
            cloneCleanupUnconfirmed: Boolean(job && child.pid !== undefined),
          }),
        );
      });
    });
    const complete = (code: number | null, signal: NodeJS.Signals | null) => {
      const verified = jobReceipt === code && (code === 0 || code === 1 || code === WINDOWS_CLONE_CANCELLED);
      const cloneCleanupUnconfirmed = Boolean(job) && !verified;
      if (stopping) {
        rejectStopped(cloneCleanupUnconfirmed);
        return;
      }
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = collectStderr();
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
        if (cloneCleanupUnconfirmed || code === null) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode: code ?? (signal ? 128 + osConstants.signals[signal] : 1), cloneCleanupUnconfirmed,
            signal: signal ?? undefined, stdout: stdout.toString(), stderr }));
          return;
        }
        const exitCode = code;
        if (!allowed.has(exitCode)) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode, stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });
    };
    child.on('close', complete);
    if (opts.settleAfterExit) {
      child.on('exit', (code, signal) => {
        if (settled) return;
        exited = true;
        let chunks = 0;
        const waitForQuiet = () => {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(() => {
            const seen = chunks;
            setImmediate(() => { if (seen === chunks) complete(code, signal); });
          }, EXIT_PIPE_QUIET_MS);
        };
        const onOutput = () => {
          if (settled) return;
          chunks += 1;
          waitForQuiet();
        };
        child.stdout.on('data', onOutput);
        child.stderr.on('data', onOutput);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => setImmediate(() => complete(code, signal)), EXIT_PIPE_LIMIT_MS);
        waitForQuiet();
      });
    }

    if (opts.stdin !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdin);
    } else if (!job) child.stdin.end();
  });
}

async function runGitBufferOnce(args: readonly string[], opts: GitRunBufferOptions, operation = args): Promise<GitRunBufferResult> {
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
    checkGitReviewDispatch(opts.cwd, operation);
    const child = spawn('git', [...args], {
      cwd: opts.cwd,
      env: gitChildEnv(opts.extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(group ? { detached: true } : {}),
    });

    dispatchCheck.getStore()?.track?.(child);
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
    child.on('close', (code, signal) => {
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
        if (code === null) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode: signal ? 128 + osConstants.signals[signal] : 1,
            signal: signal ?? undefined, stdout: stdout.toString(), stderr }));
          return;
        }
        const exitCode = code;
        if (!allowed.has(exitCode)) {
          reject(new GitRunError({ args, cwd: opts.cwd, exitCode, stdout: stdout.toString('utf8'), stderr }));
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });
    });

    if (opts.stdin !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdin);
    } else child.stdin.end();
  });
}

async function localReviewArgs(args: readonly string[], opts: GitRunOptions): Promise<readonly string[]> {
  if (!getDeviceLinkInvokeContext()?.sharedTask) {
    return opts.readOnly ? ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', ...args] : args;
  }
  const { gitDriverIsolationArgs, snapshotGitIsolationArgs } = await import('../git-snapshot/isolatedGitExec.js');
  const base = snapshotGitIsolationArgs(process.platform === 'win32' ? 'NUL' : '/dev/null');
  const keys = await runGitOnce([...base, 'config', '--null', '--name-only', '--list'], { cwd: opts.cwd });
  const command = args[0] === 'diff' ? ['diff', '--no-textconv', '--no-ext-diff', ...args.slice(1)] : args;
  return ['--no-optional-locks', ...base, ...gitDriverIsolationArgs(keys.stdout), ...command];
}

const READ_ONLY_REVIEW_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } as const;

function localReviewOptions<T extends GitRunOptions>(opts: T): T {
  return opts.readOnly ? { ...opts, extraEnv: { ...READ_ONLY_REVIEW_ENV, ...opts.extraEnv } } : opts;
}

export async function runLocalGit(args: readonly string[], opts: GitTextRunOptions = {}): Promise<GitRunResult> {
  return runGitOnce(await localReviewArgs(args, opts), localReviewOptions(opts), args);
}

export async function runLocalGitBuffer(args: readonly string[], opts: GitRunBufferOptions = {}): Promise<GitRunBufferResult> {
  return runGitBufferOnce(await localReviewArgs(args, opts), localReviewOptions(opts), args);
}

export async function runGit(args: readonly string[], opts: GitTextRunOptions = {}): Promise<GitRunResult> {
  const backend = executionBackend.getStore();
  return backend ? backend.run(args, opts) : runLocalGit(args, opts);
}

export async function runGitBuffer(args: readonly string[], opts: GitRunBufferOptions = {}): Promise<GitRunBufferResult> {
  const backend = executionBackend.getStore();
  return backend ? backend.runBuffer(args, opts) : runLocalGitBuffer(args, opts);
}
