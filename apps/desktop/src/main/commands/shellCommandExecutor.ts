import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export function captureExecutionPath(target: string, kind: 'directory' | 'file') {
  const inspect = () => {
    if (!path.isAbsolute(target)) throw new Error('Execution path must be absolute');
    const physical = realpathSync.native(target);
    const entry = statSync(physical, { bigint: true });
    if (entry.ino === 0n || !(kind === 'file' ? entry.isFile() : entry.isDirectory()))
      throw new Error('Execution path is unavailable');
    const identity = [entry.dev, entry.ino, entry.birthtimeNs];
    if (kind === 'file') identity.push(entry.ctimeNs, entry.mtimeNs, entry.size);
    return { physical, identity: identity.join(':') };
  };
  const original = inspect();
  return {
    physical: original.physical,
    assertCurrent() {
      const now = inspect();
      if (path.relative(original.physical, now.physical) || original.identity !== now.identity)
        throw new Error('Execution path changed');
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
const MAX_OUTPUT_BYTES = 64 * 1024;

interface RunCmdOptions {
  cmdLine: string;
  cwd: string;
  assertBeforeSpawn?: () => void;
}

function wrapCmdLineForPlatform(cmdLine: string): string {
  if (process.platform === 'win32') {
    return `chcp 65001 >nul && ${cmdLine}`;
  }
  return cmdLine;
}

function decodeOutputBuffer(buf: Buffer): string {
  if (process.platform !== 'win32') {
    return buf.toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

export async function runShellCommand(opts: RunCmdOptions): Promise<CmdExecutionResult> {
  const { cmdLine, cwd } = opts;
  const startedAt = Date.now();
  const wrappedCmdLine = wrapCmdLineForPlatform(cmdLine);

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
      const stdoutText = decodeOutputBuffer(Buffer.concat(stdoutChunks));
      const stderrText = decodeOutputBuffer(Buffer.concat(stderrChunks));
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
    opts.assertBeforeSpawn?.();
    let child;
    try {
      child = spawn(wrappedCmdLine, {
        cwd,
        shell: true,
        windowsHide: true,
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
      }
    }, CMD_TIMEOUT_MS + CMD_KILL_GRACE_MS);
  });
}
