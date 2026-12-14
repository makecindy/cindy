import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { holdOriginal } from './host-package-windows-observer.ts';

type HostCommand = ['serve'] | ['stop'] | ['status', '--json'];
export type ProcessIdentity = { executable: string; parent: number; started: string };
export type ProcessEntry = { pid: number; parent: number; name: string; pathError?: string };
export type WindowsNativeIdentityResult =
  | { status: 'ok'; identity: ProcessIdentity }
  | { status: 'missing' }
  | { status: 'fallback' };
export type WindowsNativeListResult =
  | { status: 'ok'; entries: ProcessEntry[] }
  | { status: 'fallback' };

type NativeHandle = number | bigint;
type ForeignType = string | object;
type NativeCall = (...args: unknown[]) => NativeHandle;
interface NativeLibrary {
  func(signature: string): NativeCall;
}
interface KoffiBinding {
  load(name: string): NativeLibrary;
  struct(fields: Record<string, ForeignType>): object;
  array(type: ForeignType, length: number): object;
  sizeof(type: ForeignType): number;
  offsetof(type: ForeignType, field: string): number;
}
interface WindowsNativeProcessApi {
  openProcess: NativeCall;
  closeHandle: NativeCall;
  getLastError: NativeCall;
  setLastError: NativeCall;
  getProcessTimes: NativeCall;
  queryFullProcessImageNameW: NativeCall;
  createToolhelp32Snapshot: NativeCall;
  process32FirstW: NativeCall;
  process32NextW: NativeCall;
  ntQueryInformationProcess: NativeCall | null;
  processEntrySize: number;
  pidOffset: number;
  ppidOffset: number;
  exeFileOffset: number;
  basicInfoSize: number;
  basicInfoPidOffset: number;
  basicInfoParentOffset: number;
  pointerSize: number;
}

const windows = process.platform === 'win32';
const darwin = process.platform === 'darwin';
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x00000002;
const ERROR_NO_MORE_FILES = 18;
const ERROR_BAD_LENGTH = 24;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;
const MAX_WINDOWS_PID = 0xffffffff;
const MAX_PATH_CHARS = 260;
const INITIAL_IMAGE_PATH_CHARS = 4096;
const MAX_IMAGE_PATH_CHARS = 32768;

let windowsNativeApi: WindowsNativeProcessApi | null | undefined;

function requireKoffi(): KoffiBinding | null {
  const modulePath = fileURLToPath(import.meta.url);
  const bases = [modulePath, path.resolve(path.dirname(modulePath), '../../desktop/package.json')];
  for (const base of bases) {
    try {
      return createRequire(base)('koffi') as KoffiBinding;
    } catch {
      continue;
    }
  }
  return null;
}

function loadWindowsNativeApi(): WindowsNativeProcessApi | null {
  if (windowsNativeApi !== undefined) return windowsNativeApi;
  if (!windows) {
    windowsNativeApi = null;
    return null;
  }
  try {
    const ffi = requireKoffi();
    if (!ffi) {
      windowsNativeApi = null;
      return null;
    }
    const kernel32 = ffi.load('kernel32.dll');
    const processEntryType = ffi.struct({
      dwSize: 'uint32_t',
      cntUsage: 'uint32_t',
      th32ProcessID: 'uint32_t',
      th32DefaultHeapID: 'uintptr_t',
      th32ModuleID: 'uint32_t',
      cntThreads: 'uint32_t',
      th32ParentProcessID: 'uint32_t',
      pcPriClassBase: 'int32_t',
      dwFlags: 'uint32_t',
      szExeFile: ffi.array('uint16_t', MAX_PATH_CHARS),
    });
    const basicInfoType = ffi.struct({
      exitStatus: 'int32_t',
      pebBaseAddress: 'uintptr_t',
      affinityMask: 'uintptr_t',
      basePriority: 'int32_t',
      uniqueProcessId: 'uintptr_t',
      inheritedFromUniqueProcessId: 'uintptr_t',
    });
    let ntQueryInformationProcess: NativeCall | null = null;
    try {
      ntQueryInformationProcess = ffi.load('ntdll.dll').func(
        'int32_t NtQueryInformationProcess(uintptr_t, uint32_t, void *, uint32_t, void *)',
      );
    } catch {
      ntQueryInformationProcess = null;
    }
    windowsNativeApi = {
      openProcess: kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)'),
      closeHandle: kernel32.func('int CloseHandle(uintptr_t)'),
      getLastError: kernel32.func('uint32_t GetLastError()'),
      setLastError: kernel32.func('void SetLastError(uint32_t)'),
      getProcessTimes: kernel32.func('int GetProcessTimes(uintptr_t, void *, void *, void *, void *)'),
      queryFullProcessImageNameW: kernel32.func('int QueryFullProcessImageNameW(uintptr_t, uint32_t, void *, void *)'),
      createToolhelp32Snapshot: kernel32.func('intptr_t CreateToolhelp32Snapshot(uint32_t, uint32_t)'),
      process32FirstW: kernel32.func('int Process32FirstW(intptr_t, void *)'),
      process32NextW: kernel32.func('int Process32NextW(intptr_t, void *)'),
      ntQueryInformationProcess,
      processEntrySize: ffi.sizeof(processEntryType),
      pidOffset: ffi.offsetof(processEntryType, 'th32ProcessID'),
      ppidOffset: ffi.offsetof(processEntryType, 'th32ParentProcessID'),
      exeFileOffset: ffi.offsetof(processEntryType, 'szExeFile'),
      basicInfoSize: ffi.sizeof(basicInfoType),
      basicInfoPidOffset: ffi.offsetof(basicInfoType, 'uniqueProcessId'),
      basicInfoParentOffset: ffi.offsetof(basicInfoType, 'inheritedFromUniqueProcessId'),
      pointerSize: ffi.sizeof('uintptr_t'),
    };
  } catch {
    windowsNativeApi = null;
  }
  return windowsNativeApi;
}

