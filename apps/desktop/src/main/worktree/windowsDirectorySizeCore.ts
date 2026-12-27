import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const SUMMARY_ROW = /:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/;
const PARTIAL_FAILURE_EXIT = 8;
const FATAL_EXIT = 16;
const MAX_SUMMARY_BYTES = 1024 * 1024;

export interface WindowsDirectorySize {
  bytes: number;
  approximate: boolean;
}

export function parseRobocopySummary(stdout: string, exitCode: number): WindowsDirectorySize | null {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode >= FATAL_EXIT) return null;
  const rows = stdout.split(/\r?\n/).flatMap(line => {
    const row = SUMMARY_ROW.exec(line);
    return row ? [row.slice(1).map(Number)] : [];
  });
  if (rows.length !== 3 || !rows.flat().every(Number.isSafeInteger)) return null;
  return { bytes: rows[2][0], approximate: exitCode >= PARTIAL_FAILURE_EXIT };
}

export function robocopyListArgs(directory: string): string[] {
  const neverCreated = path.win32.join(os.tmpdir(), `cindy-size-probe-${randomUUID()}`);
  return [
    directory.replace(/[\\/]+$/, ''), neverCreated,
    '/L', '/E', '/XJ', '/BYTES', '/NFL', '/NDL', '/NJH', '/NC', '/NS', '/NP', '/R:0', '/W:0',
  ];
}

export function measureWindowsDirectory(
  directory: string,
  options: { timeoutMs: number; signal?: AbortSignal; onStart?: () => () => void },
): Promise<WindowsDirectorySize | 'unavailable' | null> {
  if (options.signal?.aborted) return Promise.resolve(null);
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  return new Promise(resolve => {
    let size: WindowsDirectorySize | 'unavailable' | null = null;
    const child = execFile(
      path.win32.join(systemRoot, 'System32', 'robocopy.exe'),
      robocopyListArgs(directory),
      { timeout: options.timeoutMs, maxBuffer: MAX_SUMMARY_BYTES, signal: options.signal, windowsHide: true },
      (error, stdout) => {
        if (options.signal?.aborted || error?.killed) return;
        const exitCode = error ? error.code : 0;
        size = (typeof exitCode === 'number' ? parseRobocopySummary(stdout, exitCode) : null) ?? 'unavailable';
      },
    );
    const finish = child.pid === undefined ? undefined : options.onStart?.();
    const settle = () => {
      finish?.();
      resolve(size);
    };
    if (child.pid === undefined) child.once('error', settle);
    else child.once('close', settle);
  });
}
