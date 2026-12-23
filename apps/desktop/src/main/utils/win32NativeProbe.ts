import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const FILETIME_TO_DOTNET_TICKS_OFFSET = 504_911_232_000_000_000n;
export const PROCESS_SET_QUOTA = 0x0100;
export const TH32CS_SNAPPROCESS = 0x00000002;
export const PROCESS_TERMINATE = 0x0001;
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
export const PROCESS_COMMAND_LINE_INFORMATION = 60;
export const MAX_PATH_CHARS = 260;

const ERROR_INVALID_PARAMETER = 87;
const MAX_WINDOWS_PID = 0xffffffff;
const INITIAL_COMMAND_LINE_BUFFER_BYTES = 8 * 1024;
const MAX_COMMAND_LINE_BUFFER_BYTES = 1024 * 1024;
const MAX_IMAGE_NAME_CHARS = 32 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const INVALID_HANDLE_VALUES = new Set<bigint>([0n, -1n, 0xffffffffn, 0xffffffffffffffffn]);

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

export interface Win32ProcessJob {
  isEmpty(): boolean | null;
  close(): void;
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

export interface Win32NativeProbe {
  listLogicalDriveRoots(): string[] | null;
  listProcesses(options?: ListWin32ProcessesOptions): Win32NativeProcessInfo[] | null;
  createProcessJob(pid: number): Win32ProcessJob | null;
  readProcessIdentity(pid: number): Win32NativeProcessIdentityResult;
}

interface LoadedWin32Api {
  pointerSize: 4 | 8;
  layouts: Win32StructLayouts;
  bufferAddress: ((value: unknown) => number | bigint) | null;
  getLogicalDrives: Win32NativeCall;
  createToolhelp32Snapshot: Win32NativeCall;
  process32FirstW: Win32NativeCall;
  process32NextW: Win32NativeCall;
  createJobObject: Win32NativeCall | null;
  setInformationJobObject: Win32NativeCall | null;
  assignProcessToJobObject: Win32NativeCall | null;
  queryInformationJobObject: Win32NativeCall | null;
  openProcess: Win32NativeCall;
  getLastError: Win32NativeCall;
  setLastError: Win32NativeCall;
  getProcessTimes: Win32NativeCall;
  queryFullProcessImageNameW: Win32NativeCall;
  getProcessMemoryInfo: Win32NativeCall | null;
  ntQueryInformationProcess: Win32NativeCall | null;
  closeHandle: Win32NativeCall;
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
};

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_BYTES = 48;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_BYTES_32 = 104;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_BYTES_64 = 128;
const JOB_OBJECT_LIMIT_FLAGS_OFFSET = 16;
const JOB_OBJECT_ACTIVE_PROCESSES_OFFSET = 40;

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

export function fileTimeToDotNetTicks(fileTime: bigint): string | null {
  if (fileTime <= 0n) return null;
  return (fileTime + FILETIME_TO_DOTNET_TICKS_OFFSET).toString();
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
    lines.push(`${row.pid}|${row.ppid}|${row.workingSetBytes}|${cpu}|${created}|${cmd}`);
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
  let createJobObject: Win32NativeCall | null = null;
  let setInformationJobObject: Win32NativeCall | null = null;
  let assignProcessToJobObject: Win32NativeCall | null = null;
  let queryInformationJobObject: Win32NativeCall | null = null;
  try {
    createJobObject = kernel32.func('intptr_t CreateJobObjectW(intptr_t, void *)');
    setInformationJobObject = kernel32.func(
      'int SetInformationJobObject(intptr_t, int, void *, uint32_t)',
    );
    assignProcessToJobObject = kernel32.func('int AssignProcessToJobObject(intptr_t, intptr_t)');
    queryInformationJobObject = kernel32.func(
      'int QueryInformationJobObject(intptr_t, int, void *, uint32_t, void *)',
    );
  } catch {
    createJobObject = null;
    setInformationJobObject = null;
    assignProcessToJobObject = null;
    queryInformationJobObject = null;
  }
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
  try {
    ntQueryInformationProcess = ffi
      .load('ntdll.dll')
      .func('int32_t NtQueryInformationProcess(intptr_t, uint32_t, void *, uint32_t, void *)');
  } catch {
    ntQueryInformationProcess = null;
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
    createJobObject,
    setInformationJobObject,
    assignProcessToJobObject,
    queryInformationJobObject,
    openProcess: kernel32.func('intptr_t OpenProcess(uint32_t, int, uint32_t)'),
    getLastError: kernel32.func('uint32_t GetLastError()'),
    setLastError: kernel32.func('void SetLastError(uint32_t)'),
    getProcessTimes: kernel32.func(
      'int GetProcessTimes(intptr_t, void *, void *, void *, void *)',
    ),
    queryFullProcessImageNameW: kernel32.func(
      'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)',
    ),
    getProcessMemoryInfo,
    ntQueryInformationProcess,
    closeHandle: kernel32.func('int CloseHandle(intptr_t)'),
  };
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
  } = {},
): Win32NativeProbe {
  const loadKoffi = options.loadKoffi ?? loadDefaultKoffi;
  let cachedApi: LoadedWin32Api | null | undefined;

  const isWin32 = (): boolean => (options.platform ?? process.platform) === 'win32';

  const getApi = (): LoadedWin32Api | null => {
    if (!isWin32()) return null;
    if (cachedApi !== undefined) return cachedApi;
    try {
      cachedApi = bindWin32Api(loadKoffi());
    } catch {
      cachedApi = null;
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
      if (!native) return { status: 'fallback' };
      try {
        native.setLastError(0);
        const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (isInvalidHandle(handle)) {
          return Number(native.getLastError()) === ERROR_INVALID_PARAMETER
            ? { status: 'missing' }
            : { status: 'fallback' };
        }
        const scratch: ProcessScanScratch = {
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
            ) === 0
          ) {
            return { status: 'fallback' };
          }
          if (scratch.exitTime.readBigUInt64LE(0) !== 0n) {
            return { status: 'missing' };
          }
          const creationTimeTicks = fileTimeToDotNetTicks(scratch.creationTime.readBigUInt64LE(0));
          const executablePath = readProcessImageName(native, handle, scratch);
          const commandLine = readProcessCommandLine(native, handle, scratch);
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
            return { status: 'fallback' };
          }
          if (scratch.exitTime.readBigUInt64LE(0) !== 0n) {
            return { status: 'missing' };
          }
          if (!creationTimeTicks || !executablePath || !commandLine) {
            return { status: 'fallback' };
          }
          return { status: 'ok', creationTimeTicks, executablePath, commandLine };
        } finally {
          try {
            native.closeHandle(handle);
          } catch {
          }
        }
      } catch {
        return { status: 'fallback' };
      }
    },

    createProcessJob(pid: number): Win32ProcessJob | null {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) return null;
      const native = getApi();
      if (
        !native ||
        !native.createJobObject ||
        !native.setInformationJobObject ||
        !native.assignProcessToJobObject ||
        !native.queryInformationJobObject
      ) return null;
      const createJobObject = native.createJobObject;
      const setInformationJobObject = native.setInformationJobObject;
      const assignProcessToJobObject = native.assignProcessToJobObject;
      const queryInformationJobObject = native.queryInformationJobObject;

      const closeHandle = (handle: Win32Handle): void => {
        try {
          native.closeHandle(handle);
        } catch {
          return;
        }
      };
      let job: Win32Handle;
      try {
        job = createJobObject(0, 0);
      } catch {
        return null;
      }
      if (isInvalidHandle(job)) return null;

      let processHandle: Win32Handle;
      try {
        processHandle = native.openProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
      } catch {
        native.closeHandle(job);
        return null;
      }
      if (isInvalidHandle(processHandle)) {
        native.closeHandle(job);
        return null;
      }

      try {
        const limits = Buffer.alloc(
          native.pointerSize === 8
            ? JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_BYTES_64
            : JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_BYTES_32,
        );
        limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_FLAGS_OFFSET);
        if (
          Number(
            setInformationJobObject(
              job,
              JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
              limits,
              limits.length,
            ),
          ) === 0 ||
          Number(assignProcessToJobObject(job, processHandle)) === 0
        ) {
          native.closeHandle(job);
          return null;
        }
      } catch {
        native.closeHandle(job);
        return null;
      } finally {
        closeHandle(processHandle);
      }

      let closed = false;
      return {
        isEmpty(): boolean | null {
          if (closed) return true;
          const accounting = Buffer.alloc(JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_BYTES);
          try {
            if (
              Number(
                queryInformationJobObject(
                  job,
                  JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
                  accounting,
                  accounting.length,
                  0,
                ),
              ) === 0
            ) {
              return null;
            }
            return accounting.readUInt32LE(JOB_OBJECT_ACTIVE_PROCESSES_OFFSET) === 0;
          } catch {
            return null;
          }
        },
        close(): void {
          if (closed) return;
          closed = true;
          closeHandle(job);
        },
      };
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

export function createWin32ProcessJob(pid: number): Win32ProcessJob | null {
  return defaultWin32NativeProbe.createProcessJob(pid);
}

export function readWin32ProcessIdentityNative(pid: number): Win32NativeProcessIdentityResult {
  return defaultWin32NativeProbe.readProcessIdentity(pid);
}
