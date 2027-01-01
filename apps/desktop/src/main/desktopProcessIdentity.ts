import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DesktopProcessIdentity {
  startedAtMs: number;
  executablePath: string;
}

export type WindowsNativeIdentityResult =
  | { status: 'ok'; identity: DesktopProcessIdentity }
  | { status: 'missing' }
  | { status: 'fallback' };

export type WindowsNativeIdentityReader = (pid: number) => WindowsNativeIdentityResult;

type IdentityCommand = (file: string, args: string[], options: {
  encoding: 'utf8'; timeout: number; maxBuffer: number; windowsHide: boolean;
  env?: NodeJS.ProcessEnv;
}) => Promise<{ stdout: string }>;

type NativeHandle = number | bigint;
type NativeCall = (...args: unknown[]) => NativeHandle;
interface NativeLibrary {
  func(signature: string): NativeCall;
}
interface KoffiBinding {
  load(name: string): NativeLibrary;
}
interface WindowsNativeIdentityApi {
  openProcess: NativeCall;
  closeHandle: NativeCall;
  getLastError: NativeCall;
  setLastError: NativeCall;
  getProcessTimes: NativeCall;
  queryFullProcessImageNameW: NativeCall;
  enumProcesses: NativeCall;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;
const MAX_WINDOWS_PID = 0xffffffff;
const INITIAL_IMAGE_PATH_CHARS = 4096;
const MAX_IMAGE_PATH_CHARS = 32768;

let windowsNativeApi: WindowsNativeIdentityApi | null | undefined;

function loadWindowsNativeIdentityApi(): WindowsNativeIdentityApi | null {
  if (windowsNativeApi !== undefined) return windowsNativeApi;
  if (process.platform !== 'win32') {
    windowsNativeApi = null;
    return null;
  }
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const ffi = createRequire(filename)('koffi') as KoffiBinding;
    const kernel32 = ffi.load('kernel32.dll');
    windowsNativeApi = {
      openProcess: kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)'),
      closeHandle: kernel32.func('int CloseHandle(uintptr_t)'),
      getLastError: kernel32.func('uint32_t GetLastError()'),
      setLastError: kernel32.func('void SetLastError(uint32_t)'),
      getProcessTimes: kernel32.func('int GetProcessTimes(uintptr_t, void *, void *, void *, void *)'),
      queryFullProcessImageNameW: kernel32.func('int QueryFullProcessImageNameW(uintptr_t, uint32_t, void *, void *)'),
      enumProcesses: kernel32.func('int K32EnumProcesses(void *, uint32_t, void *)'),
    };
  } catch {
    windowsNativeApi = null;
  }
  return windowsNativeApi;
}

function filetimeToUnixMs(ticks: bigint): number | null {
  if (ticks <= WINDOWS_TO_UNIX_EPOCH_TICKS) return null;
  const ms = Number((ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10_000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function queryFullImagePath(api: WindowsNativeIdentityApi, handle: NativeHandle): string | null {
  for (const capacity of [INITIAL_IMAGE_PATH_CHARS, MAX_IMAGE_PATH_CHARS]) {
    const pathBuf = Buffer.alloc(capacity * 2);
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE(capacity, 0);
    api.setLastError(0);
    if (api.queryFullProcessImageNameW(handle, 0, pathBuf, sizeBuf)) {
      const length = sizeBuf.readUInt32LE(0);
      return length > 0 && length <= capacity ? pathBuf.toString('utf16le', 0, length * 2) : null;
    }
    if (Number(api.getLastError()) !== ERROR_INSUFFICIENT_BUFFER) return null;
  }
  return null;
}

export function readWindowsDesktopProcessIdentityNative(pid: number): WindowsNativeIdentityResult {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) return { status: 'missing' };
  const api = loadWindowsNativeIdentityApi();
  if (!api) return { status: 'fallback' };
  api.setLastError(0);
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle || BigInt(handle) === 0n) {
    return Number(api.getLastError()) === ERROR_INVALID_PARAMETER
      ? { status: 'missing' }
      : { status: 'fallback' };
  }
  try {
    const creationBuf = Buffer.alloc(8);
    const exitBuf = Buffer.alloc(8);
    const kernelBuf = Buffer.alloc(8);
    const userBuf = Buffer.alloc(8);
    if (!api.getProcessTimes(handle, creationBuf, exitBuf, kernelBuf, userBuf)) {
      return { status: 'fallback' };
    }
    if (exitBuf.readBigUInt64LE(0) !== 0n) return { status: 'missing' };
    const startedAtMs = filetimeToUnixMs(creationBuf.readBigUInt64LE(0));
    if (startedAtMs === null) return { status: 'fallback' };
    const executablePath = queryFullImagePath(api, handle);
    if (!executablePath) return { status: 'fallback' };
    return { status: 'ok', identity: { startedAtMs, executablePath } };
  } finally {
    api.closeHandle(handle);
  }
}

function validIdentity(value: unknown, platform: NodeJS.Platform): value is DesktopProcessIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<DesktopProcessIdentity>;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return typeof identity.startedAtMs === 'number' && Number.isFinite(identity.startedAtMs)
    && identity.startedAtMs > 0 && typeof identity.executablePath === 'string'
    && paths.isAbsolute(identity.executablePath);
}

