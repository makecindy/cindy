import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export type PdfParserIdentity = { pid: number; creationId: string };
export type PdfParserState = { creationId: string; stopped: boolean; exiting?: boolean } | 'gone' | undefined;
export type ReadPdfParserState = (pid: number) => Promise<PdfParserState>;
export type WindowsPdfParserSample =
  | { creationId: string; workingSetBytes: number }
  | 'exited'
  | 'unreadable'
  | 'unavailable';

type NativeHandle = number | bigint;
type NativeCall = (...args: unknown[]) => unknown;

interface NativeLibrary {
  func(signature: string): NativeCall;
}

interface KoffiBinding {
  load(name: string): NativeLibrary;
}

interface WindowsPdfProcessApi {
  openProcess: (access: number, inherit: number, pid: number) => NativeHandle;
  closeHandle: (handle: NativeHandle) => number;
  getLastError: () => number;
  getProcessTimes: (
    handle: NativeHandle,
    creation: Buffer,
    exit: Buffer,
    kernel: Buffer,
    user: Buffer,
  ) => number;
  getExitCodeProcess: (handle: NativeHandle, exitCode: Buffer) => number;
  getProcessMemoryInfo: (handle: NativeHandle, counters: Buffer, size: number) => number;
}

const exec = promisify(execFile);
const LINUX_PF_EXITING = 0x00000004;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ERROR_INVALID_PARAMETER = 87;
const STILL_ACTIVE = 259;
const DOTNET_FILETIME_EPOCH_TICKS = 504911232000000000n;
const PROCESS_MEMORY_COUNTERS_SIZE = process.arch === 'ia32' ? 40 : 72;
const WORKING_SET_OFFSET = process.arch === 'ia32' ? 12 : 16;

let cachedWindowsApi: WindowsPdfProcessApi | null | undefined;

function loadWindowsPdfProcessApi(): WindowsPdfProcessApi | null {
  if (cachedWindowsApi !== undefined) return cachedWindowsApi;
  if (process.platform !== 'win32') {
    cachedWindowsApi = null;
    return null;
  }
  const anchors: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && !anchors.includes(candidate)) anchors.push(candidate);
  };
  try {
    push(fileURLToPath(import.meta.url));
  } catch {
  }
  push(path.join(path.dirname(process.execPath), '..', 'package.json'));
  push(path.join(path.dirname(process.execPath), 'resources', 'app', 'package.json'));
  push(path.join(process.cwd(), 'package.json'));
  let koffi: KoffiBinding | null = null;
  for (const anchor of anchors) {
    try {
      koffi = createRequire(anchor)('koffi') as KoffiBinding;
      break;
    } catch {
    }
  }
  if (!koffi) {
    cachedWindowsApi = null;
    return null;
  }
  try {
    const kernel32 = koffi.load('kernel32.dll');
    cachedWindowsApi = {
      openProcess: kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)') as WindowsPdfProcessApi['openProcess'],
      closeHandle: kernel32.func('int CloseHandle(uintptr_t)') as WindowsPdfProcessApi['closeHandle'],
      getLastError: kernel32.func('uint32_t GetLastError()') as WindowsPdfProcessApi['getLastError'],
      getProcessTimes: kernel32.func(
        'int GetProcessTimes(uintptr_t, void *, void *, void *, void *)',
      ) as WindowsPdfProcessApi['getProcessTimes'],
      getExitCodeProcess: kernel32.func(
        'int GetExitCodeProcess(uintptr_t, void *)',
      ) as WindowsPdfProcessApi['getExitCodeProcess'],
      getProcessMemoryInfo: kernel32.func(
        'int K32GetProcessMemoryInfo(uintptr_t, void *, uint32_t)',
      ) as WindowsPdfProcessApi['getProcessMemoryInfo'],
    };
    return cachedWindowsApi;
  } catch {
    cachedWindowsApi = null;
    return null;
  }
}

function readWindowsPdfParserStateNative(pid: number): PdfParserState | 'unavailable' {
  if (pid > 0xffffffff) return undefined;
  const api = loadWindowsPdfProcessApi();
  if (!api) return 'unavailable';
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (BigInt(handle) === 0n) {
    return api.getLastError() === ERROR_INVALID_PARAMETER ? 'gone' : undefined;
  }
  try {
    const creation = Buffer.alloc(8);
    const exit = Buffer.alloc(8);
    const kernel = Buffer.alloc(8);
    const user = Buffer.alloc(8);
    const exitCode = Buffer.alloc(4);
    const okTimes = Boolean(api.getProcessTimes(handle, creation, exit, kernel, user));
    const okExit = Boolean(api.getExitCodeProcess(handle, exitCode));
    const stopped = (okTimes && exit.readBigUInt64LE(0) !== 0n)
      || (okExit && exitCode.readUInt32LE(0) !== STILL_ACTIVE);
    if (!okTimes) return stopped ? 'gone' : undefined;
    const filetime = creation.readBigUInt64LE(0);
    if (filetime === 0n) return stopped ? 'gone' : undefined;
    const creationId = (filetime + DOTNET_FILETIME_EPOCH_TICKS).toString();
    return /^\d{1,19}$/.test(creationId) ? { creationId, stopped } : undefined;
  } finally {
    api.closeHandle(handle);
  }
}

