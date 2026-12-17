import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type WindowsCommandLineProbe =
  | { status: 'unreadable' }
  | { status: 'text'; text: string };

type NativeHandle = number | bigint;
type ForeignType = string | object;
type NativeCall = (...args: unknown[]) => unknown;

interface NativeLibrary {
  func(signature: string): NativeCall;
}

interface KoffiBinding {
  load(name: string): NativeLibrary;
  struct(fields: Record<string, ForeignType>): object;
  array(type: ForeignType, length: number): object;
  decode(pointer: unknown, type: ForeignType): unknown;
  address(value: Buffer): number | bigint;
}

interface StartTimeAddon {
  getProcessStartTime(pid: number): string | null;
}

interface Win32ProcessApi {
  koffi: KoffiBinding;
  ptrSize: number;
  unicodeHeaderSize: number;
  unicodeBufferOffset: number;
  wtsProcessInfoType: object;
  openProcess: (access: number, inherit: number, pid: number) => NativeHandle;
  closeHandle: (handle: NativeHandle) => number;
  getLastError: () => number;
  getCurrentProcess: () => NativeHandle;
  getProcessTimes: (
    handle: NativeHandle,
    creation: Buffer,
    exit: Buffer,
    kernel: Buffer,
    user: Buffer,
  ) => number;
  getExitCodeProcess: (handle: NativeHandle, exitCode: Buffer) => number;
  getProcessInformation: (handle: NativeHandle, infoClass: number, buffer: Buffer, size: number) => number;
  ntQueryInformationProcess: (
    handle: NativeHandle,
    infoClass: number,
    buffer: Buffer | null,
    size: number,
    returnLength: Buffer,
  ) => number;
  wtsEnumerateProcesses: (
    server: NativeHandle,
    reserved: number,
    version: number,
    infoPtr: Buffer,
    count: Buffer,
  ) => number;
  wtsFreeMemory: (memory: NativeHandle) => void;
  openProcessToken: (processHandle: NativeHandle, desiredAccess: number, tokenHandle: Buffer) => number;
  getTokenInformation: (
    tokenHandle: NativeHandle,
    infoClass: number,
    buffer: Buffer | null,
    size: number,
    returnLength: Buffer,
  ) => number;
  equalSid: (sid1: NativeHandle, sid2: NativeHandle) => number;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const PROCESS_PROTECTION_LEVEL_INFO = 7;
const PROTECTION_LEVEL_ANTIMALWARE_LIGHT = 3;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
const STILL_ACTIVE = 259;
const ERROR_INVALID_PARAMETER = 87;
const MAX_COMMAND_LINE_BYTES = 1024 * 1024;
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;
const DOTNET_TO_UNIX_EPOCH_TICKS = 621355968000000000n;
const TICKS_PER_SECOND = 10_000_000n;
const HALF_SECOND_TICKS = 5_000_000n;

let cachedApi: Win32ProcessApi | null | undefined;
let cachedStartTimeAddon: StartTimeAddon | null | undefined;

function moduleResolutionAnchors(): string[] {
  const anchors: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && !anchors.includes(candidate)) anchors.push(candidate);
  };
  try {
    push(fileURLToPath(import.meta.url));
  } catch {
    void 0;
  }
  push(path.join(path.dirname(process.execPath), '..', 'package.json'));
  push(path.join(path.dirname(process.execPath), 'resources', 'app', 'package.json'));
  push(path.join(process.cwd(), 'package.json'));
  return anchors;
}

function tryRequireModule<T>(specifier: string): T | null {
  for (const anchor of moduleResolutionAnchors()) {
    try {
      return createRequire(anchor)(specifier) as T;
    } catch {
      void 0;
    }
  }
  return null;
}

