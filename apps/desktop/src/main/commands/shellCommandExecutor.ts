import { spawn } from 'node:child_process';
import { lstatSync, realpath, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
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

export const CMD_TIMEOUT_MS = 30_000;
export const CMD_KILL_GRACE_MS = 5_000;
export const MAX_OUTPUT_BYTES = 64 * 1024;

interface RunCmdOptions {
  cmdLine: string;
  cwd: string;
  assertBeforeSpawn?: () => void | Promise<void>;
  assertAtSpawn?: () => void;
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

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(graceHandle);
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

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let graceHandle: ReturnType<typeof setTimeout> | undefined;
    opts.assertAtSpawn?.();
    let child;
    try {
      child = spawn(wrappedCmdLine, {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
          PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
        },
      });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      finish(-1);
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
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
      if (stderrTruncated) return;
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

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : -1);
    });

    timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
      }
    }, CMD_TIMEOUT_MS);
    graceHandle = setTimeout(() => {
      if (!settled) {
        try {
          child.kill('SIGKILL');
        } catch {
        }
        finish(-1);
      }
    }, CMD_TIMEOUT_MS + CMD_KILL_GRACE_MS);
  });
}
