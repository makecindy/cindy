import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, realpath, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { killProcessTree } from '../scheduler-host/proc-util.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';

const EXECUTION_PATH_PROBE_TIMEOUT_MS = 5_000;
const realpathNativeAsync = promisify(realpath.native);

export interface ExecutionPathProbeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  inspect?: (target: string, kind: 'directory' | 'file') => Promise<{ physical: string; identity: string }>;
}

function buildExecutionPathIdentity(
  entry: { dev: bigint; ino: bigint; birthtimeNs: bigint; ctimeNs: bigint; mtimeNs: bigint; size: bigint; isFile(): boolean; isDirectory(): boolean },
  kind: 'directory' | 'file',
): string {
  if (entry.ino === 0n || !(kind === 'file' ? entry.isFile() : entry.isDirectory()))
    throw new Error('Execution path is unavailable');
  const identity = [entry.dev, entry.ino, entry.birthtimeNs];
  if (kind === 'file') identity.push(entry.ctimeNs, entry.mtimeNs, entry.size);
  return identity.join(':');
}

function inspectExecutionPathSync(target: string, kind: 'directory' | 'file'): { physical: string; identity: string } {
  if (!path.isAbsolute(target)) throw new Error('Execution path must be absolute');
  const physical = realpathSync.native(target);
  const entry = lstatSync(physical, { bigint: true });
  return { physical, identity: buildExecutionPathIdentity(entry, kind) };
}

async function inspectExecutionPath(
  target: string,
  kind: 'directory' | 'file',
  options?: ExecutionPathProbeOptions,
): Promise<{ physical: string; identity: string }> {
  if (!path.isAbsolute(target)) throw new Error('Execution path must be absolute');
  options?.signal?.throwIfAborted();
  const timeoutMs = options?.timeoutMs ?? EXECUTION_PATH_PROBE_TIMEOUT_MS;
  const runProbe = async () => {
    if (options?.inspect) return options.inspect(target, kind);
    const physical = await realpathNativeAsync(target);
    const entry = await lstat(physical, { bigint: true });
    return { physical, identity: buildExecutionPathIdentity(entry, kind) };
  };
  const work = runBoundedWorkdirOperation(target, Symbol(`execution-path:${kind}`), timeoutMs, runProbe);
  const signal = options?.signal;
  if (!signal) return work;
  return new Promise<{ physical: string; identity: string }>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Execution path check aborted'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function captureExecutionPath(
  target: string,
  kind: 'directory' | 'file',
  options?: ExecutionPathProbeOptions,
) {
  const original = await inspectExecutionPath(target, kind, options);
  const assertMatches = (now: { physical: string; identity: string }) => {
    if (path.relative(original.physical, now.physical) || original.identity !== now.identity)
      throw new Error('Execution path changed');
  };
  return {
    physical: original.physical,
    async assertCurrent(signal?: AbortSignal, timeoutMs?: number) {
      assertMatches(await inspectExecutionPath(target, kind, {
        ...options,
        signal: signal ?? options?.signal,
        timeoutMs: timeoutMs ?? options?.timeoutMs,
      }));
    },
    assertCurrentSync() {
      assertMatches(inspectExecutionPathSync(target, kind));
    },
  };
}

export interface CmdExecutionResult {
  cmdLine: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  spawnError?: string;
}

const CMD_TIMEOUT_MS = 30_000;
const CMD_KILL_GRACE_MS = 5_000;
const CMD_FORCE_SETTLE_MS = 500;
const MAX_OUTPUT_BYTES = 64 * 1024;
const POSIX_SUPERVISOR_SCRIPT = [
  'term=0',
  "trap 'term=1' TERM",
  '/bin/sh -c "$1" 3<&- 4>&- &',
  'pid=$!',
  'while :; do',
  '  term=0',
  '  wait "$pid"',
  '  code=$?',
  '  [ "$term" -eq 1 ] && kill -0 "$pid" 2>/dev/null || break',
  'done',
  "printf '%d\\n' \"$code\" >&4 2>/dev/null || true",
  'exec 1>&- 2>&- 4>&-',
  'while :; do',
  '  term=0',
  '  IFS= read -r _ <&3 2>/dev/null && break',
  '  [ "$term" -eq 1 ] || break',
  'done',
  'exit "$code"',
].join('\n');