function loadWin32ProcessApi(): Win32ProcessApi | null {
  if (cachedApi !== undefined) return cachedApi;
  if (process.platform !== 'win32') {
    cachedApi = null;
    return null;
  }
  try {
    const koffi = tryRequireModule<KoffiBinding>('koffi');
    if (!koffi) {
      cachedApi = null;
      return null;
    }
    const kernel32 = koffi.load('kernel32.dll');
    const ntdll = koffi.load('ntdll.dll');
    const wtsapi32 = koffi.load('wtsapi32.dll');
    const advapi32 = koffi.load('advapi32.dll');
    const ptrSize = process.arch === 'ia32' ? 4 : 8;
    const wtsProcessInfoType = koffi.struct({
      SessionId: 'uint32_t',
      ProcessId: 'uint32_t',
      pProcessName: 'uintptr_t',
      pUserSid: 'uintptr_t',
    });
    cachedApi = {
      koffi,
      ptrSize,
      unicodeHeaderSize: ptrSize === 4 ? 8 : 16,
      unicodeBufferOffset: ptrSize === 4 ? 4 : 8,
      wtsProcessInfoType,
      openProcess: kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)') as Win32ProcessApi['openProcess'],
      closeHandle: kernel32.func('int CloseHandle(uintptr_t)') as Win32ProcessApi['closeHandle'],
      getLastError: kernel32.func('uint32_t GetLastError()') as Win32ProcessApi['getLastError'],
      getCurrentProcess: kernel32.func('uintptr_t GetCurrentProcess()') as Win32ProcessApi['getCurrentProcess'],
      getProcessTimes: kernel32.func(
        'int GetProcessTimes(uintptr_t, void *, void *, void *, void *)',
      ) as Win32ProcessApi['getProcessTimes'],
      getExitCodeProcess: kernel32.func(
        'int GetExitCodeProcess(uintptr_t, void *)',
      ) as Win32ProcessApi['getExitCodeProcess'],
      getProcessInformation: kernel32.func(
        'int GetProcessInformation(uintptr_t, int32_t, void *, uint32_t)',
      ) as Win32ProcessApi['getProcessInformation'],
      ntQueryInformationProcess: ntdll.func(
        'int32_t NtQueryInformationProcess(uintptr_t, int32_t, void *, uint32_t, void *)',
      ) as Win32ProcessApi['ntQueryInformationProcess'],
      wtsEnumerateProcesses: wtsapi32.func(
        'int WTSEnumerateProcessesW(uintptr_t, uint32_t, uint32_t, void *, void *)',
      ) as Win32ProcessApi['wtsEnumerateProcesses'],
      wtsFreeMemory: wtsapi32.func('void WTSFreeMemory(uintptr_t)') as Win32ProcessApi['wtsFreeMemory'],
      openProcessToken: advapi32.func(
        'int OpenProcessToken(uintptr_t, uint32_t, void *)',
      ) as Win32ProcessApi['openProcessToken'],
      getTokenInformation: advapi32.func(
        'int GetTokenInformation(uintptr_t, int32_t, void *, uint32_t, void *)',
      ) as Win32ProcessApi['getTokenInformation'],
      equalSid: advapi32.func('int EqualSid(uintptr_t, uintptr_t)') as Win32ProcessApi['equalSid'],
    };
    return cachedApi;
  } catch {
    cachedApi = null;
    return null;
  }
}

function loadStartTimeAddon(): StartTimeAddon | null {
  if (cachedStartTimeAddon !== undefined) return cachedStartTimeAddon;
  if (process.platform !== 'win32') {
    cachedStartTimeAddon = null;
    return null;
  }
  const addon = tryRequireModule<StartTimeAddon>('napi-windows-process-start-time');
  cachedStartTimeAddon = addon && typeof addon.getProcessStartTime === 'function' ? addon : null;
  return cachedStartTimeAddon;
}

function isNullHandle(handle: NativeHandle): boolean {
  return BigInt(handle) === 0n;
}

function readPointer(buffer: Buffer, offset: number, ptrSize: number): bigint {
  return ptrSize === 4 ? BigInt(buffer.readUInt32LE(offset)) : buffer.readBigUInt64LE(offset);
}

function isValidWin32Pid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
}