function readUIntPtr(buffer: Buffer, offset: number, pointerSize: number): number {
  return pointerSize === 8 ? Number(buffer.readBigUInt64LE(offset)) : buffer.readUInt32LE(offset);
}

function filetimeToUnixMs(ticks: bigint): number | null {
  if (ticks <= WINDOWS_TO_UNIX_EPOCH_TICKS) return null;
  const ms = Number((ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10_000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function queryFullImagePath(api: WindowsNativeProcessApi, handle: NativeHandle): string | null {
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

function listWindowsProcessesWithApi(api: WindowsNativeProcessApi): WindowsNativeListResult {
  let snapshot: NativeHandle = -1n;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    api.setLastError(0);
    snapshot = api.createToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (BigInt(snapshot) !== -1n) break;
    if (Number(api.getLastError()) !== ERROR_BAD_LENGTH) return { status: 'fallback' };
  }
  if (BigInt(snapshot) === -1n) return { status: 'fallback' };
  try {
    const entryBuf = Buffer.alloc(api.processEntrySize);
    entryBuf.writeUInt32LE(api.processEntrySize, 0);
    api.setLastError(0);
    if (!api.process32FirstW(snapshot, entryBuf)) {
      return Number(api.getLastError()) === ERROR_NO_MORE_FILES
        ? { status: 'ok', entries: [] }
        : { status: 'fallback' };
    }
    const entries: ProcessEntry[] = [];
    const nameLimit = api.exeFileOffset + MAX_PATH_CHARS * 2;
    do {
      const pid = entryBuf.readUInt32LE(api.pidOffset);
      const parent = entryBuf.readUInt32LE(api.ppidOffset);
      let end = api.exeFileOffset;
      while (end + 1 < nameLimit && (entryBuf[end] !== 0 || entryBuf[end + 1] !== 0)) end += 2;
      const rawName = entryBuf.toString('utf16le', api.exeFileOffset, end);
      const name = pid === 0 && rawName === '[System Process]' ? 'System Idle Process' : rawName;
      entries.push({ pid, parent, name });
      entryBuf.writeUInt32LE(api.processEntrySize, 0);
      api.setLastError(0);
    } while (api.process32NextW(snapshot, entryBuf));
    const err = Number(api.getLastError());
    if (err !== ERROR_NO_MORE_FILES && err !== 0) return { status: 'fallback' };
    return { status: 'ok', entries };
  } finally {
    api.closeHandle(snapshot);
  }
}

function readParentPid(api: WindowsNativeProcessApi, handle: NativeHandle, pid: number): number | null {
  if (api.ntQueryInformationProcess) {
    const infoBuf = Buffer.alloc(api.basicInfoSize);
    const returnLenBuf = Buffer.alloc(4);
    const status = Number(api.ntQueryInformationProcess(handle, 0, infoBuf, api.basicInfoSize, returnLenBuf));
    if (status >= 0) {
      const uniquePid = readUIntPtr(infoBuf, api.basicInfoPidOffset, api.pointerSize);
      const parentPid = readUIntPtr(infoBuf, api.basicInfoParentOffset, api.pointerSize);
      if (uniquePid === pid && Number.isSafeInteger(parentPid) && parentPid >= 0) return parentPid;
    }
  }
  const snapshot = listWindowsProcessesWithApi(api);
  if (snapshot.status === 'ok') {
    const entry = snapshot.entries.find(row => row.pid === pid);
    if (entry) return entry.parent;
  }
  return null;
}

export function readWindowsProcessIdentityNative(pid: number): WindowsNativeIdentityResult {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_WINDOWS_PID) return { status: 'missing' };
  const api = loadWindowsNativeApi();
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
    const executable = queryFullImagePath(api, handle);
    if (!executable) return { status: 'fallback' };
    const parent = readParentPid(api, handle, pid);
    if (parent === null) return { status: 'fallback' };
    return { status: 'ok', identity: { executable, parent, started: `/Date(${startedAtMs})/` } };
  } finally {
    api.closeHandle(handle);
  }
}

export function listWindowsProcessesNative(): WindowsNativeListResult {
  const api = loadWindowsNativeApi();
  if (!api) return { status: 'fallback' };
  return listWindowsProcessesWithApi(api);
}

export function readWindowsProcessIdentityViaPowerShell(pid: number): ProcessIdentity | null {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; if ($p) { $p | Select-Object ExecutablePath, ParentProcessId, CreationDate | ConvertTo-Json -Compress }`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  }).trim();
  if (!output) return null;
  const row = JSON.parse(output) as { ExecutablePath: string; ParentProcessId: number; CreationDate: string };
  return { executable: row.ExecutablePath, parent: row.ParentProcessId, started: row.CreationDate };
}

export function listWindowsProcessesViaPowerShell(): ProcessEntry[] {
  const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 15_000, windowsHide: true }).trim();
  if (!json) return [];
  const parsed = JSON.parse(json) as { ProcessId: number; ParentProcessId: number; Name: string } | { ProcessId: number; ParentProcessId: number; Name: string }[];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map(p => ({ pid: p.ProcessId, parent: p.ParentProcessId, name: p.Name }));
}

export function resolveWindowsProcessIdentity(
  pid: number,
  readNative: (targetPid: number) => WindowsNativeIdentityResult = readWindowsProcessIdentityNative,
  readFallback: (targetPid: number) => ProcessIdentity | null = readWindowsProcessIdentityViaPowerShell,
): ProcessIdentity | null {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  let native: WindowsNativeIdentityResult = { status: 'fallback' };
  try {
    native = readNative(pid);
  } catch {
    native = { status: 'fallback' };
  }
  if (native.status === 'ok') return native.identity;
  if (native.status === 'missing') return null;
  return readFallback(pid);
}

export function resolveWindowsProcessList(
  listNative: () => WindowsNativeListResult = listWindowsProcessesNative,
  listFallback: () => ProcessEntry[] = listWindowsProcessesViaPowerShell,
): ProcessEntry[] {
  let native: WindowsNativeListResult = { status: 'fallback' };
  try {
    native = listNative();
  } catch {
    native = { status: 'fallback' };
  }
  if (native.status === 'ok') return native.entries;
  return listFallback();
}

const DARWIN_LIBPROC_SCRIPT = [
  'import ctypes, errno, json, sys',
  'PROC_ALL_PIDS = 1',
  'PROC_PIDTBSDINFO = 3',
  'PROC_PIDT_SHORTBSDINFO = 13',
  'PROC_PIDPATHINFO_MAXSIZE = 4096',
  'SZOMB = 5',
  'class ProcBsdInfo(ctypes.Structure):',
  '  _fields_ = [',
  '    ("pbi_flags", ctypes.c_uint32), ("pbi_status", ctypes.c_uint32), ("pbi_xstatus", ctypes.c_uint32),',
  '    ("pbi_pid", ctypes.c_uint32), ("pbi_ppid", ctypes.c_uint32),',
  '    ("pbi_uid", ctypes.c_uint32), ("pbi_gid", ctypes.c_uint32),',
  '    ("pbi_ruid", ctypes.c_uint32), ("pbi_rgid", ctypes.c_uint32),',
  '    ("pbi_svuid", ctypes.c_uint32), ("pbi_svgid", ctypes.c_uint32),',
  '    ("rfu_1", ctypes.c_uint32), ("pbi_comm", ctypes.c_char * 16), ("pbi_name", ctypes.c_char * 32),',
  '    ("pbi_nfiles", ctypes.c_uint32), ("pbi_pgid", ctypes.c_uint32), ("pbi_pjobc", ctypes.c_uint32),',
  '    ("e_tdev", ctypes.c_uint32), ("e_tpgid", ctypes.c_uint32), ("pbi_nice", ctypes.c_int32),',
  '    ("pbi_start_tvsec", ctypes.c_uint64), ("pbi_start_tvusec", ctypes.c_uint64),',
  '  ]',
  'class ProcBsdShortInfo(ctypes.Structure):',
  '  _fields_ = [',
  '    ("pbsi_pid", ctypes.c_uint32), ("pbsi_ppid", ctypes.c_uint32), ("pbsi_pgid", ctypes.c_uint32),',
  '    ("pbsi_status", ctypes.c_uint32), ("pbsi_comm", ctypes.c_char * 16), ("pbsi_flags", ctypes.c_uint32),',
  '    ("pbsi_uid", ctypes.c_uint32), ("pbsi_gid", ctypes.c_uint32),',
  '    ("pbsi_ruid", ctypes.c_uint32), ("pbsi_rgid", ctypes.c_uint32),',
  '    ("pbsi_svuid", ctypes.c_uint32), ("pbsi_svgid", ctypes.c_uint32), ("pbsi_rfu", ctypes.c_uint32),',
  '  ]',
  'assert ctypes.sizeof(ProcBsdInfo) == 136',
  'assert ctypes.sizeof(ProcBsdShortInfo) == 64',
  'lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
  'lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]',
  'lib.proc_pidinfo.restype = ctypes.c_int',
  'lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]',
  'lib.proc_pidpath.restype = ctypes.c_int',
  'lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]',
  'lib.proc_listpids.restype = ctypes.c_int',
  'def err_name(code):',
  '  return errno.errorcode.get(code, f"errno={code}" if code else "short read")',
  'def fail(message):',
  '  sys.stderr.write(message + "\\n")',
  '  sys.exit(1)',
  'def read_identity(pid):',
  '  if pid <= 0 or pid > 0x7fffffff: return None',
  '  info = ProcBsdInfo()',
  '  size = ctypes.sizeof(info)',
  '  ctypes.set_errno(0)',
  '  ret = lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ctypes.byref(info), size)',
  '  err = ctypes.get_errno()',
  '  if ret < size:',
  '    if ret <= 0 and err == errno.ESRCH: return None',
  '    fail(f"proc_pidinfo({pid}) failed: ret={ret}, errno={err} ({err_name(err)})")',
  '  if info.pbi_status == SZOMB: return None',
  '  if info.pbi_pid != pid: fail(f"proc_pidinfo({pid}) returned mismatched pid {info.pbi_pid}")',
  '  buf = ctypes.create_string_buffer(PROC_PIDPATHINFO_MAXSIZE)',
  '  ctypes.set_errno(0)',
  '  plen = lib.proc_pidpath(pid, buf, PROC_PIDPATHINFO_MAXSIZE)',
  '  err = ctypes.get_errno()',
  '  if plen <= 0:',
  '    if err == errno.ESRCH: return None',
  '    fail(f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})")',
  '  if plen > PROC_PIDPATHINFO_MAXSIZE: fail(f"proc_pidpath({pid}) returned length {plen} exceeding {PROC_PIDPATHINFO_MAXSIZE}")',
  '  executable = buf.raw[:plen].split(b"\\x00", 1)[0].decode("utf-8", "replace")',
  '  if not executable: fail(f"proc_pidpath({pid}) returned empty path")',
  '  return {"executable": executable, "parent": int(info.pbi_ppid), "started": f"{info.pbi_start_tvsec}.{info.pbi_start_tvusec:06d}"}',
  'def list_processes(root_pid=None):',
  '  ctypes.set_errno(0)',
  '  nbytes = lib.proc_listpids(PROC_ALL_PIDS, 0, None, 0)',
  '  err = ctypes.get_errno()',
  '  if nbytes <= 0: fail(f"proc_listpids(size) failed: ret={nbytes}, errno={err} ({err_name(err)})")',
  '  cap = max(nbytes // ctypes.sizeof(ctypes.c_int) + 256, 1024)',
  '  count = 0',
  '  for _ in range(4):',
  '    arr = (ctypes.c_int * cap)()',
  '    ctypes.set_errno(0)',
  '    got = lib.proc_listpids(PROC_ALL_PIDS, 0, arr, ctypes.sizeof(arr))',
  '    err = ctypes.get_errno()',
  '    if got <= 0: fail(f"proc_listpids(read) failed: ret={got}, errno={err} ({err_name(err)})")',
  '    count = got // ctypes.sizeof(ctypes.c_int)',
  '    if count < cap: break',
  '    cap *= 2',
  '  else: fail("proc_listpids buffer exhausted after 4 attempts")',
  '  info = ProcBsdShortInfo()',
  '  size = ctypes.sizeof(info)',
  '  entries = []',
  '  children = {}',
  '  seen = set()',
  '  for i in range(count):',
  '    pid = int(arr[i])',
  '    if pid <= 0 or pid in seen: continue',
  '    seen.add(pid)',
  '    ctypes.set_errno(0)',
  '    ret = lib.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, ctypes.byref(info), size)',
  '    err = ctypes.get_errno()',
  '    if ret < size:',
  '      if ret <= 0 and err == errno.ESRCH: continue',
  '      fail(f"proc_pidinfo({pid}, short) failed: ret={ret}, errno={err} ({err_name(err)})")',
  '    if info.pbsi_status == SZOMB: continue',
  '    if info.pbsi_pid != pid: fail(f"proc_pidinfo({pid}, short) returned mismatched pid {info.pbsi_pid}")',
  '    ppid = int(info.pbsi_ppid)',
  '    comm = info.pbsi_comm.decode("utf-8", "replace")',
  '    entries.append((pid, ppid, comm))',
  '    children.setdefault(ppid, []).append(pid)',
  '  subtree = None',
  '  if root_pid is not None:',
  '    subtree = {root_pid}',
  '    queue = [root_pid]',
  '    for current in queue:',
  '      for child in children.get(current, ()):',
  '        if child not in subtree:',
  '          subtree.add(child)',
  '          queue.append(child)',
  '  rows = []',
  '  buf = ctypes.create_string_buffer(PROC_PIDPATHINFO_MAXSIZE)',
  '  for pid, ppid, comm in entries:',
  '    if subtree is not None and pid not in subtree:',
  '      rows.append({"pid": pid, "parent": ppid, "name": comm})',
  '      continue',
  '    ctypes.set_errno(0)',
  '    plen = lib.proc_pidpath(pid, buf, PROC_PIDPATHINFO_MAXSIZE)',
  '    err = ctypes.get_errno()',
  '    if plen > PROC_PIDPATHINFO_MAXSIZE: fail(f"proc_pidpath({pid}) returned length {plen} exceeding {PROC_PIDPATHINFO_MAXSIZE}")',
  '    if plen > 0:',
  '      name = buf.raw[:plen].split(b"\\x00", 1)[0].decode("utf-8", "replace")',
  '      if not name: fail(f"proc_pidpath({pid}) returned empty path")',
  '      rows.append({"pid": pid, "parent": ppid, "name": name})',
  '    elif err == errno.ESRCH: continue',
  '    elif err == errno.ENOENT: rows.append({"pid": pid, "parent": ppid, "name": comm})',
  '    elif subtree is None and err in (errno.EPERM, errno.EACCES):',
  '      rows.append({"pid": pid, "parent": ppid, "name": comm, "pathError": f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})"})',
  '    else: fail(f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})")',
  '  return rows',
  'mode = sys.argv[1]',
  'if mode == "identity": print(json.dumps(read_identity(int(sys.argv[2]))))',
  'elif mode == "list": print(json.dumps(list_processes(int(sys.argv[2]) if len(sys.argv) > 2 else None)))',
  'else: sys.exit(2)',
].join('\n');

function runDarwinLibproc<T>(args: string[], timeout: number, maxBuffer: number): T {
  try {
    const output = execFileSync('/usr/bin/python3', ['-I', '-c', DARWIN_LIBPROC_SCRIPT, ...args], {
      encoding: 'utf8',
      timeout,
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1' },
    }).trim();
    return JSON.parse(output) as T;
  } catch (error) {
    const detail = (error as { stderr?: string | Buffer }).stderr?.toString().trim();
    if (detail) {
      const wrapped = new Error(`libproc ${args[0] ?? 'query'} failed: ${detail}`, { cause: error }) as NodeJS.ErrnoException;
      const match = /\(([A-Z][A-Z0-9_]*)\)/.exec(detail);
      if (match) wrapped.code = match[1];
      throw wrapped;
    }
    throw error;
  }
}

export function releaseLauncher(dir: string, args: HostCommand) {
  if (!windows) return { command: path.join(dir, 'cindy-host'), args, windowsVerbatimArguments: false };
  const cmd = path.join(dir, 'cindy-host.cmd');
  assert.doesNotMatch(cmd, /["%\r\n]/, 'Unsupported cmd launcher path');
  return {
    command: process.env.ComSpec || path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `""${cmd}" ${args.join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

export async function releaseCommand(dir: string, args: ['stop'] | ['status', '--json'], cwd: string, env: NodeJS.ProcessEnv) {
  const entry = releaseLauncher(dir, args);
  const { stdout } = await promisify(execFile)(entry.command, entry.args, {
    cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: entry.windowsVerbatimArguments, timeout: 15_000,
  });
  return stdout;
}

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  if (windows) {
    return resolveWindowsProcessIdentity(pid);
  }
  if (darwin) {
    return runDarwinLibproc<ProcessIdentity | null>(['identity', String(pid)], 15_000, 1024 * 1024);
  }
  let output: string;
  try {
    output = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='], {
      encoding: 'utf8', timeout: 5_000, env: { ...process.env, LANG: 'C' },
    }).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
  const row = /^(\S+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/.exec(output);
  assert.ok(row, `Unexpected process identity: ${output}`);
  if (row[1].includes('Z')) return null;
  let executable = row[4];
  if (process.platform === 'linux') {
    try { executable = realpathSync(`/proc/${pid}/exe`); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  return { executable, parent: Number(row[2]), started: row[3] };
}

export function parsePosixProcessList(output: string): ProcessEntry[] {
  return output.split(/\r?\n/).flatMap(line => {
    const m = /^\s*(\S+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m || m[1].includes('Z')) return [];
    const name = m[4].trim();
    return name ? [{ pid: Number(m[2]), parent: Number(m[3]), name }] : [];
  });
}

export function listProcesses(rootPid?: number): ProcessEntry[] {
  if (rootPid !== undefined) assert.ok(Number.isSafeInteger(rootPid) && rootPid > 0);
  if (windows) {
    return resolveWindowsProcessList();
  }
  if (darwin) {
    return runDarwinLibproc<ProcessEntry[]>(rootPid === undefined ? ['list'] : ['list', String(rootPid)], 15_000, 8 * 1024 * 1024);
  }
  return parsePosixProcessList(
    execFileSync('ps', ['-axo', 'stat=,pid=,ppid=,comm='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LANG: 'C' } }),
  );
}

export function verifyPackagedHost(dir: string, pid: number, launcherPid: number) {
  const identity = readProcessIdentity(pid);
  assert.ok(identity, 'Host exited before its identity could be checked');
  const executable = path.join(dir, 'bin', windows ? 'node.exe' : 'node');
  const samePath = (file: string) => windows ? realpathSync(file).toLowerCase() : realpathSync(file);
  assert.equal(samePath(identity.executable), samePath(executable), 'Host uses its bundled Node');
  assert.equal(windows ? identity.parent : pid, launcherPid, 'Endpoint belongs to the spawned launcher');
  assert.ok(identity.started);
  return identity;
}

export async function holdPackagedPair(dir: string, started: { pid: number; launcherPid: number; identity: ReturnType<typeof verifyPackagedHost> }, env: NodeJS.ProcessEnv) {
  const opened = await Promise.allSettled([started.pid, started.launcherPid].map(pid => holdOriginal(pid, env, true)));
  try {
    const [host, launcher] = opened.map(r => { if (r.status === 'rejected') throw r.reason; return r.value; });
    assert.deepEqual(verifyPackagedHost(dir, started.pid, started.launcherPid), started.identity);
    assert.ok(BigInt(launcher.identity.birth) <= BigInt(host.identity.birth), 'Launcher PID was reused');
    return { host, launcher };
  } catch (e) { for (const r of opened) if (r.status === 'fulfilled') r.value.detach(); throw e; }
}
