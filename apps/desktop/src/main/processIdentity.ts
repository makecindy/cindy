import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export interface ProcessIdentitySnapshot {
  startedAtMs: number;
  command: string;
}

const PROCESS_IDENTITY_QUERY_TIMEOUT_MS = 1_500;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INITIAL_IMAGE_NAME_CHARS = 1024;
const MAX_IMAGE_NAME_CHARS = 32 * 1024;
const WINDOWS_EPOCH_OFFSET_100NS = 116_444_736_000_000_000n;

export type ProcessIdentityWin32Handle = number | bigint;
export type ProcessIdentityWin32Call = (...args: unknown[]) => ProcessIdentityWin32Handle;

export interface ProcessIdentityWin32Library {
  func(signature: string): ProcessIdentityWin32Call;
}

export interface ProcessIdentityKoffiBinding {
  load(name: string): ProcessIdentityWin32Library;
}

export interface WindowsNativeIdentityProbeResult {
  identities: Map<number, ProcessIdentitySnapshot>;
  fallbackPids: number[];
}

export interface WindowsNativeStartTimeProbeResult {
  startTimes: Map<number, number>;
  fallbackPids: number[];
}

export interface WindowsNativeProcessIdentityProbe {
  readIdentities(pids: readonly number[]): WindowsNativeIdentityProbeResult;
  readStartTimes(pids: readonly number[]): WindowsNativeStartTimeProbeResult;
}

let cachedWindowsNativeProbe: WindowsNativeProcessIdentityProbe | null | undefined;
let windowsNativeProbeOverride: WindowsNativeProcessIdentityProbe | null | undefined;

function isInvalidWin32Handle(handle: ProcessIdentityWin32Handle): boolean {
  const value = typeof handle === 'bigint' ? handle : BigInt(handle);
  return value === 0n || value === -1n || value === 0xffffffffn || value === 0xffffffffffffffffn;
}

function fileTimeToUnixMs(buffer: Buffer): number {
  const ticks = buffer.readBigUInt64LE(0);
  if (ticks <= WINDOWS_EPOCH_OFFSET_100NS) return 0;
  return Number((ticks - WINDOWS_EPOCH_OFFSET_100NS) / 10_000n);
}

export function createWindowsNativeProcessIdentityProbe(
  binding: ProcessIdentityKoffiBinding,
): WindowsNativeProcessIdentityProbe {
  const kernel32 = binding.load('kernel32.dll');
  const openProcess = kernel32.func('intptr_t OpenProcess(uint32_t, int, uint32_t)');
  const getProcessTimes = kernel32.func(
    'int GetProcessTimes(intptr_t, void *, void *, void *, void *)',
  );
  const queryFullProcessImageNameW = kernel32.func(
    'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)',
  );
  const getLastError = kernel32.func('uint32_t GetLastError()');
  const closeHandle = kernel32.func('int CloseHandle(intptr_t)');

  function readCreationTimeMs(handle: ProcessIdentityWin32Handle): { startedAtMs: number; accessDenied: boolean } {
    const creationTime = Buffer.alloc(8);
    const exitTime = Buffer.alloc(8);
    const kernelTime = Buffer.alloc(8);
    const userTime = Buffer.alloc(8);
    if (Number(getProcessTimes(handle, creationTime, exitTime, kernelTime, userTime)) === 0) {
      return { startedAtMs: 0, accessDenied: Number(getLastError()) === ERROR_ACCESS_DENIED };
    }
    return { startedAtMs: fileTimeToUnixMs(creationTime), accessDenied: false };
  }

  function readImagePath(handle: ProcessIdentityWin32Handle): { command: string; accessDenied: boolean } {
    let chars = INITIAL_IMAGE_NAME_CHARS;
    const lenBuf = Buffer.alloc(4);
    while (chars <= MAX_IMAGE_NAME_CHARS) {
      const imageBuf = Buffer.alloc(chars * 2);
      lenBuf.writeUInt32LE(chars, 0);
      if (Number(queryFullProcessImageNameW(handle, 0, imageBuf, lenBuf)) !== 0) {
        const written = Math.min(lenBuf.readUInt32LE(0), chars);
        const command = imageBuf.toString('utf16le', 0, written * 2).replace(/\0+$/, '').trim();
        return { command, accessDenied: false };
      }
      const err = Number(getLastError());
      if (err === ERROR_ACCESS_DENIED) return { command: '', accessDenied: true };
      if (err !== ERROR_INSUFFICIENT_BUFFER || chars >= MAX_IMAGE_NAME_CHARS) {
        return { command: '', accessDenied: false };
      }
      chars = Math.min(MAX_IMAGE_NAME_CHARS, chars * 2);
    }
    return { command: '', accessDenied: false };
  }

  return {
    readIdentities(pids: readonly number[]): WindowsNativeIdentityProbeResult {
      const identities = new Map<number, ProcessIdentitySnapshot>();
      const fallbackPids: number[] = [];
      for (const pid of pids) {
        const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (isInvalidWin32Handle(handle)) {
          if (Number(getLastError()) === ERROR_ACCESS_DENIED) fallbackPids.push(pid);
          continue;
        }
        try {
          const time = readCreationTimeMs(handle);
          const image = readImagePath(handle);
          if (
            Number.isFinite(time.startedAtMs) &&
            time.startedAtMs > 0 &&
            image.command.length > 0
          ) {
            identities.set(pid, { startedAtMs: time.startedAtMs, command: image.command });
          } else if (time.accessDenied || image.accessDenied) {
            fallbackPids.push(pid);
          }
        } finally {
          closeHandle(handle);
        }
      }
      return { identities, fallbackPids };
    },
    readStartTimes(pids: readonly number[]): WindowsNativeStartTimeProbeResult {
      const startTimes = new Map<number, number>();
      const fallbackPids: number[] = [];
      for (const pid of pids) {
        const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (isInvalidWin32Handle(handle)) {
          if (Number(getLastError()) === ERROR_ACCESS_DENIED) fallbackPids.push(pid);
          continue;
        }
        try {
          const time = readCreationTimeMs(handle);
          if (Number.isFinite(time.startedAtMs) && time.startedAtMs > 0) {
            startTimes.set(pid, time.startedAtMs);
          } else if (time.accessDenied) {
            fallbackPids.push(pid);
          }
        } finally {
          closeHandle(handle);
        }
      }
      return { startTimes, fallbackPids };
    },
  };
}