function filetimeToUnixSec(filetime: bigint): number | null {
  if (filetime <= WINDOWS_TO_UNIX_EPOCH_TICKS) return null;
  const seconds = Number((filetime - WINDOWS_TO_UNIX_EPOCH_TICKS + HALF_SECOND_TICKS) / TICKS_PER_SECOND);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function dotnetTicksToUnixSec(raw: string): number | null {
  const match = /^win32:(\d+)$/.exec(raw);
  if (!match) return null;
  const ticks = BigInt(match[1]!);
  if (ticks <= DOTNET_TO_UNIX_EPOCH_TICKS) return null;
  const seconds = Number((ticks - DOTNET_TO_UNIX_EPOCH_TICKS + HALF_SECOND_TICKS) / TICKS_PER_SECOND);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function readCommandLineFromHandle(api: Win32ProcessApi, handle: NativeHandle): string | null {
  const neededBuf = Buffer.alloc(4);
  api.ntQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, null, 0, neededBuf);
  let size = neededBuf.readUInt32LE(0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (size < api.unicodeHeaderSize || size > MAX_COMMAND_LINE_BYTES) return null;
    const buffer = Buffer.alloc(size);
    const status = api.ntQueryInformationProcess(
      handle,
      PROCESS_COMMAND_LINE_INFORMATION,
      buffer,
      size,
      neededBuf,
    );
    const returnedNeeded = neededBuf.readUInt32LE(0);
    if (status === 0 && returnedNeeded <= size) {
      const length = buffer.readUInt16LE(0);
      const maxLength = buffer.readUInt16LE(2);
      const stringPtr = readPointer(buffer, api.unicodeBufferOffset, api.ptrSize);
      const basePtr = BigInt(api.koffi.address(buffer));
      const offset = Number(stringPtr - basePtr);
      if (
        length === 0
        || length % 2 !== 0
        || length > maxLength
        || length > size
        || offset < api.unicodeHeaderSize
        || offset > size - length
      ) {
        return null;
      }
      return buffer.toString('utf16le', offset, offset + length);
    }
    if (returnedNeeded <= size || returnedNeeded > MAX_COMMAND_LINE_BYTES) return null;
    size = returnedNeeded;
  }
  return null;
}

function isHandleExited(api: Win32ProcessApi, handle: NativeHandle): boolean {
  const creation = Buffer.alloc(8);
  const exit = Buffer.alloc(8);
  const kernel = Buffer.alloc(8);
  const user = Buffer.alloc(8);
  if (api.getProcessTimes(handle, creation, exit, kernel, user) && exit.readBigUInt64LE(0) !== 0n) {
    return true;
  }
  const exitCode = Buffer.alloc(4);
  return Boolean(api.getExitCodeProcess(handle, exitCode)) && exitCode.readUInt32LE(0) !== STILL_ACTIVE;
}

function isHandleAntimalwareLight(api: Win32ProcessApi, handle: NativeHandle): boolean {
  const level = Buffer.alloc(4);
  return Boolean(api.getProcessInformation(handle, PROCESS_PROTECTION_LEVEL_INFO, level, 4))
    && level.readUInt32LE(0) === PROTECTION_LEVEL_ANTIMALWARE_LIGHT;
}

function readCurrentUserTokenInfo(api: Win32ProcessApi): { buffer: Buffer; sidPtr: bigint } | null {
  const tokenBuf = Buffer.alloc(api.ptrSize);
  if (!api.openProcessToken(api.getCurrentProcess(), TOKEN_QUERY, tokenBuf)) return null;
  const tokenHandle = readPointer(tokenBuf, 0, api.ptrSize);
  if (tokenHandle === 0n) return null;
  try {
    const lengthBuf = Buffer.alloc(4);
    api.getTokenInformation(tokenHandle, TOKEN_USER, null, 0, lengthBuf);
    const length = lengthBuf.readUInt32LE(0);
    if (length < api.ptrSize || length > MAX_COMMAND_LINE_BYTES) return null;
    const buffer = Buffer.alloc(length);
    if (!api.getTokenInformation(tokenHandle, TOKEN_USER, buffer, length, lengthBuf)) return null;
    const sidPtr = readPointer(buffer, 0, api.ptrSize);
    return sidPtr === 0n ? null : { buffer, sidPtr };
  } finally {
    api.closeHandle(tokenHandle);
  }
}

export function readWindowsProcessStartTimeSec(pid: number): number | null | undefined {
  if (process.platform !== 'win32') return undefined;
  if (!isValidWin32Pid(pid)) return null;
  const api = loadWin32ProcessApi();
  if (api) {
    const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (isNullHandle(handle)) return null;
    try {
      const creation = Buffer.alloc(8);
      const exit = Buffer.alloc(8);
      const kernel = Buffer.alloc(8);
      const user = Buffer.alloc(8);
      if (!api.getProcessTimes(handle, creation, exit, kernel, user)) return null;
      if (exit.readBigUInt64LE(0) !== 0n) return null;
      return filetimeToUnixSec(creation.readBigUInt64LE(0));
    } finally {
      api.closeHandle(handle);
    }
  }
  const addon = loadStartTimeAddon();
  if (addon) {
    try {
      const raw = addon.getProcessStartTime(pid);
      return raw === null ? null : dotnetTicksToUnixSec(raw);
    } catch {
      return null;
    }
  }
  return undefined;
}

export function readWindowsProcessCommandLine(pid: number): WindowsCommandLineProbe | undefined {
  if (process.platform !== 'win32') return undefined;
  if (!isValidWin32Pid(pid)) return { status: 'unreadable' };
  const api = loadWin32ProcessApi();
  if (!api) return undefined;
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (isNullHandle(handle)) return { status: 'unreadable' };
  try {
    const raw = readCommandLineFromHandle(api, handle);
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text.length > 0 ? { status: 'text', text } : { status: 'unreadable' };
  } finally {
    api.closeHandle(handle);
  }
}

interface WtsProcessRow {
  ProcessId: number;
  pUserSid: NativeHandle;
}

export function readWindowsRecoveryProcessInventory(deadline: number): string[] | null | undefined {
  if (process.platform !== 'win32') return undefined;
  const api = loadWin32ProcessApi();
  if (!api) return undefined;
  if (Date.now() >= deadline) return null;
  const currentUser = readCurrentUserTokenInfo(api);
  if (!currentUser) return null;
  const ptrBuf = Buffer.alloc(api.ptrSize);
  const countBuf = Buffer.alloc(4);
  if (!api.wtsEnumerateProcesses(0, 0, 1, ptrBuf, countBuf)) return null;
  const listPtr = readPointer(ptrBuf, 0, api.ptrSize);
  const totalCount = countBuf.readUInt32LE(0);
  if (listPtr === 0n || totalCount === 0) {
    if (listPtr !== 0n) api.wtsFreeMemory(listPtr);
    return null;
  }
  const ownedPids: number[] = [];
  let sawSelf = false;
  try {
    const rows = api.koffi.decode(
      listPtr,
      api.koffi.array(api.wtsProcessInfoType, totalCount),
    ) as WtsProcessRow[];
    for (const row of rows) {
      if (row.pUserSid && !isNullHandle(row.pUserSid) && api.equalSid(row.pUserSid, currentUser.sidPtr)) {
        if (!isValidWin32Pid(row.ProcessId)) return null;
        ownedPids.push(row.ProcessId);
        if (row.ProcessId === process.pid) sawSelf = true;
      }
    }
  } finally {
    api.wtsFreeMemory(listPtr);
  }
  void currentUser.buffer.byteLength;
  if (!sawSelf || ownedPids.length === 0) return null;

  let expectedCount = ownedPids.length;
  const commands: string[] = [];
  for (const pid of ownedPids) {
    if (Date.now() >= deadline) return null;
    const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (isNullHandle(handle)) {
      if (api.getLastError() === ERROR_INVALID_PARAMETER) {
        expectedCount -= 1;
        continue;
      }
      return null;
    }
    try {
      const command = readCommandLineFromHandle(api, handle);
      if (command && command.trim().length > 0) {
        commands.push(command);
        continue;
      }
      if (isHandleExited(api, handle) || isHandleAntimalwareLight(api, handle)) {
        expectedCount -= 1;
        continue;
      }
      return null;
    } finally {
      api.closeHandle(handle);
    }
  }
  if (expectedCount < 0 || commands.length !== expectedCount) return null;
  return commands;
}
