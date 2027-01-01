import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

type NativeHandle = number | bigint;
type NativeCall = (...args: unknown[]) => unknown;

interface NativeLibrary {
  func(signature: string): NativeCall;
}

interface KoffiBinding {
  load(name: string): NativeLibrary;
}

interface StartTimeAddon {
  getProcessStartTime(pid: number): string | null;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;
const DOTNET_TO_UNIX_EPOCH_TICKS = 621355968000000000n;
const TICKS_PER_SECOND = 10_000_000n;
const HALF_SECOND_TICKS = 5_000_000n;

let windowsStartTimeProbeLoaded = false;
let windowsStartTimeProbe: ((pid: number) => number | null) | null = null;

function tryRequireNative<T>(specifier: string): T | null {
  const anchors: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && !anchors.includes(candidate)) anchors.push(candidate);
  };
  if (typeof __filename === 'string') push(__filename);
  if (require.main && typeof require.main.filename === 'string') push(require.main.filename);
  push(path.join(path.dirname(process.execPath), '..', 'package.json'));
  push(path.join(path.dirname(process.execPath), 'resources', 'app', 'package.json'));
  push(path.join(process.cwd(), 'package.json'));
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)(specifier) as T;
    } catch {
    }
  }
  return null;
}

function loadWindowsStartTimeProbe(): ((pid: number) => number | null) | null {
  if (windowsStartTimeProbeLoaded) return windowsStartTimeProbe;
  windowsStartTimeProbeLoaded = true;
  if (process.platform !== 'win32') return null;
  try {
    const koffi = tryRequireNative<KoffiBinding>('koffi');
    if (koffi) {
      const kernel32 = koffi.load('kernel32.dll');
      const openProcess = kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)') as (
        access: number,
        inherit: number,
        pid: number,
      ) => NativeHandle;
      const getProcessTimes = kernel32.func('int GetProcessTimes(uintptr_t, void *, void *, void *, void *)') as (
        handle: NativeHandle,
        creation: Buffer,
        exit: Buffer,
        kernel: Buffer,
        user: Buffer,
      ) => number;
      const closeHandle = kernel32.func('int CloseHandle(uintptr_t)') as (handle: NativeHandle) => number;
      windowsStartTimeProbe = (pid: number): number | null => {
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return null;
        const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (BigInt(handle) === 0n) return null;
        try {
          const creation = Buffer.alloc(8);
          const exit = Buffer.alloc(8);
          const kernel = Buffer.alloc(8);
          const user = Buffer.alloc(8);
          if (!getProcessTimes(handle, creation, exit, kernel, user)) return null;
          if (exit.readBigUInt64LE(0) !== 0n) return null;
          const filetime = creation.readBigUInt64LE(0);
          if (filetime <= WINDOWS_TO_UNIX_EPOCH_TICKS) return null;
          const seconds = Number((filetime - WINDOWS_TO_UNIX_EPOCH_TICKS + HALF_SECOND_TICKS) / TICKS_PER_SECOND);
          return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
        } finally {
          closeHandle(handle);
        }
      };
      return windowsStartTimeProbe;
    }
  } catch {
  }
  try {
    const addon = tryRequireNative<StartTimeAddon>('napi-windows-process-start-time');
    if (addon && typeof addon.getProcessStartTime === 'function') {
      windowsStartTimeProbe = (pid: number): number | null => {
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return null;
        const raw = addon.getProcessStartTime(pid);
        if (typeof raw !== 'string') return null;
        const match = /^win32:(\d+)$/.exec(raw);
        if (!match) return null;
        const ticks = BigInt(match[1]!);
        if (ticks <= DOTNET_TO_UNIX_EPOCH_TICKS) return null;
        const seconds = Number((ticks - DOTNET_TO_UNIX_EPOCH_TICKS + HALF_SECOND_TICKS) / TICKS_PER_SECOND);
        return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
      };
      return windowsStartTimeProbe;
    }
  } catch {
  }
  return null;
}

function parseElapsedSeconds(text: string): number | null {
  const match = String(text).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (Number(days ?? 0) * 24 * 3600) + (Number(hours ?? 0) * 3600) + (Number(minutes) * 60) + Number(seconds);
}

export function probeProcessStartTimeSec(pid: number): number | null {
  const now = Date.now();
  try {
    if (process.platform === 'win32') {
      const nativeProbe = loadWindowsStartTimeProbe();
      if (nativeProbe) return nativeProbe(pid);
      const probe = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `[int64]((Get-Process -Id ${pid}).StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds`,
      ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (probe.error || probe.status !== 0) return null;
      const seconds = Number(String(probe.stdout || '').trim());
      return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
    }
    const probe = spawnSync('ps', ['-p', String(pid), '-o', 'etime='], { encoding: 'utf8', timeout: 5000 });
    if (probe.error || probe.status !== 0) return null;
    const elapsed = parseElapsedSeconds(probe.stdout);
    return elapsed === null ? null : Math.round(now / 1000 - elapsed);
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export interface ParentWatchdogOptions {
  parentPid: number;
  onParentGone(): void;
  intervalMs?: number;
  probeEveryTicks?: number;
  readStartTimeSec?(pid: number): number | null;
  isPidAlive?(pid: number): boolean;
  currentParentPid?(): number;
}

export function startParentWatchdog(options: ParentWatchdogOptions): () => void {
  const readStartTimeSec = options.readStartTimeSec ?? probeProcessStartTimeSec;
  const isPidAlive = options.isPidAlive ?? pidAlive;
  const currentParentPid = options.currentParentPid ?? (() => process.ppid);
  const probeEveryTicks = options.probeEveryTicks ?? 30;
  const startTimeSec = readStartTimeSec(options.parentPid);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    let gone = currentParentPid() !== options.parentPid || !isPidAlive(options.parentPid);
    if (!gone && startTimeSec !== null && ticks % probeEveryTicks === 0) {
      const live = readStartTimeSec(options.parentPid);
      gone = live !== null && Math.abs(live - startTimeSec) > 5;
    }
    if (!gone) return;
    clearInterval(timer);
    options.onParentGone();
  }, options.intervalMs ?? 1000);
  timer.unref();
  return () => clearInterval(timer);
}