function getDefaultWindowsNativeProbe(): WindowsNativeProcessIdentityProbe | null {
  if (cachedWindowsNativeProbe !== undefined) return cachedWindowsNativeProbe;
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const binding = createRequire(filename)('koffi') as ProcessIdentityKoffiBinding;
    cachedWindowsNativeProbe = createWindowsNativeProcessIdentityProbe(binding);
  } catch {
    cachedWindowsNativeProbe = null;
  }
  return cachedWindowsNativeProbe;
}

export function setWindowsNativeProcessIdentityProbeForTest(
  probe: WindowsNativeProcessIdentityProbe | null | undefined,
): void {
  windowsNativeProbeOverride = probe;
}

function resolveWindowsNativeProbe(): WindowsNativeProcessIdentityProbe | null {
  if (windowsNativeProbeOverride !== undefined) return windowsNativeProbeOverride;
  return getDefaultWindowsNativeProbe();
}

function parseProcessIdentityOutput(raw: string): ProcessIdentitySnapshot | null {
  const newline = raw.indexOf('\n');
  if (newline < 0) return null;
  const startedAtMs = Date.parse(raw.slice(0, newline).trim());
  const command = raw.slice(newline + 1).trim();
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0 || command.length === 0) return null;
  return { startedAtMs, command };
}