interface RunCmdOptions {
  cmdLine: string;
  cwd: string;
  timeoutMs?: number;
  killGraceMs?: number;
  forceSettleMs?: number;
  assertBeforeSpawn?: () => void | Promise<void>;
  assertAtSpawn?: () => void;
}

function signalGracefulTermination(child: ChildProcess, onWin32TreeSettled: () => void): boolean {
  const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  if (process.platform === 'win32') {
    if (pid !== undefined) {
      killProcessTree(pid, child, onWin32TreeSettled);
      return true;
    }
    try {
      child.kill('SIGTERM');
    } catch {
    }
    return false;
  }
  if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGTERM');
      return false;
    } catch {
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
  }
  return false;
}

function wrapCmdLineForPlatform(cmdLine: string): string {
  if (process.platform === 'win32') {
    return `chcp 65001 >nul && ${cmdLine}`;
  }
  return cmdLine;
}

export function decodeOutputBuffer(
  buf: Buffer,
  truncated = false,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') {
    if (!truncated) return buf.toString('utf8');
    return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(buf, { stream: true });
  }
  const options = truncated ? { stream: true } : undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf, options);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf, options);
    } catch {
      return truncated
        ? new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(buf, { stream: true })
        : buf.toString('utf8');
    }
  }
}

export async function runShellCommand(opts: RunCmdOptions): Promise<CmdExecutionResult> {
  const { cmdLine, cwd } = opts;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : CMD_TIMEOUT_MS;
  const killGraceMs =
    typeof opts.killGraceMs === 'number' && Number.isFinite(opts.killGraceMs) && opts.killGraceMs >= 0
      ? opts.killGraceMs
      : CMD_KILL_GRACE_MS;
  const forceSettleMs =
    typeof opts.forceSettleMs === 'number' && Number.isFinite(opts.forceSettleMs) && opts.forceSettleMs >= 0
      ? opts.forceSettleMs
      : CMD_FORCE_SETTLE_MS;
  const startedAt = Date.now();
  const wrappedCmdLine = wrapCmdLineForPlatform(cmdLine);
  await opts.assertBeforeSpawn?.();

  return new Promise<CmdExecutionResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;
    let treeKillStarted = false;
    let childExited = false;
    let supervisorReleased = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let graceHandle: ReturnType<typeof setTimeout> | undefined;
    let forceSettleHandle: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess | undefined;
    let ctrlStream: Writable | undefined;
    let statusStream: Readable | undefined;

    const hasChildExited = (target: ChildProcess): boolean =>
      childExited || typeof target.exitCode === 'number' || typeof target.signalCode === 'string';

    const releaseSupervisor = () => {
      if (!ctrlStream || supervisorReleased) return;
      supervisorReleased = true;
      try {
        ctrlStream.end();
      } catch {
      }
    };

    const detachStreams = (destroyStreams: boolean) => {
      child?.stdout?.removeAllListeners?.('data');
      child?.stderr?.removeAllListeners?.('data');
      statusStream?.removeAllListeners?.('data');
      releaseSupervisor();
      if (destroyStreams) {
        child?.stdout?.destroy?.();
        child?.stderr?.destroy?.();
        ctrlStream?.destroy?.();
        statusStream?.destroy?.();
        child?.unref?.();
      }
    };

    const finish = (exitCode: number, destroyStreams = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(graceHandle);
      clearTimeout(forceSettleHandle);
      detachStreams(destroyStreams);
      const elapsedMs = Date.now() - startedAt;
      const stdoutText = decodeOutputBuffer(Buffer.concat(stdoutChunks), stdoutTruncated);
      const stderrText = decodeOutputBuffer(Buffer.concat(stderrChunks), stderrTruncated);
      resolve({
        cmdLine,
        cwd,
        exitCode,
        stdout: stdoutTruncated
          ? `${stdoutText}\n... (truncated, ${MAX_OUTPUT_BYTES}B cap)`
          : stdoutText,
        stderr: stderrTruncated
          ? `${stderrText}\n... (truncated, ${MAX_OUTPUT_BYTES}B cap)`
          : stderrText,
        elapsedMs,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    const armForceSettle = () => {
      if (settled || forceSettleHandle) return;
      forceSettleHandle = setTimeout(() => {
        finish(-1, true);
      }, forceSettleMs);
    };

    opts.assertAtSpawn?.();
    const usePosixSupervisor = process.platform !== 'win32';
    const childEnv = {
      ...process.env,
      PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
      PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
    };
    try {
      child = usePosixSupervisor
        ? spawn('/bin/sh', ['-c', POSIX_SUPERVISOR_SCRIPT, 'sh', wrappedCmdLine], {
            cwd,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
            env: childEnv,
          })
        : spawn(wrappedCmdLine, {
            cwd,
            shell: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: childEnv,
          });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      finish(-1);
      return;
    }

    if (usePosixSupervisor) {
      ctrlStream = (child.stdio?.[3] as Writable | null | undefined) ?? undefined;
      statusStream = (child.stdio?.[4] as Readable | null | undefined) ?? undefined;
    }

    let stdoutEnded = !child.stdout;
    let stderrEnded = !child.stderr;
    let statusEnded = !statusStream;

    const maybeReleaseSupervisor = () => {
      if (stdoutEnded && stderrEnded && statusEnded) {
        releaseSupervisor();
      }
    };
    const markStdoutEnded = () => {
      if (stdoutEnded) return;
      stdoutEnded = true;
      maybeReleaseSupervisor();
    };
    const markStderrEnded = () => {
      if (stderrEnded) return;
      stderrEnded = true;
      maybeReleaseSupervisor();
    };
    const markStatusEnded = () => {
      if (statusEnded) return;
      statusEnded = true;
      maybeReleaseSupervisor();
    };

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    ctrlStream?.on?.('error', () => {});
    statusStream?.on?.('error', () => {});

    child.stdout?.once('end', markStdoutEnded);
    child.stdout?.once('close', markStdoutEnded);
    child.stderr?.once('end', markStderrEnded);
    child.stderr?.once('close', markStderrEnded);
    statusStream?.on?.('data', () => {});
    statusStream?.once?.('end', markStatusEnded);
    statusStream?.once?.('close', markStatusEnded);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || stdoutTruncated) return;
      const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes = MAX_OUTPUT_BYTES;
        stdoutTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled || stderrTruncated) return;
      const remaining = MAX_OUTPUT_BYTES - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes = MAX_OUTPUT_BYTES;
        stderrTruncated = true;
      }
    });

    child.on('error', (err) => {
      spawnError = err.message;
      finish(-1);
    });

    child.once('exit', () => {
      childExited = true;
    });

    child.on('close', (code) => {
      finish(timedOut ? -1 : typeof code === 'number' ? code : -1);
    });

    const spawnedChild = child;
    timeoutHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (hasChildExited(spawnedChild)) {
        armForceSettle();
        return;
      }
      if (signalGracefulTermination(spawnedChild, armForceSettle)) {
        treeKillStarted = true;
      }
    }, timeoutMs);
    graceHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (!treeKillStarted && !hasChildExited(spawnedChild)) {
        treeKillStarted = true;
        killProcessTree(spawnedChild.pid, spawnedChild, armForceSettle);
      }
      armForceSettle();
    }, timeoutMs + killGraceMs);
  });
}