export async function readDesktopProcessIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  runCommand?: IdentityCommand,
  readNativeIdentity?: WindowsNativeIdentityReader,
): Promise<DesktopProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const options = { encoding: 'utf8' as const, timeout: 5_000, maxBuffer: 16 * 1024, windowsHide: true };
  const execCommand = runCommand ?? execFileAsync;
  try {
    let identity: unknown;
    if (platform === 'win32') {
      const nativeReader = readNativeIdentity
        ?? (runCommand === undefined && process.platform === 'win32'
          ? readWindowsDesktopProcessIdentityNative
          : undefined);
      if (nativeReader) {
        let nativeResult: WindowsNativeIdentityResult = { status: 'fallback' };
        try {
          nativeResult = nativeReader(pid);
        } catch {
          nativeResult = { status: 'fallback' };
        }
        if (nativeResult.status === 'missing') return null;
        if (nativeResult.status === 'ok') {
          return validIdentity(nativeResult.identity, platform) ? nativeResult.identity : null;
        }
      }
      const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `$ErrorActionPreference = 'Stop'; `
        + `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); `
        + `$instance = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; `
        + `if ($null -ne $instance) { [pscustomobject]@{ `
        + `startedAtMs = ([DateTimeOffset]$instance.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds(); `
        + `executablePath = $instance.ExecutablePath } | ConvertTo-Json -Compress }`;
      const { stdout } = await execCommand(powershell,
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], options);
      identity = JSON.parse(stdout);
    } else {
      const psArgs = ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'comm='];
      const psOptions = { ...options, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } };
      const { stdout } = await execCommand('ps', psArgs, psOptions);
      const match = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(stdout.trim());
      if (!match) return null;
      let executablePath = match[2];
      if (platform === 'linux') {
        const executable = await execCommand('readlink', ['--', `/proc/${pid}/exe`], options);
        executablePath = executable.stdout.replace(/\n$/, '');
        if (executablePath.endsWith(' (deleted)')) return null;
        const after = await execCommand('ps', psArgs, psOptions);
        if (after.stdout !== stdout) return null;
      }
      identity = { startedAtMs: Date.parse(`${match[1]} UTC`), executablePath };
    }
    return validIdentity(identity, platform) ? identity : null;
  } catch {
    return null;
  }
}

function listWindowsProcessIdsNative(): ReadonlySet<number> | null {
  const api = loadWindowsNativeIdentityApi();
  if (!api) return null;
  for (let capacity = 4_096; capacity <= 262_144; capacity *= 4) {
    const pids = Buffer.alloc(capacity * 4);
    const used = Buffer.alloc(4);
    if (!api.enumProcesses(pids, pids.length, used)) return null;
    const bytes = used.readUInt32LE(0);
    if (bytes < pids.length) return new Set(Array.from({ length: bytes / 4 }, (_, index) => pids.readUInt32LE(index * 4)));
  }
  return null;
}

export function isDesktopProcessAbsent(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  listProcessIds: () => ReadonlySet<number> | null = listWindowsProcessIdsNative,
): boolean {
  if (platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const known = listProcessIds();
  return known !== null && known.has(process.pid) && !known.has(pid);
}

export function isReusedDesktopInstancePid(
  record: { startedAtMs?: unknown; processIdentity?: unknown; rootDir?: unknown },
  current: DesktopProcessIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!validIdentity(current, platform)) return false;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const executable = paths.normalize(current.executablePath).replaceAll('\\', '/').toLowerCase();
  const name = paths.basename(current.executablePath).toLowerCase();
  if (/^(?:cindy|electron|node)(?:\.exe)?$/.test(name)
    || executable.includes('/cindy.app/') || executable.includes('/electron.app/')) return false;
  if (typeof record.rootDir === 'string' && paths.isAbsolute(record.rootDir)) {
    const root = paths.normalize(record.rootDir).replaceAll('\\', '/').toLowerCase();
    const resourcesIndex = root.indexOf('/resources/');
    const runtimeRoot = (resourcesIndex >= 0 ? root.slice(0, resourcesIndex) : root).replace(/\/$/, '');
    if (executable.startsWith(`${runtimeRoot}/`)) return false;
  }
  return isLaterProcessThan(record, current, platform);
}

export function isLaterProcessThan(
  record: { startedAtMs?: unknown; processIdentity?: unknown },
  current: DesktopProcessIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!validIdentity(current, platform)) return false;
  const toleranceMs = 2_000;
  if (record.processIdentity !== undefined) {
    if (!validIdentity(record.processIdentity, platform)) return false;
    const previous = record.processIdentity;
    if (current.startedAtMs > previous.startedAtMs + toleranceMs) return true;
    return platform === 'win32'
      && path.win32.normalize(previous.executablePath).toLowerCase()
        !== path.win32.normalize(current.executablePath).toLowerCase();
  }
  return typeof record.startedAtMs === 'number' && Number.isFinite(record.startedAtMs)
    && record.startedAtMs > 0 && current.startedAtMs > record.startedAtMs + toleranceMs;
}