export function sampleWindowsPdfParser(pid: number): WindowsPdfParserSample {
  if (process.platform !== 'win32') return 'unavailable';
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffffffff) return 'unreadable';
  const api = loadWindowsPdfProcessApi();
  if (!api) return 'unavailable';
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (BigInt(handle) === 0n) {
    return api.getLastError() === ERROR_INVALID_PARAMETER ? 'exited' : 'unreadable';
  }
  try {
    const creation = Buffer.alloc(8);
    const exit = Buffer.alloc(8);
    const kernel = Buffer.alloc(8);
    const user = Buffer.alloc(8);
    const exitCode = Buffer.alloc(4);
    const okTimes = Boolean(api.getProcessTimes(handle, creation, exit, kernel, user));
    const okExit = Boolean(api.getExitCodeProcess(handle, exitCode));
    if ((okTimes && exit.readBigUInt64LE(0) !== 0n) || (okExit && exitCode.readUInt32LE(0) !== STILL_ACTIVE)) {
      return 'exited';
    }
    if (!okTimes) return 'unreadable';
    const filetime = creation.readBigUInt64LE(0);
    if (filetime === 0n) return 'unreadable';
    const creationId = (filetime + DOTNET_FILETIME_EPOCH_TICKS).toString();
    if (!/^\d{1,19}$/.test(creationId)) return 'unreadable';
    const counters = Buffer.alloc(PROCESS_MEMORY_COUNTERS_SIZE);
    counters.writeUInt32LE(PROCESS_MEMORY_COUNTERS_SIZE, 0);
    if (!api.getProcessMemoryInfo(handle, counters, PROCESS_MEMORY_COUNTERS_SIZE)) return 'unreadable';
    const workingSetBytes = process.arch === 'ia32'
      ? counters.readUInt32LE(WORKING_SET_OFFSET)
      : Number(counters.readBigUInt64LE(WORKING_SET_OFFSET));
    return { creationId, workingSetBytes };
  } finally {
    api.closeHandle(handle);
  }
}

export function isPdfParserCreationId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x20-\x7e]{1,32}$/.test(value);
}

export function pdfWindowsCommand(script: string) {
  return {
    shell: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  };
}

export function pdfWindowsProcessScript(pid: number) {
  return "$ErrorActionPreference='Stop'; $parser=[Diagnostics.Process]::GetProcessById(" + pid +
    '); $null=$parser.Handle; $created=$parser.StartTime.ToUniversalTime().Ticks; ';
}

export const readPdfParserState: ReadPdfParserState = async pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'gone';
  }
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], {
        env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 200, maxBuffer: 512,
      });
      const match = /^(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.exec(stdout.trim());
      if (match) return { creationId: match[2]!, stopped: match[1]!.startsWith('Z') };
    } else if (process.platform === 'linux') {
      const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
      const creationId = fields[19];
      if (creationId && /^\d+$/.test(creationId)) {
        const exiting = (Number(fields[6]) & LINUX_PF_EXITING) !== 0;
        return { creationId, stopped: fields[0] === 'Z' || fields[0] === 'X', exiting };
      }
    } else if (process.platform === 'win32') {
      const nativeState = readWindowsPdfParserStateNative(pid);
      if (nativeState !== 'unavailable') return nativeState;
      const { shell, args } = pdfWindowsCommand(pdfWindowsProcessScript(pid) + '[Console]::WriteLine($created);');
      const { stdout } = await exec(shell, args, { windowsHide: true, timeout: 750, maxBuffer: 512 });
      const creationId = stdout.trim();
      if (/^\d{1,19}$/.test(creationId)) return { creationId, stopped: false };
    }
  } catch { return undefined; }
};

export async function waitForPdfParserStop(parser: PdfParserIdentity, readState: ReadPdfParserState) {
  const deadline = performance.now() + 1_000;
  do {
    const state = await readState(parser.pid);
    if (state === 'gone' || (state && (state.stopped || state.creationId !== parser.creationId))) return;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error('PDF parser exit could not be confirmed');
}
