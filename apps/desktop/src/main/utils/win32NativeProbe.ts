import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../logger.js';
import { describeErrorChain } from './errorChain.js';

export const FILETIME_TO_DOTNET_TICKS_OFFSET = 504_911_232_000_000_000n;
const WIN32_FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
export const TH32CS_SNAPPROCESS = 0x00000002;
export const PROCESS_TERMINATE = 0x0001;
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
export const SYNCHRONIZE = 0x00100000;
export const PROCESS_BASIC_INFORMATION = 0;
export const PROCESS_COMMAND_LINE_INFORMATION = 60;
export const MAX_PATH_CHARS = 260;

const ERROR_ACCESS_DENIED = 5;
const ERROR_NO_MORE_FILES = 18;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NO_DATA = 232;
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const MIB_TCP_STATE_LISTEN = 2;
const TCP4_ROW_BYTES = 24;
const TCP6_ROW_BYTES = 56;
const INITIAL_TCP_TABLE_BYTES = 64 * 1024;
const MAX_TCP_TABLE_BYTES = 16 * 1024 * 1024;
const MAX_TCP_TABLE_GROW_ATTEMPTS = 4;
const WAIT_OBJECT_0 = 0x00000000;
const WAIT_TIMEOUT = 0x00000102;
const DEFAULT_PINNED_EXIT_WAIT_MS = 1000;
const MAX_DESCENDANT_SWEEP_PASSES = 3;
const MAX_WINDOWS_PID = 0xffffffff;
const INITIAL_COMMAND_LINE_BUFFER_BYTES = 8 * 1024;
const MAX_COMMAND_LINE_BUFFER_BYTES = 1024 * 1024;
const MAX_IMAGE_NAME_CHARS = 32 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const INVALID_HANDLE_VALUES = new Set<bigint>([0n, -1n, 0xffffffffn, 0xffffffffffffffffn]);
const PATH_ROOT_RE =
  /(?:\\\\\?\\(?:UNC\\)?|\\\\[^\\/\s]|(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|(?:^|[\s(['":=])\/(?:Users|home|private|var|tmp|opt|usr|etc|Library|Applications|System|Volumes|mnt|srv|root|proc|run|nix|workspace|workspaces|app|data)(?:\/|$))/i;
const REQUIRE_STACK_ITEM_SPLIT_RE = /(?= - (?:\\\\|[A-Za-z]:[\\/]|\/))/;
const SAFE_DIAGNOSTIC_BASENAME_RE =
  /^[A-Za-z0-9._-]+\.(?:node|dll|exe|js|mjs|cjs|ts|mts|ps1|cmd|bat|so|dylib)$/i;

function redactSingleDiagnosticSegment(segment: string): string {
  const match = PATH_ROOT_RE.exec(segment);
  if (!match) return segment;
  let start = match.index;
  if (match[0].length > 1 && /^[\s(['":=]/.test(match[0])) {
    start += 1;
  }
  const before = segment.slice(0, start);
  const rawPath = segment.slice(start);
  const closingQuote =
    rawPath.endsWith("'") && before.endsWith("'")
      ? "'"
      : rawPath.endsWith('"') && before.endsWith('"')
        ? '"'
        : '';
  const trimmed = rawPath.replace(/['"`)\],;.\s]+$/, '');
  const sep = trimmed.includes('\\') ? '\\' : '/';
  const lastSep = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (lastSep >= 0) {
    const prefix = trimmed.slice(0, lastSep);
    const leaf = trimmed.slice(lastSep + 1);
    const parentSeg = prefix.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase();
    const isUncRoot = /^\\\\(?:\?\\UNC\\)?[^\\/]+$/i.test(prefix);
    if (
      !isUncRoot &&
      parentSeg !== 'users' &&
      parentSeg !== 'home' &&
      SAFE_DIAGNOSTIC_BASENAME_RE.test(leaf)
    ) {
      return `${before}...${sep}${leaf}${closingQuote}`;
    }
  }
  return `${before}<redacted-path>${closingQuote}`;
}

export function redactDiagnosticPaths(text: string): string {
  return text
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((line) =>
      line
        .split(' <- ')
        .map((part) =>
          part
            .split(REQUIRE_STACK_ITEM_SPLIT_RE)
            .map(redactSingleDiagnosticSegment)
            .join(''),
        )
        .join(' <- '),
    )
    .join(' ');
}

function sanitizeErrorForDiagnostics(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error) || depth > 4) {
    return typeof err === 'string' ? redactDiagnosticPaths(err) : err;
  }
  if (err instanceof SyntaxError || err.name === 'SyntaxError') {
    return err;
  }
  const safeMessage = redactDiagnosticPaths(err.message);
  const clone =
    err instanceof AggregateError && Array.isArray(err.errors)
      ? new AggregateError(
          err.errors.slice(0, 5).map((item) => sanitizeErrorForDiagnostics(item, depth + 1)),
          safeMessage,
        )
      : new Error(safeMessage);
  clone.name = err.name;
  const source = err as NodeJS.ErrnoException & { cause?: unknown };
  const target = clone as NodeJS.ErrnoException & { cause?: unknown };
  if (source.code !== undefined) target.code = source.code;
  if (source.errno !== undefined) target.errno = source.errno;
  if (source.cause !== undefined) {
    target.cause = sanitizeErrorForDiagnostics(source.cause, depth + 1);
  }
  return clone;
}

export function describeSafeWin32Error(err: unknown): string {
  return redactDiagnosticPaths(describeErrorChain(sanitizeErrorForDiagnostics(err)));
}

export type Win32Handle = number | bigint;
export type Win32NativeCall = (...args: unknown[]) => Win32Handle;

export interface Win32NativeLibrary {
  func(signature: string): Win32NativeCall;
}

export interface Win32KoffiBinding {
  load(name: string): Win32NativeLibrary;
  sizeof(type: string): number;
  address?: (value: unknown) => number | bigint;
}

export interface Win32StructLayouts {
  pointerSize: 4 | 8;
  processEntry32W: {
    size: number;
    dwSizeOffset: number;
    pidOffset: number;
    ppidOffset: number;
    exeFileOffset: number;
    exeFileMaxBytes: number;
  };
  processMemoryCounters: {
    size: number;
    cbOffset: number;
    workingSetSizeOffset: number;
  };
  unicodeString: {
    size: number;
    lengthOffset: number;
    maximumLengthOffset: number;
    bufferPointerOffset: number;
  };
  processBasicInformation: {
    size: number;
    uniqueProcessIdOffset: number;
    inheritedFromUniqueProcessIdOffset: number;
  };
}

export interface Win32NativeProcessInfo {
  pid: number;
  ppid: number;
  executableName: string;
  executablePath: string | null;
  commandLine: string | null;
  creationTimeTicks: string | null;
  workingSetBytes: number;
  cpuTime100ns: number | null;
}

export interface ListWin32ProcessesOptions {
  includeMemory?: boolean;
  includeCommandLine?: boolean;
  includeExecutablePath?: boolean;
}

export type Win32NativeProcessIdentityResult =
  | {
      status: 'ok';
      creationTimeTicks: string;
      executablePath: string;
      commandLine: string;
    }
  | { status: 'missing' }
  | { status: 'fallback' };

export type Win32NativeProcessLaunchInfoResult =
  | {
      status: 'ok';
      createdAtMs: number;
      executablePath: string;
      commandLine: string;
      sessionId: number;
      currentSessionId: number;
    }
  | { status: 'missing' }
  | { status: 'fallback' };

export type Win32NativeProcessCreationTimeResult =
  | { status: 'ok'; createdAtMs: number }
  | { status: 'missing' }
  | { status: 'fallback' };

export interface Win32PinnedProcessIdentity {
  start: string;
  executable: string;
  commandHash: string;
}

export type Win32NativePinnedKillResult =
  | { status: 'terminated' }
  | { status: 'not-found' }
  | { status: 'identity-mismatch' }
  | { status: 'timeout'; reason: string }
  | { status: 'failed'; reason: string }
  | { status: 'fallback'; reason: string };

export interface Win32NativeProbe {
  listLogicalDriveRoots(): string[] | null;
  listProcesses(options?: ListWin32ProcessesOptions): Win32NativeProcessInfo[] | null;
  listLoopbackTcpListenerPids(port: number): number[] | null;
  readProcessIdentity(pid: number): Win32NativeProcessIdentityResult;
  readProcessLaunchInfo(pid: number): Win32NativeProcessLaunchInfoResult;
  readProcessCreationTimeMs(pid: number): Win32NativeProcessCreationTimeResult;
  terminatePinnedProcessTree(
    pid: number,
    expected: Win32PinnedProcessIdentity,
    options?: { exitWaitMs?: number },
  ): Win32NativePinnedKillResult;
}

interface LoadedWin32Api {
  pointerSize: 4 | 8;
  layouts: Win32StructLayouts;
  bufferAddress: ((value: unknown) => number | bigint) | null;
  getLogicalDrives: Win32NativeCall;
  createToolhelp32Snapshot: Win32NativeCall;
  process32FirstW: Win32NativeCall;
  process32NextW: Win32NativeCall;
  openProcess: Win32NativeCall;
  getLastError: Win32NativeCall;
  setLastError: Win32NativeCall;
  getProcessTimes: Win32NativeCall;
  queryFullProcessImageNameW: Win32NativeCall;
  processIdToSessionId: Win32NativeCall | null;
  getExtendedTcpTable: Win32NativeCall | null;
  getProcessMemoryInfo: Win32NativeCall | null;
  ntQueryInformationProcess: Win32NativeCall | null;
  ntQueryInformationProcessError: string | null;
  terminateProcess: Win32NativeCall | null;
  terminateProcessError: string | null;
  waitForSingleObject: Win32NativeCall | null;
  waitForSingleObjectError: string | null;
  closeHandle: Win32NativeCall;
}

interface Win32ProbeLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

interface HandleCleanupCollector {
  failedCount: number;
  firstFailure: string | null;
}

interface ProcessScanScratch {
  entryBuffer: Buffer;
  memoryBuffer: Buffer;
  creationTime: Buffer;
  exitTime: Buffer;
  kernelTime: Buffer;
  userTime: Buffer;
  imageNameBuffer: Buffer | null;
  imageNameChars: Buffer;
  commandLineBuffer: Buffer;
  returnLength: Buffer;
}

const STRUCT_LAYOUTS_64: Win32StructLayouts = {
  pointerSize: 8,
  processEntry32W: {
    size: 568,
    dwSizeOffset: 0,
    pidOffset: 8,
    ppidOffset: 32,
    exeFileOffset: 44,
    exeFileMaxBytes: MAX_PATH_CHARS * 2,
  },
  processMemoryCounters: {
    size: 72,
    cbOffset: 0,
    workingSetSizeOffset: 16,
  },
  unicodeString: {
    size: 16,
    lengthOffset: 0,
    maximumLengthOffset: 2,
    bufferPointerOffset: 8,
  },
  processBasicInformation: {
    size: 48,
    uniqueProcessIdOffset: 32,
    inheritedFromUniqueProcessIdOffset: 40,
  },
};

const STRUCT_LAYOUTS_32: Win32StructLayouts = {
  pointerSize: 4,
  processEntry32W: {
    size: 556,
    dwSizeOffset: 0,
    pidOffset: 8,
    ppidOffset: 24,
    exeFileOffset: 36,
    exeFileMaxBytes: MAX_PATH_CHARS * 2,
  },
  processMemoryCounters: {
    size: 40,
    cbOffset: 0,
    workingSetSizeOffset: 12,
  },
  unicodeString: {
    size: 8,
    lengthOffset: 0,
    maximumLengthOffset: 2,
    bufferPointerOffset: 4,
  },
  processBasicInformation: {
    size: 24,
    uniqueProcessIdOffset: 16,
    inheritedFromUniqueProcessIdOffset: 20,
  },
};

export function getWin32StructLayouts(pointerSize: 4 | 8): Win32StructLayouts {
  return pointerSize === 8 ? STRUCT_LAYOUTS_64 : STRUCT_LAYOUTS_32;
}

export function decodeWin32LogicalDriveMask(mask: number): string[] {
  const roots: string[] = [];
  const unsigned = mask >>> 0;
  for (let bit = 0; bit < 26; bit += 1) {
    if ((unsigned & (1 << bit)) !== 0) {
      roots.push(`${String.fromCharCode(65 + bit)}:\\`);
    }
  }
  return roots;
}

export function normalizeWin32ExecutablePath(executable: string): string {
  let normalized = executable;
  if (normalized.toLowerCase().startsWith('\\\\?\\unc\\')) {
    normalized = `\\${normalized.slice(7)}`;
  } else if (normalized.startsWith('\\\\?\\')) {
    normalized = normalized.slice(4);
  }
  return path.win32.normalize(normalized).toLowerCase();
}

export function fileTimeToDotNetTicks(fileTime: bigint): string | null {
  if (fileTime <= 0n) return null;
  return (fileTime + FILETIME_TO_DOTNET_TICKS_OFFSET).toString();
}

export function fileTimeToUnixMs(fileTime: bigint): number | null {
  if (fileTime <= WIN32_FILETIME_UNIX_EPOCH) return null;
  const ms = (fileTime - WIN32_FILETIME_UNIX_EPOCH) / 10_000n;
  if (ms <= 0n || ms > MAX_SAFE_BIGINT) return null;
  return Number(ms);
}

function decodeNetworkPort(rawPortDword: number): number {
  const low = rawPortDword & 0xffff;
  return ((low & 0xff) << 8) | ((low >> 8) & 0xff);
}

export function parseWin32Tcp4LoopbackListenerPids(
  buffer: Buffer,
  targetPort: number,
): number[] | null {
  if (buffer.length < 4) return null;
  const count = buffer.readUInt32LE(0);
  if (4 + count * TCP4_ROW_BYTES > buffer.length) return null;
  const pids = new Set<number>();
  for (let i = 0; i < count; i += 1) {
    const offset = 4 + i * TCP4_ROW_BYTES;
    if (buffer.readUInt32LE(offset) !== MIB_TCP_STATE_LISTEN) continue;
    if (decodeNetworkPort(buffer.readUInt32LE(offset + 8)) !== targetPort) continue;
    const b0 = buffer[offset + 4];
    const b1 = buffer[offset + 5];
    const b2 = buffer[offset + 6];
    const b3 = buffer[offset + 7];
    const isLoopbackOrAny =
      (b0 === 127 && b1 === 0 && b2 === 0 && b3 === 1) ||
      (b0 === 0 && b1 === 0 && b2 === 0 && b3 === 0);
    if (!isLoopbackOrAny) continue;
    const pid = buffer.readUInt32LE(offset + 20);
    if (pid > 0) pids.add(pid);
  }
  return [...pids];
}

export function parseWin32Tcp6LoopbackListenerPids(
  buffer: Buffer,
  targetPort: number,
): number[] | null {
  if (buffer.length < 4) return null;
  const count = buffer.readUInt32LE(0);
  if (4 + count * TCP6_ROW_BYTES > buffer.length) return null;
  const pids = new Set<number>();
  for (let i = 0; i < count; i += 1) {
    const offset = 4 + i * TCP6_ROW_BYTES;
    if (buffer.readUInt32LE(offset + 48) !== MIB_TCP_STATE_LISTEN) continue;
    if (decodeNetworkPort(buffer.readUInt32LE(offset + 20)) !== targetPort) continue;
    let prefixZero = true;
    for (let j = 0; j < 15; j += 1) {
      if (buffer[offset + j] !== 0) {
        prefixZero = false;
        break;
      }
    }
    const lastByte = buffer[offset + 15];
    if (!prefixZero || (lastByte !== 0 && lastByte !== 1)) continue;
    const pid = buffer.readUInt32LE(offset + 52);
    if (pid > 0) pids.add(pid);
  }
  return [...pids];
}

export function readUtf16ZeroTerminated(buffer: Buffer, offset: number, maxBytes: number): string {
  const limit = Math.min(buffer.length, offset + maxBytes);
  let end = offset;
  while (end + 1 < limit && (buffer[end] !== 0 || buffer[end + 1] !== 0)) {
    end += 2;
  }
  return buffer.toString('utf16le', offset, end);
}

function readPointerBigInt(buffer: Buffer, offset: number, pointerSize: 4 | 8): bigint {
  return pointerSize === 8 ? buffer.readBigUInt64LE(offset) : BigInt(buffer.readUInt32LE(offset));
}

function readSizeT(buffer: Buffer, offset: number, pointerSize: 4 | 8): number {
  if (pointerSize === 8) {
    const value = buffer.readBigUInt64LE(offset);
    return value <= MAX_SAFE_BIGINT ? Number(value) : Number.MAX_SAFE_INTEGER;
  }
  return buffer.readUInt32LE(offset);
}

function isInvalidHandle(handle: Win32Handle): boolean {
  try {
    return INVALID_HANDLE_VALUES.has(BigInt(handle));
  } catch {
    return true;
  }
}

export function extractUnicodeStringFromBuffer(
  buffer: Buffer,
  pointerSize: 4 | 8,
  bufferAddress: bigint | null = null,
): string | null {
  const layout = getWin32StructLayouts(pointerSize).unicodeString;
  if (buffer.length < layout.size) return null;
  const byteLength = buffer.readUInt16LE(layout.lengthOffset);
  if (byteLength === 0 || (byteLength & 1) !== 0) return null;
  const dataPointer = readPointerBigInt(buffer, layout.bufferPointerOffset, pointerSize);
  let stringOffset = layout.size;
  if (bufferAddress !== null && dataPointer >= bufferAddress) {
    const delta = dataPointer - bufferAddress;
    if (
      delta >= BigInt(layout.size) &&
      delta + BigInt(byteLength) <= BigInt(buffer.length)
    ) {
      stringOffset = Number(delta);
    }
  }
  if (stringOffset + byteLength > buffer.length) return null;
  const decoded = buffer.toString('utf16le', stringOffset, stringOffset + byteLength);
  const nulIndex = decoded.indexOf('\0');
  const clean = nulIndex >= 0 ? decoded.slice(0, nulIndex) : decoded;
  return clean.length > 0 ? clean : null;
}

export function formatWin32ProcessTableForAgentScan(
  rows: readonly Win32NativeProcessInfo[],
): string {
  const lines: string[] = [];
  for (const row of rows) {
    const cmd = (row.commandLine || row.executablePath || row.executableName || '').replace(
      /\r|\n/g,
      ' ',
    );
    const cpu = row.cpuTime100ns === null ? '' : String(row.cpuTime100ns);
    const created = row.creationTimeTicks ?? '';
    lines.push(`${row.pid}|${row.ppid}|${row.workingSetBytes}|${cpu}|${created}|${row.executablePath ?? ''}|${cmd}`);
  }
  return lines.join('\n');
}

function loadDefaultKoffi(): Win32KoffiBinding {
  const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
  return createRequire(filename)('koffi') as Win32KoffiBinding;
}

function bindWin32Api(ffi: Win32KoffiBinding): LoadedWin32Api {
  const rawPointerSize = ffi.sizeof('void *');
  if (rawPointerSize !== 8 && rawPointerSize !== 4) {
    throw new Error(`Unsupported Win32 pointer size: ${rawPointerSize}`);
  }
  const pointerSize: 4 | 8 = rawPointerSize;
  const kernel32 = ffi.load('kernel32.dll');
  let getProcessMemoryInfo: Win32NativeCall | null = null;
  try {
    getProcessMemoryInfo = kernel32.func('int K32GetProcessMemoryInfo(intptr_t, void *, uint32_t)');
  } catch {
    try {
      getProcessMemoryInfo = ffi
        .load('psapi.dll')
        .func('int GetProcessMemoryInfo(intptr_t, void *, uint32_t)');
    } catch {
      getProcessMemoryInfo = null;
    }
  }
  let ntQueryInformationProcess: Win32NativeCall | null = null;
  let ntQueryInformationProcessError: string | null = null;
  try {
    ntQueryInformationProcess = ffi
      .load('ntdll.dll')
      .func('int32_t NtQueryInformationProcess(intptr_t, uint32_t, void *, uint32_t, void *)');
  } catch (err) {
    ntQueryInformationProcess = null;
    ntQueryInformationProcessError = describeSafeWin32Error(err);
  }
  let terminateProcess: Win32NativeCall | null = null;
  let terminateProcessError: string | null = null;
  try {
    terminateProcess = kernel32.func('int TerminateProcess(intptr_t, uint32_t)');
  } catch (err) {
    terminateProcess = null;
    terminateProcessError = describeSafeWin32Error(err);
  }
  let waitForSingleObject: Win32NativeCall | null = null;
  let waitForSingleObjectError: string | null = null;
  try {
    waitForSingleObject = kernel32.func('uint32_t WaitForSingleObject(intptr_t, uint32_t)');
  } catch (err) {
    waitForSingleObject = null;
    waitForSingleObjectError = describeSafeWin32Error(err);
  }
  let processIdToSessionId: Win32NativeCall | null = null;
  try {
    processIdToSessionId = kernel32.func('int ProcessIdToSessionId(uint32_t, void *)');
  } catch {
    processIdToSessionId = null;
  }
  let getExtendedTcpTable: Win32NativeCall | null = null;
  try {
    getExtendedTcpTable = ffi
      .load('iphlpapi.dll')
      .func('uint32_t GetExtendedTcpTable(void *, void *, int, uint32_t, uint32_t, uint32_t)');
  } catch {
    getExtendedTcpTable = null;
  }
  return {
    pointerSize,
    layouts: getWin32StructLayouts(pointerSize),
    bufferAddress: typeof ffi.address === 'function' ? ffi.address.bind(ffi) : null,
    getLogicalDrives: kernel32.func('uint32_t GetLogicalDrives()'),
    createToolhelp32Snapshot: kernel32.func(
      'intptr_t CreateToolhelp32Snapshot(uint32_t, uint32_t)',
    ),
    process32FirstW: kernel32.func('int Process32FirstW(intptr_t, void *)'),
    process32NextW: kernel32.func('int Process32NextW(intptr_t, void *)'),
    openProcess: kernel32.func('intptr_t OpenProcess(uint32_t, int, uint32_t)'),
    getLastError: kernel32.func('uint32_t GetLastError()'),
    setLastError: kernel32.func('void SetLastError(uint32_t)'),
    getProcessTimes: kernel32.func(
      'int GetProcessTimes(intptr_t, void *, void *, void *, void *)',
    ),
    queryFullProcessImageNameW: kernel32.func(
      'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)',
    ),
    processIdToSessionId,
    getExtendedTcpTable,
    getProcessMemoryInfo,
    ntQueryInformationProcess,
    ntQueryInformationProcessError,
    terminateProcess,
    terminateProcessError,
    waitForSingleObject,
    waitForSingleObjectError,
    closeHandle: kernel32.func('int CloseHandle(intptr_t)'),
  };
}

function createHandleCleanupCollector(): HandleCleanupCollector {
  return { failedCount: 0, firstFailure: null };
}

function closeHandleTracked(
  native: LoadedWin32Api,
  handle: Win32Handle,
  collector: HandleCleanupCollector,
): void {
  try {
    native.setLastError(0);
    if (Number(native.closeHandle(handle)) === 0) {
      const errCode = Number(native.getLastError());
      collector.failedCount += 1;
      collector.firstFailure ??= `close-handle-failed-${errCode}`;
    }
  } catch (err) {
    collector.failedCount += 1;
    collector.firstFailure ??= describeSafeWin32Error(err);
  }
}

function reportHandleCleanupIssues(
  log: Win32ProbeLogger,
  operation: string,
  pid: number,
  collector: HandleCleanupCollector,
): void {
  if (collector.failedCount === 0) return;
  log.warn('win32 handle cleanup failed', {
    operation,
    pid,
    failedCount: collector.failedCount,
    firstFailure: collector.firstFailure,
  });
}

function createIdentityScratch(): ProcessScanScratch {
  return {
    entryBuffer: Buffer.alloc(0),
    memoryBuffer: Buffer.alloc(0),
    creationTime: Buffer.alloc(8),
    exitTime: Buffer.alloc(8),
    kernelTime: Buffer.alloc(8),
    userTime: Buffer.alloc(8),
    imageNameBuffer: null,
    imageNameChars: Buffer.alloc(4),
    commandLineBuffer: Buffer.alloc(INITIAL_COMMAND_LINE_BUFFER_BYTES),
    returnLength: Buffer.alloc(4),
  };
}

type HandleIdentityReadResult =
  | {
      status: 'ok';
      creationFileTime: bigint;
      creationTimeTicks: string;
      executablePath: string;
      commandLine: string;
    }
  | { status: 'missing' }
  | { status: 'fallback'; reason: string };

function checkHandleAlive(
  native: LoadedWin32Api,
  handle: Win32Handle,
): 'alive' | 'exited' | 'failed' {
  if (!native.waitForSingleObject) return 'failed';
  const state = Number(native.waitForSingleObject(handle, 0)) >>> 0;
  if (state === WAIT_TIMEOUT) return 'alive';
  if (state === WAIT_OBJECT_0) return 'exited';
  return 'failed';
}

function readProcessBasicInfo(
  native: LoadedWin32Api,
  handle: Win32Handle,
  returnLength: Buffer,
): { pid: number; ppid: number } | null {
  if (!native.ntQueryInformationProcess) return null;
  const layout = native.layouts.processBasicInformation;
  const buffer = Buffer.alloc(layout.size);
  returnLength.writeUInt32LE(0, 0);
  const status = Number(
    native.ntQueryInformationProcess(
      handle,
      PROCESS_BASIC_INFORMATION,
      buffer,
      buffer.length,
      returnLength,
    ),
  );
  if (status < 0) return null;
  const pid = readPointerBigInt(buffer, layout.uniqueProcessIdOffset, native.pointerSize);
  const ppid = readPointerBigInt(
    buffer,
    layout.inheritedFromUniqueProcessIdOffset,
    native.pointerSize,
  );
  if (pid > BigInt(MAX_WINDOWS_PID) || ppid > BigInt(MAX_WINDOWS_PID)) return null;
  return { pid: Number(pid), ppid: Number(ppid) };
}

function readPinnedHandleIdentity(
  native: LoadedWin32Api,
  handle: Win32Handle,
  scratch: ProcessScanScratch,
): HandleIdentityReadResult {
  const preWait = checkHandleAlive(native, handle);
  if (preWait === 'exited') return { status: 'missing' };
  if (preWait === 'failed') return { status: 'fallback', reason: 'wait-check-failed' };

  scratch.creationTime.fill(0);
  scratch.exitTime.fill(0);
  if (
    Number(
      native.getProcessTimes(
        handle,
        scratch.creationTime,
        scratch.exitTime,
        scratch.kernelTime,
        scratch.userTime,
      ),
    ) === 0
  ) {
    return { status: 'fallback', reason: 'get-process-times-failed' };
  }
  const creationFileTime = scratch.creationTime.readBigUInt64LE(0);
  const creationTimeTicks = fileTimeToDotNetTicks(creationFileTime);
  const executablePath = readProcessImageName(native, handle, scratch);
  const commandLine = readProcessCommandLine(native, handle, scratch);

  const postWait = checkHandleAlive(native, handle);
  if (postWait === 'exited') return { status: 'missing' };
  if (postWait === 'failed') return { status: 'fallback', reason: 'wait-recheck-failed' };

  if (!creationTimeTicks || !executablePath || !commandLine) {
    return { status: 'fallback', reason: 'incomplete-native-identity' };
  }
  return { status: 'ok', creationFileTime, creationTimeTicks, executablePath, commandLine };
}

function matchesPinnedIdentity(
  actual: { creationTimeTicks: string; executablePath: string; commandLine: string },
  expected: Win32PinnedProcessIdentity,
): boolean {
  if (actual.creationTimeTicks !== expected.start) return false;
  if (
    normalizeWin32ExecutablePath(actual.executablePath) !==
    normalizeWin32ExecutablePath(expected.executable)
  ) {
    return false;
  }
  const actualHash = createHash('sha256').update(actual.commandLine).digest('hex');
  return actualHash === expected.commandHash;
}

function snapshotProcessChildren(
  native: LoadedWin32Api,
  cleanup: HandleCleanupCollector,
): Map<number, number[]> | null {
  const snapshot = native.createToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (isInvalidHandle(snapshot)) return null;
  const childrenByParent = new Map<number, number[]>();
  const { processEntry32W } = native.layouts;
  const entryBuffer = Buffer.alloc(processEntry32W.size);
  try {
    native.setLastError(0);
    entryBuffer.writeUInt32LE(processEntry32W.size, processEntry32W.dwSizeOffset);
    if (Number(native.process32FirstW(snapshot, entryBuffer)) === 0) {
      return Number(native.getLastError()) === ERROR_NO_MORE_FILES ? childrenByParent : null;
    }
    let hasNext = 0;
    do {
      const childPid = entryBuffer.readUInt32LE(processEntry32W.pidOffset);
      const parentPid = entryBuffer.readUInt32LE(processEntry32W.ppidOffset);
      if (childPid > 0) {
        const list = childrenByParent.get(parentPid);
        if (list) list.push(childPid);
        else childrenByParent.set(parentPid, [childPid]);
      }
      entryBuffer.writeUInt32LE(processEntry32W.size, processEntry32W.dwSizeOffset);
      native.setLastError(0);
      hasNext = Number(native.process32NextW(snapshot, entryBuffer));
    } while (hasNext !== 0);
    return Number(native.getLastError()) === ERROR_NO_MORE_FILES ? childrenByParent : null;
  } finally {
    closeHandleTracked(native, snapshot, cleanup);
  }
}

interface DescendantTarget {
  pid: number;
  handle: Win32Handle;
}

interface CollectDescendantsResult {
  collected: DescendantTarget[];
  failure: string | null;
}

function collectNewDescendants(
  native: LoadedWin32Api,
  childrenByParent: Map<number, number[]>,
  seedPids: readonly number[],
  creationTimeByPid: Map<number, bigint>,
  visitedPids: Set<number>,
  pinnedHandles: Win32Handle[],
  scratch: ProcessScanScratch,
  cleanup: HandleCleanupCollector,
): CollectDescendantsResult {
  const collected: DescendantTarget[] = [];
  let failure: string | null = null;
  const queue = [...seedPids];
  while (queue.length > 0) {
    const parentPid = queue.shift()!;
    const parentCreation = creationTimeByPid.get(parentPid);
    if (parentCreation === undefined) continue;
    const children = childrenByParent.get(parentPid);
    if (!children) continue;
    for (const childPid of children) {
      if (childPid <= 0 || childPid === process.pid || visitedPids.has(childPid)) continue;
      const hasSnapshottedChildren = (childrenByParent.get(childPid)?.length ?? 0) > 0;
      native.setLastError(0);
      const childHandle = native.openProcess(
        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
        0,
        childPid,
      );
      if (isInvalidHandle(childHandle)) {
        const errCode = Number(native.getLastError());
        if (errCode === ERROR_INVALID_PARAMETER) {
          if (hasSnapshottedChildren) {
            failure ??= `descendant-intermediate-missing-${childPid}`;
          }
          continue;
        }
        if (errCode === ERROR_ACCESS_DENIED) {
          native.setLastError(0);
          const queryHandle = native.openProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
            0,
            childPid,
          );
          if (!isInvalidHandle(queryHandle)) {
            try {
              const basic = readProcessBasicInfo(native, queryHandle, scratch.returnLength);
              if (basic && (basic.pid !== childPid || basic.ppid !== parentPid)) {
                if (hasSnapshottedChildren) {
                  failure ??= `descendant-intermediate-replaced-${childPid}`;
                }
                continue;
              }
              scratch.creationTime.fill(0);
              scratch.exitTime.fill(0);
              if (
                Number(
                  native.getProcessTimes(
                    queryHandle,
                    scratch.creationTime,
                    scratch.exitTime,
                    scratch.kernelTime,
                    scratch.userTime,
                  ),
                ) !== 0
              ) {
                const candidateCreation = scratch.creationTime.readBigUInt64LE(0);
                if (candidateCreation > 0n && candidateCreation < parentCreation) continue;
              }
            } finally {
              closeHandleTracked(native, queryHandle, cleanup);
            }
          }
        }
        failure ??= `descendant-open-failed-${childPid}-${errCode}`;
        continue;
      }

      const basic = readProcessBasicInfo(native, childHandle, scratch.returnLength);
      if (!basic) {
        const aliveOnBasicFail = checkHandleAlive(native, childHandle);
        closeHandleTracked(native, childHandle, cleanup);
        if (aliveOnBasicFail !== 'exited') {
          failure ??= `descendant-basic-info-failed-${childPid}`;
        } else if (hasSnapshottedChildren) {
          failure ??= `descendant-intermediate-missing-${childPid}`;
        }
        continue;
      }
      if (basic.pid !== childPid || basic.ppid !== parentPid) {
        closeHandleTracked(native, childHandle, cleanup);
        if (hasSnapshottedChildren) {
          failure ??= `descendant-intermediate-replaced-${childPid}`;
        }
        continue;
      }

      scratch.creationTime.fill(0);
      scratch.exitTime.fill(0);
      if (
        Number(
          native.getProcessTimes(
            childHandle,
            scratch.creationTime,
            scratch.exitTime,
            scratch.kernelTime,
            scratch.userTime,
          ),
        ) === 0
      ) {
        const aliveOnTimesFail = checkHandleAlive(native, childHandle);
        closeHandleTracked(native, childHandle, cleanup);
        if (aliveOnTimesFail !== 'exited') {
          failure ??= `descendant-times-failed-${childPid}`;
        } else if (hasSnapshottedChildren) {
          failure ??= `descendant-intermediate-missing-${childPid}`;
        }
        continue;
      }
      const childCreation = scratch.creationTime.readBigUInt64LE(0);
      if (childCreation === 0n || childCreation < parentCreation) {
        closeHandleTracked(native, childHandle, cleanup);
        continue;
      }
      const childAlive = checkHandleAlive(native, childHandle);
      if (childAlive === 'failed') {
        closeHandleTracked(native, childHandle, cleanup);
        failure ??= `descendant-wait-check-failed-${childPid}`;
        continue;
      }
      pinnedHandles.push(childHandle);
      visitedPids.add(childPid);
      creationTimeByPid.set(childPid, childCreation);
      if (childAlive === 'alive') {
        collected.push({ pid: childPid, handle: childHandle });
      }
      queue.push(childPid);
    }
  }
  return { collected, failure };
}

interface PendingExitConfirmation {
  pid: number;
  handle: Win32Handle;
  terminateErr: number;
}

function terminateDescendantsReverse(
  native: LoadedWin32Api,
  targets: readonly DescendantTarget[],
  pendingConfirm: PendingExitConfirmation[],
): string | null {
  if (!native.terminateProcess) return 'native-terminate-unavailable';
  let failure: string | null = null;
  for (let i = targets.length - 1; i >= 0; i -= 1) {
    const target = targets[i]!;
    native.setLastError(0);
    const ok = Number(native.terminateProcess(target.handle, 1)) !== 0;
    if (ok) {
      pendingConfirm.push({ pid: target.pid, handle: target.handle, terminateErr: 0 });
      continue;
    }
    const errCode = Number(native.getLastError());
    if (errCode === ERROR_ACCESS_DENIED) {
      pendingConfirm.push({ pid: target.pid, handle: target.handle, terminateErr: errCode });
      continue;
    }
    if (checkHandleAlive(native, target.handle) !== 'exited') {
      failure ??= `descendant-terminate-failed-${target.pid}-${errCode}`;
    }
  }
  return failure;
}

function readProcessCommandLine(
  native: LoadedWin32Api,
  handle: Win32Handle,
  scratch: ProcessScanScratch,
): string | null {
  if (!native.ntQueryInformationProcess) return null;
  scratch.returnLength.writeUInt32LE(0, 0);
  let status = Number(
    native.ntQueryInformationProcess(
      handle,
      PROCESS_COMMAND_LINE_INFORMATION,
      scratch.commandLineBuffer,
      scratch.commandLineBuffer.length,
      scratch.returnLength,
    ),
  );
  if (status < 0) {
    const requiredBytes = scratch.returnLength.readUInt32LE(0);
    if (
      requiredBytes > scratch.commandLineBuffer.length &&
      requiredBytes <= MAX_COMMAND_LINE_BUFFER_BYTES
    ) {
      scratch.commandLineBuffer = Buffer.alloc(requiredBytes);
      scratch.returnLength.writeUInt32LE(0, 0);
      status = Number(
        native.ntQueryInformationProcess(
          handle,
          PROCESS_COMMAND_LINE_INFORMATION,
          scratch.commandLineBuffer,
          scratch.commandLineBuffer.length,
          scratch.returnLength,
        ),
      );
    }
  }
  if (status < 0) return null;
  let bufferAddress: bigint | null = null;
  if (native.bufferAddress) {
    try {
      bufferAddress = BigInt(native.bufferAddress(scratch.commandLineBuffer));
    } catch {
      bufferAddress = null;
    }
  }
  return extractUnicodeStringFromBuffer(
    scratch.commandLineBuffer,
    native.pointerSize,
    bufferAddress,
  );
}

function readProcessImageName(
  native: LoadedWin32Api,
  handle: Win32Handle,
  scratch: ProcessScanScratch,
): string | null {
  scratch.imageNameBuffer ??= Buffer.alloc(MAX_IMAGE_NAME_CHARS * 2);
  scratch.imageNameChars.writeUInt32LE(MAX_IMAGE_NAME_CHARS, 0);
  const ok = Number(
    native.queryFullProcessImageNameW(handle, 0, scratch.imageNameBuffer, scratch.imageNameChars),
  );
  if (ok === 0) return null;
  const charCount = scratch.imageNameChars.readUInt32LE(0);
  if (charCount === 0 || charCount > MAX_IMAGE_NAME_CHARS) return null;
  return scratch.imageNameBuffer.toString('utf16le', 0, charCount * 2);
}

export function createWin32NativeProbe(
  options: {
    loadKoffi?: () => Win32KoffiBinding;
    platform?: NodeJS.Platform;
    log?: Win32ProbeLogger;
  } = {},
): Win32NativeProbe {
  const loadKoffi = options.loadKoffi ?? loadDefaultKoffi;
  const log = options.log ?? createLogger('win32-native-probe');
  let cachedApi: LoadedWin32Api | null | undefined;
  let cachedApiLoadError: string | null = null;

  const isWin32 = (): boolean => (options.platform ?? process.platform) === 'win32';

  const getApi = (): LoadedWin32Api | null => {
    if (!isWin32()) return null;
    if (cachedApi !== undefined) return cachedApi;
    try {
      cachedApi = bindWin32Api(loadKoffi());
      cachedApiLoadError = null;
    } catch (err) {
      cachedApi = null;
      cachedApiLoadError = describeSafeWin32Error(err);
    }
    return cachedApi;
  };

  return {
    listLogicalDriveRoots(): string[] | null {
      const native = getApi();
      if (!native) return null;
      try {
        const mask = Number(native.getLogicalDrives()) >>> 0;
        if (mask === 0) return null;
        return decodeWin32LogicalDriveMask(mask);
      } catch {
        return null;
      }
    },

    listProcesses(scanOptions: ListWin32ProcessesOptions = {}): Win32NativeProcessInfo[] | null {
      const native = getApi();
      if (!native) return null;
      const includeMemory = scanOptions.includeMemory ?? true;
      const includeCommandLine = scanOptions.includeCommandLine ?? true;
      const includeExecutablePath = scanOptions.includeExecutablePath ?? true;
      const { processEntry32W, processMemoryCounters } = native.layouts;
      let snapshot: Win32Handle;
      try {
        snapshot = native.createToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      } catch {
        return null;
      }
      if (isInvalidHandle(snapshot)) return null;

      const scratch: ProcessScanScratch = {
        entryBuffer: Buffer.alloc(processEntry32W.size),
        memoryBuffer: Buffer.alloc(processMemoryCounters.size),
        creationTime: Buffer.alloc(8),
        exitTime: Buffer.alloc(8),
        kernelTime: Buffer.alloc(8),
        userTime: Buffer.alloc(8),
        imageNameBuffer: null,
        imageNameChars: Buffer.alloc(4),
        commandLineBuffer: Buffer.alloc(INITIAL_COMMAND_LINE_BUFFER_BYTES),
        returnLength: Buffer.alloc(4),
      };
      const rows: Win32NativeProcessInfo[] = [];

      try {
        scratch.entryBuffer.writeUInt32LE(processEntry32W.size, processEntry32W.dwSizeOffset);
        if (Number(native.process32FirstW(snapshot, scratch.entryBuffer)) === 0) {
          return null;
        }
        do {
          const pid = scratch.entryBuffer.readUInt32LE(processEntry32W.pidOffset);
          const ppid = scratch.entryBuffer.readUInt32LE(processEntry32W.ppidOffset);
          const executableName = readUtf16ZeroTerminated(
            scratch.entryBuffer,
            processEntry32W.exeFileOffset,
            processEntry32W.exeFileMaxBytes,
          );
          let creationTimeTicks: string | null = null;
          let cpuTime100ns: number | null = null;
          let workingSetBytes = 0;
          let executablePath: string | null = null;
          let commandLine: string | null = null;

          if (pid > 0) {
            const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if (!isInvalidHandle(handle)) {
              try {
                if (
                  Number(
                    native.getProcessTimes(
                      handle,
                      scratch.creationTime,
                      scratch.exitTime,
                      scratch.kernelTime,
                      scratch.userTime,
                    ),
                  ) !== 0
                ) {
                  creationTimeTicks = fileTimeToDotNetTicks(
                    scratch.creationTime.readBigUInt64LE(0),
                  );
                  const totalCpu =
                    scratch.kernelTime.readBigUInt64LE(0) + scratch.userTime.readBigUInt64LE(0);
                  cpuTime100ns =
                    totalCpu <= MAX_SAFE_BIGINT ? Number(totalCpu) : Number.MAX_SAFE_INTEGER;
                }
                if (includeMemory && native.getProcessMemoryInfo) {
                  scratch.memoryBuffer.writeUInt32LE(
                    processMemoryCounters.size,
                    processMemoryCounters.cbOffset,
                  );
                  if (
                    Number(
                      native.getProcessMemoryInfo(
                        handle,
                        scratch.memoryBuffer,
                        processMemoryCounters.size,
                      ),
                    ) !== 0
                  ) {
                    workingSetBytes = readSizeT(
                      scratch.memoryBuffer,
                      processMemoryCounters.workingSetSizeOffset,
                      native.pointerSize,
                    );
                  }
                }
                if (includeCommandLine) {
                  commandLine = readProcessCommandLine(native, handle, scratch);
                }
                if (includeExecutablePath || (includeCommandLine && commandLine === null)) {
                  executablePath = readProcessImageName(native, handle, scratch);
                }
              } finally {
                try {
                  native.closeHandle(handle);
                } catch {
                }
              }
            }
          }

          rows.push({
            pid,
            ppid,
            executableName,
            executablePath,
            commandLine,
            creationTimeTicks,
            workingSetBytes,
            cpuTime100ns,
          });
          scratch.entryBuffer.writeUInt32LE(processEntry32W.size, processEntry32W.dwSizeOffset);
        } while (Number(native.process32NextW(snapshot, scratch.entryBuffer)) !== 0);
        return rows;
      } catch {
        return null;
      } finally {
        try {
          native.closeHandle(snapshot);
        } catch {
        }
      }
    },

    readProcessIdentity(pid: number): Win32NativeProcessIdentityResult {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) {
        return { status: 'missing' };
      }
      const native = getApi();
      if (!native || !native.waitForSingleObject) return { status: 'fallback' };
      const cleanup = createHandleCleanupCollector();
      try {
        native.setLastError(0);
        const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
        if (isInvalidHandle(handle)) {
          return Number(native.getLastError()) === ERROR_INVALID_PARAMETER
            ? { status: 'missing' }
            : { status: 'fallback' };
        }
        try {
          const identity = readPinnedHandleIdentity(native, handle, createIdentityScratch());
          if (identity.status === 'ok') {
            return {
              status: 'ok',
              creationTimeTicks: identity.creationTimeTicks,
              executablePath: identity.executablePath,
              commandLine: identity.commandLine,
            };
          }
          return identity.status === 'missing' ? { status: 'missing' } : { status: 'fallback' };
        } finally {
          closeHandleTracked(native, handle, cleanup);
        }
      } catch (err) {
        log.warn('win32 native process identity read failed', {
          pid,
          error: describeSafeWin32Error(err),
        });
        return { status: 'fallback' };
      } finally {
        reportHandleCleanupIssues(log, 'readProcessIdentity', pid, cleanup);
      }
    },

    listLoopbackTcpListenerPids(port: number): number[] | null {
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
      const native = getApi();
      if (!native || !native.getExtendedTcpTable) return null;
      const getTable = native.getExtendedTcpTable;
      const readFamily = (
        af: number,
        parser: (buffer: Buffer, targetPort: number) => number[] | null,
        allowUnsupported: boolean,
      ): number[] | null => {
        const sizeBuf = Buffer.alloc(4);
        let buffer = Buffer.alloc(INITIAL_TCP_TABLE_BYTES);
        for (let attempt = 0; attempt <= MAX_TCP_TABLE_GROW_ATTEMPTS; attempt += 1) {
          sizeBuf.writeUInt32LE(buffer.length, 0);
          const rc =
            Number(getTable(buffer, sizeBuf, 0, af, TCP_TABLE_OWNER_PID_LISTENER, 0)) >>> 0;
          if (rc === 0) {
            return parser(buffer, port);
          }
          if (rc === ERROR_INSUFFICIENT_BUFFER) {
            const needed = sizeBuf.readUInt32LE(0);
            if (needed <= buffer.length || needed > MAX_TCP_TABLE_BYTES) return null;
            buffer = Buffer.alloc(Math.min(MAX_TCP_TABLE_BYTES, needed + 4096));
            continue;
          }
          if (allowUnsupported && (rc === ERROR_NOT_SUPPORTED || rc === ERROR_NO_DATA)) {
            return [];
          }
          return null;
        }
        return null;
      };
      try {
        const ipv4Pids = readFamily(AF_INET, parseWin32Tcp4LoopbackListenerPids, false);
        if (ipv4Pids === null) return null;
        const ipv6Pids = readFamily(AF_INET6, parseWin32Tcp6LoopbackListenerPids, true);
        if (ipv6Pids === null) return null;
        return [...new Set([...ipv4Pids, ...ipv6Pids])];
      } catch (err) {
        log.warn('win32 native tcp listener table read failed', {
          port,
          error: describeSafeWin32Error(err),
        });
        return null;
      }
    },

    readProcessLaunchInfo(pid: number): Win32NativeProcessLaunchInfoResult {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) {
        return { status: 'missing' };
      }
      const native = getApi();
      if (!native || !native.waitForSingleObject || !native.processIdToSessionId) {
        return { status: 'fallback' };
      }
      const cleanup = createHandleCleanupCollector();
      try {
        const currentSessionBuf = Buffer.alloc(4);
        if (Number(native.processIdToSessionId(process.pid, currentSessionBuf)) === 0) {
          return { status: 'fallback' };
        }
        const currentSessionId = currentSessionBuf.readUInt32LE(0);

        native.setLastError(0);
        const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
        if (isInvalidHandle(handle)) {
          return Number(native.getLastError()) === ERROR_INVALID_PARAMETER
            ? { status: 'missing' }
            : { status: 'fallback' };
        }
        try {
          const identity = readPinnedHandleIdentity(native, handle, createIdentityScratch());
          if (identity.status === 'missing') return { status: 'missing' };
          if (identity.status === 'fallback') return { status: 'fallback' };

          const targetSessionBuf = Buffer.alloc(4);
          if (Number(native.processIdToSessionId(pid, targetSessionBuf)) === 0) {
            return checkHandleAlive(native, handle) === 'exited'
              ? { status: 'missing' }
              : { status: 'fallback' };
          }
          const postAlive = checkHandleAlive(native, handle);
          if (postAlive === 'exited') return { status: 'missing' };
          if (postAlive === 'failed') return { status: 'fallback' };

          const createdAtMs = fileTimeToUnixMs(identity.creationFileTime);
          if (createdAtMs === null) return { status: 'fallback' };
          return {
            status: 'ok',
            createdAtMs,
            executablePath: identity.executablePath,
            commandLine: identity.commandLine,
            sessionId: targetSessionBuf.readUInt32LE(0),
            currentSessionId,
          };
        } finally {
          closeHandleTracked(native, handle, cleanup);
        }
      } catch (err) {
        log.warn('win32 native process launch info read failed', {
          pid,
          error: describeSafeWin32Error(err),
        });
        return { status: 'fallback' };
      } finally {
        reportHandleCleanupIssues(log, 'readProcessLaunchInfo', pid, cleanup);
      }
    },

    readProcessCreationTimeMs(pid: number): Win32NativeProcessCreationTimeResult {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) {
        return { status: 'missing' };
      }
      const native = getApi();
      if (!native || !native.waitForSingleObject) return { status: 'fallback' };
      const cleanup = createHandleCleanupCollector();
      try {
        native.setLastError(0);
        const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
        if (isInvalidHandle(handle)) {
          return Number(native.getLastError()) === ERROR_INVALID_PARAMETER
            ? { status: 'missing' }
            : { status: 'fallback' };
        }
        try {
          const preAlive = checkHandleAlive(native, handle);
          if (preAlive === 'exited') return { status: 'missing' };
          if (preAlive === 'failed') return { status: 'fallback' };

          const creationTime = Buffer.alloc(8);
          const exitTime = Buffer.alloc(8);
          const kernelTime = Buffer.alloc(8);
          const userTime = Buffer.alloc(8);
          if (
            Number(
              native.getProcessTimes(handle, creationTime, exitTime, kernelTime, userTime),
            ) === 0
          ) {
            return { status: 'fallback' };
          }
          const postAlive = checkHandleAlive(native, handle);
          if (postAlive === 'exited') return { status: 'missing' };
          if (postAlive === 'failed') return { status: 'fallback' };

          const createdAtMs = fileTimeToUnixMs(creationTime.readBigUInt64LE(0));
          return createdAtMs === null
            ? { status: 'fallback' }
            : { status: 'ok', createdAtMs };
        } finally {
          closeHandleTracked(native, handle, cleanup);
        }
      } catch (err) {
        log.warn('win32 native process creation time read failed', {
          pid,
          error: describeSafeWin32Error(err),
        });
        return { status: 'fallback' };
      } finally {
        reportHandleCleanupIssues(log, 'readProcessCreationTimeMs', pid, cleanup);
      }
    },

    terminatePinnedProcessTree(
      pid: number,
      expected: Win32PinnedProcessIdentity,
      terminateOptions: { exitWaitMs?: number } = {},
    ): Win32NativePinnedKillResult {
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        pid > MAX_WINDOWS_PID ||
        !/^\d+$/.test(expected.start) ||
        !expected.executable ||
        !/^[0-9a-f]{64}$/.test(expected.commandHash)
      ) {
        return { status: 'failed', reason: 'invalid-process-identity' };
      }
      if (!isWin32()) {
        return { status: 'fallback', reason: 'non-win32-platform' };
      }
      const native = getApi();
      if (!native) {
        return {
          status: 'fallback',
          reason: cachedApiLoadError
            ? `native-win32-load-failed: ${cachedApiLoadError}`
            : 'native-win32-unavailable',
        };
      }
      const { terminateProcess, waitForSingleObject, ntQueryInformationProcess } = native;
      if (!terminateProcess || !waitForSingleObject || !ntQueryInformationProcess) {
        const missingBindings: string[] = [];
        if (!terminateProcess) {
          missingBindings.push(
            native.terminateProcessError
              ? `TerminateProcess(${native.terminateProcessError})`
              : 'TerminateProcess',
          );
        }
        if (!waitForSingleObject) {
          missingBindings.push(
            native.waitForSingleObjectError
              ? `WaitForSingleObject(${native.waitForSingleObjectError})`
              : 'WaitForSingleObject',
          );
        }
        if (!ntQueryInformationProcess) {
          missingBindings.push(
            native.ntQueryInformationProcessError
              ? `NtQueryInformationProcess(${native.ntQueryInformationProcessError})`
              : 'NtQueryInformationProcess',
          );
        }
        return {
          status: 'fallback',
          reason: `native-win32-binding-unavailable: ${missingBindings.join('; ')}`,
        };
      }
      let rootMutationStarted = false;
      const cleanup = createHandleCleanupCollector();
      try {
        native.setLastError(0);
        const rootHandle = native.openProcess(
          PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
          0,
          pid,
        );
        if (isInvalidHandle(rootHandle)) {
          const errCode = Number(native.getLastError());
          if (errCode === ERROR_INVALID_PARAMETER) {
            return { status: 'not-found' };
          }
          if (errCode === ERROR_ACCESS_DENIED) {
            native.setLastError(0);
            const queryHandle = native.openProcess(
              PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
              0,
              pid,
            );
            if (!isInvalidHandle(queryHandle)) {
              try {
                const probed = readPinnedHandleIdentity(
                  native,
                  queryHandle,
                  createIdentityScratch(),
                );
                if (probed.status === 'missing') return { status: 'not-found' };
                if (probed.status === 'ok' && !matchesPinnedIdentity(probed, expected)) {
                  return { status: 'identity-mismatch' };
                }
              } finally {
                closeHandleTracked(native, queryHandle, cleanup);
              }
            }
            return { status: 'fallback', reason: 'open-process-access-denied' };
          }
          return { status: 'fallback', reason: `open-process-failed-${errCode}` };
        }

        const scratch = createIdentityScratch();
        const pinnedHandles: Win32Handle[] = [rootHandle];
        try {
          const identity = readPinnedHandleIdentity(native, rootHandle, scratch);
          if (identity.status === 'missing') {
            return { status: 'not-found' };
          }
          if (identity.status === 'fallback') {
            return { status: 'fallback', reason: identity.reason };
          }
          if (!matchesPinnedIdentity(identity, expected)) {
            return { status: 'identity-mismatch' };
          }

          const firstSnapshot = snapshotProcessChildren(native, cleanup);
          if (firstSnapshot === null) {
            return { status: 'fallback', reason: 'toolhelp-snapshot-failed' };
          }

          const creationTimeByPid = new Map<number, bigint>([[pid, identity.creationFileTime]]);
          const visitedPids = new Set<number>([pid]);
          const initial = collectNewDescendants(
            native,
            firstSnapshot,
            [pid],
            creationTimeByPid,
            visitedPids,
            pinnedHandles,
            scratch,
            cleanup,
          );
          if (initial.failure) {
            return { status: 'fallback', reason: initial.failure };
          }

          const exitWaitMs = terminateOptions.exitWaitMs ?? DEFAULT_PINNED_EXIT_WAIT_MS;
          rootMutationStarted = true;
          native.setLastError(0);
          const rootTerminated = Number(terminateProcess(rootHandle, 1)) !== 0;
          const terminateErr = rootTerminated ? 0 : Number(native.getLastError());
          let rootConfirmedExited = false;
          if (!rootTerminated) {
            const waitBudget = terminateErr === ERROR_ACCESS_DENIED ? exitWaitMs : 0;
            const exitCheck = Number(waitForSingleObject(rootHandle, waitBudget)) >>> 0;
            if (exitCheck !== WAIT_OBJECT_0) {
              return { status: 'failed', reason: `terminate-process-failed-${terminateErr}` };
            }
            rootConfirmedExited = true;
          }

          const pendingConfirm: PendingExitConfirmation[] = [];
          let firstFailure = terminateDescendantsReverse(native, initial.collected, pendingConfirm);

          for (let pass = 1; pass < MAX_DESCENDANT_SWEEP_PASSES; pass += 1) {
            const sweepSnapshot = snapshotProcessChildren(native, cleanup);
            if (sweepSnapshot === null) {
              firstFailure ??= 'descendant-sweep-snapshot-failed';
              break;
            }
            const sweep = collectNewDescendants(
              native,
              sweepSnapshot,
              [...creationTimeByPid.keys()],
              creationTimeByPid,
              visitedPids,
              pinnedHandles,
              scratch,
              cleanup,
            );
            if (sweep.failure) {
              firstFailure ??= sweep.failure;
            }
            if (sweep.collected.length > 0) {
              const termFailure = terminateDescendantsReverse(
                native,
                sweep.collected,
                pendingConfirm,
              );
              if (termFailure) firstFailure ??= termFailure;
            }
            if (sweep.collected.length === 0 || sweep.failure) break;
          }

          const waitDeadlineMs = Date.now() + exitWaitMs;
          if (!rootConfirmedExited) {
            const rootRemainingMs = Math.max(0, waitDeadlineMs - Date.now());
            const waitResult = Number(waitForSingleObject(rootHandle, rootRemainingMs)) >>> 0;
            if (waitResult === WAIT_TIMEOUT) {
              return { status: 'timeout', reason: `wait-for-exit-timeout-${exitWaitMs}ms` };
            }
            if (waitResult !== WAIT_OBJECT_0) {
              return { status: 'failed', reason: `wait-for-exit-failed-${waitResult}` };
            }
          }

          for (const target of pendingConfirm) {
            const remainingMs = Math.max(0, waitDeadlineMs - Date.now());
            const waitResult = Number(waitForSingleObject(target.handle, remainingMs)) >>> 0;
            if (waitResult === WAIT_OBJECT_0) continue;
            if (waitResult === WAIT_TIMEOUT) {
              if (target.terminateErr !== 0) {
                return {
                  status: 'failed',
                  reason: `descendant-terminate-failed-${target.pid}-${target.terminateErr}`,
                };
              }
              return {
                status: 'timeout',
                reason: `descendant-wait-for-exit-timeout-${target.pid}`,
              };
            }
            return {
              status: 'failed',
              reason: `descendant-wait-for-exit-failed-${target.pid}-${waitResult}`,
            };
          }

          if (firstFailure) {
            return { status: 'failed', reason: firstFailure };
          }

          return { status: 'terminated' };
        } finally {
          for (let i = pinnedHandles.length - 1; i >= 0; i -= 1) {
            closeHandleTracked(native, pinnedHandles[i]!, cleanup);
          }
        }
      } catch (err) {
        const reason = describeSafeWin32Error(err);
        return rootMutationStarted
          ? { status: 'failed', reason }
          : { status: 'fallback', reason };
      } finally {
        reportHandleCleanupIssues(log, 'terminatePinnedProcessTree', pid, cleanup);
      }
    },
  };
}

const defaultWin32NativeProbe = createWin32NativeProbe();

export function listWin32LogicalDriveRoots(): string[] | null {
  return defaultWin32NativeProbe.listLogicalDriveRoots();
}

export function listWin32ProcessesNative(
  options?: ListWin32ProcessesOptions,
): Win32NativeProcessInfo[] | null {
  return defaultWin32NativeProbe.listProcesses(options);
}

export function listWin32LoopbackTcpListenerPidsNative(port: number): number[] | null {
  return defaultWin32NativeProbe.listLoopbackTcpListenerPids(port);
}

export function readWin32ProcessIdentityNative(pid: number): Win32NativeProcessIdentityResult {
  return defaultWin32NativeProbe.readProcessIdentity(pid);
}

export function readWin32ProcessLaunchInfoNative(pid: number): Win32NativeProcessLaunchInfoResult {
  return defaultWin32NativeProbe.readProcessLaunchInfo(pid);
}

export function readWin32ProcessCreationTimeMsNative(
  pid: number,
): Win32NativeProcessCreationTimeResult {
  return defaultWin32NativeProbe.readProcessCreationTimeMs(pid);
}

export function terminateWin32PinnedProcessTreeNative(
  pid: number,
  expected: Win32PinnedProcessIdentity,
  options?: { exitWaitMs?: number },
): Win32NativePinnedKillResult {
  return defaultWin32NativeProbe.terminatePinnedProcessTree(pid, expected, options);
}