function execFileUtf8(
  file: string,
  args: readonly string[],
  options: {
    maxBuffer: number;
    env?: NodeJS.ProcessEnv;
    windowsHide?: boolean;
    timeoutMs?: number;
  },
): Promise<string> {
  const { timeoutMs = PROCESS_IDENTITY_QUERY_TIMEOUT_MS, ...execOptions } = options;
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        ...execOptions,
        encoding: 'utf-8',
        timeout: timeoutMs,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

export async function readProcessIdentities(
  pids: readonly number[],
  options: { timeoutMs?: number } = {},
): Promise<ReadonlyMap<number, ProcessIdentitySnapshot | null>> {
  const uniquePids = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0);
  const result = new Map<number, ProcessIdentitySnapshot | null>();
  if (uniquePids.length === 0) return result;
  try {
    if (process.platform === 'win32') {
      let pidsForPowershell: readonly number[] = uniquePids;
      const nativeProbe = resolveWindowsNativeProbe();
      if (nativeProbe) {
        try {
          const nativeResult = nativeProbe.readIdentities(uniquePids);
          for (const [pid, identity] of nativeResult.identities) {
            result.set(pid, identity);
          }
          if (nativeResult.fallbackPids.length === 0) return result;
          pidsForPowershell = nativeResult.fallbackPids;
        } catch {
          pidsForPowershell = uniquePids;
        }
      }
      const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const output = await execFileUtf8(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ids = @(${pidsForPowershell.join(',')}); ` +
            '$rows = Get-Process -Id $ids -ErrorAction Stop | ForEach-Object { ' +
            '$command = if ($_.Path) { $_.Path } else { $_.ProcessName }; ' +
            "[PSCustomObject]@{ pid = $_.Id; startedAt = $_.StartTime.ToUniversalTime().ToString('O'); command = $command } }; " +
            '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
            '$rows | ConvertTo-Json -Compress',
        ],
        {
          maxBuffer: 16_384,
          windowsHide: true,
          timeoutMs: options.timeoutMs,
        },
      );
      const parsed = JSON.parse(output) as unknown;
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const value = row as Record<string, unknown>;
        const pid = value.pid;
        const startedAtMs = typeof value.startedAt === 'string' ? Date.parse(value.startedAt) : NaN;
        const command = value.command;
        if (
          typeof pid === 'number' &&
          Number.isInteger(pid) &&
          Number.isFinite(startedAtMs) &&
          startedAtMs > 0 &&
          typeof command === 'string' &&
          command.length > 0
        ) {
          result.set(pid, { startedAtMs, command });
        }
      }
      return result;
    }

    const output = await execFileUtf8(
      'ps',
      ['-p', uniquePids.join(','), '-o', 'pid=', '-o', 'lstart=', '-o', 'command='],
      {
        maxBuffer: 16_384,
        env: { ...process.env, LC_ALL: 'C' },
        timeoutMs: options.timeoutMs,
      },
    );
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(.{24})\s+([\s\S]+)$/.exec(line.trimEnd());
      if (!match) continue;
      const pid = Number(match[1]);
      const identity = parseProcessIdentityOutput(`${match[2]}\n${match[3]}`);
      if (identity) result.set(pid, identity);
    }
  } catch {
  }
  return result;
}

export async function readProcessStartTimes(
  pids: readonly number[],
  options: { timeoutMs: number },
): Promise<ReadonlyMap<number, number>> {
  const uniquePids = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0);
  const result = new Map<number, number>();
  if (uniquePids.length === 0) return result;
  try {
    if (process.platform === 'win32') {
      let pidsForPowershell: readonly number[] = uniquePids;
      const nativeProbe = resolveWindowsNativeProbe();
      if (nativeProbe) {
        try {
          const nativeResult = nativeProbe.readStartTimes(uniquePids);
          for (const [pid, startedAtMs] of nativeResult.startTimes) {
            result.set(pid, startedAtMs);
          }
          if (nativeResult.fallbackPids.length === 0) return result;
          pidsForPowershell = nativeResult.fallbackPids;
        } catch {
          pidsForPowershell = uniquePids;
        }
      }
      const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const filter = pidsForPowershell.map((pid) => `ProcessId=${pid}`).join(' OR ');
      const output = await execFileUtf8(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$rows = @(Get-CimInstance -ClassName Win32_Process -Filter '${filter}' -ErrorAction Stop | ` +
            'Where-Object { $_.CreationDate } | ForEach-Object { ' +
            "[PSCustomObject]@{ pid = [int]$_.ProcessId; startedAt = $_.CreationDate.ToUniversalTime().ToString('O') } }); " +
            '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
            'ConvertTo-Json -InputObject $rows -Compress',
        ],
        { maxBuffer: 16_384, windowsHide: true, timeoutMs: options.timeoutMs },
      );
      const parsed = JSON.parse(output) as unknown;
      for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!row || typeof row !== 'object') continue;
        const value = row as Record<string, unknown>;
        const startedAtMs = typeof value.startedAt === 'string' ? Date.parse(value.startedAt) : NaN;
        if (
          typeof value.pid === 'number' &&
          Number.isInteger(value.pid) &&
          Number.isFinite(startedAtMs) &&
          startedAtMs > 0
        ) {
          result.set(value.pid, startedAtMs);
        }
      }
      return result;
    }

    const output = await execFileUtf8(
      'ps',
      ['-p', uniquePids.join(','), '-o', 'pid=', '-o', 'lstart='],
      { maxBuffer: 16_384, env: { ...process.env, LC_ALL: 'C' }, timeoutMs: options.timeoutMs },
    );
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(.{24})\s*$/.exec(line.trimEnd());
      if (!match) continue;
      const startedAtMs = Date.parse(match[2].trim());
      if (Number.isFinite(startedAtMs) && startedAtMs > 0)
        result.set(Number(match[1]), startedAtMs);
    }
  } catch {
  }
  return result;
}
