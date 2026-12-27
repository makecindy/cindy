import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import {
  buildWindowsClaudeScanScript,
  hashWindowsCommandLine,
  mayReapWindowsClaude,
  parseWindowsClaudeScanLine,
  windowsClaudeIdentity,
  type ProcessRow,
} from './claudeOrphanReaperCore.js';
import { createLogger } from './logger';
import {
  describeSafeWin32Error,
  fileTimeToDotNetTicks,
  getWin32StructLayouts,
  PROCESS_BASIC_INFORMATION,
  readWin32ProcessIdentityNative,
  redactDiagnosticPaths,
  terminateWin32PinnedProcessTreeNative,
  type Win32NativePinnedKillResult,
} from './utils/win32NativeProbe.js';

const log = createLogger('claude-orphan-reaper');

export function buildClaudePathMarkers(dirNames: readonly string[]): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\claude-code\\`,
      `appdata/roaming/${dir}/claude-code/`,
      `/library/application support/${dir}/claude-code/`,
    ];
  });
}

const XDT_CLAUDE_PATH_MARKERS = [
  ...buildClaudePathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  'apps\\claude-code-bin\\',
  'apps/claude-code-bin/',
] as const;

let runtimeClaudeEngineRootMarkers: string[] = [];

export function registerClaudeEngineRootMarkers(engineRootPath: string): void {
  runtimeClaudeEngineRootMarkers = [];
  const slashBase = engineRootPath.trim().replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (!engineRootPath.trim()) return;
  for (const [base, sep] of [[slashBase, '/'], [slashBase.replace(/\//g, '\\'), '\\']] as const) {
    runtimeClaudeEngineRootMarkers.push(
      `${base}${sep}claude-code${sep}`,
      `${base}${sep}agent-runtime${sep}claude-code${sep}`,
    );
  }
}

const POSIX_CLAUDE_CMD_RE = /(^|[\s/"'])claude(\.exe)?($|[\s"'])/;
const POSIX_CLAUDE_CODE_CMD_RE = /(^|[\s/"'])claude-code($|[\s"'])/;
const POSIX_PS_ROW_RE = /^(\d+)\s+(\d+)\s+(.+)$/;

export interface ReaperResult {
  scannedTotal: number;
  killedSelfSpawned: number;
  killedHistoricalOrphans: number;
  durationMs: number;
}

const WINDOWS_SCAN_ARGS = ['-NoProfile', '-NonInteractive', '-Command', buildWindowsClaudeScanScript(process.pid)];
const WINDOWS_SCAN_TIMEOUT_MS = 5000;
const POSIX_PS_ARGS = ['-A', '-o', 'pid=,ppid=,command='];
const POSIX_PS_TIMEOUT_MS = 1500;

const TH32CS_SNAPPROCESS = 0x00000002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const ERROR_NO_MORE_FILES = 18;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INITIAL_COMMAND_LINE_BUFFER_BYTES = 8 * 1024;
const MAX_COMMAND_LINE_BUFFER_BYTES = 1024 * 1024;
const INITIAL_IMAGE_NAME_CHARS = 1024;
const MAX_IMAGE_NAME_CHARS = 32 * 1024;
const MAX_PATH_CHARS = 260;
const NTSTATUS_BUFFER_TOO_SMALL = new Set([0xc0000004, 0xc0000023, 0x80000005]);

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

interface ProcessEntryLayout {
  pointerSize: 4 | 8;
  size: number;
  pidOffset: number;
  ppidOffset: number;
  exeFileOffset: number;
  exeFileEnd: number;
  unicodeHeaderSize: number;
  unicodeBufferOffset: number;
}

interface WindowsNativeClaudeApi {
  layout: ProcessEntryLayout;
  bufferAddress: ((value: unknown) => number | bigint) | null;
  createToolhelp32Snapshot: Win32NativeCall;
  process32FirstW: Win32NativeCall;
  process32NextW: Win32NativeCall;
  openProcess: Win32NativeCall;
  getProcessTimes: Win32NativeCall;
  queryFullProcessImageNameW: Win32NativeCall;
  ntQueryInformationProcess: Win32NativeCall | null;
  getLastError: Win32NativeCall;
  closeHandle: Win32NativeCall;
}

export type WindowsNativeClaudeScanner = () => ProcessRow[] | null;

let cachedWindowsNativeScanner: WindowsNativeClaudeScanner | null | undefined;
let windowsNativeScannerOverride: WindowsNativeClaudeScanner | null = null;

function isInvalidWin32Handle(handle: Win32Handle): boolean {
  const value = typeof handle === 'bigint' ? handle : BigInt(handle);
  return value === 0n || value === -1n || value === 0xffffffffn || value === 0xffffffffffffffffn;
}

function getProcessEntryLayout(pointerSize: 4 | 8): ProcessEntryLayout {
  if (pointerSize === 4) {
    return {
      pointerSize: 4,
      size: 556,
      pidOffset: 8,
      ppidOffset: 24,
      exeFileOffset: 36,
      exeFileEnd: 36 + MAX_PATH_CHARS * 2,
      unicodeHeaderSize: 8,
      unicodeBufferOffset: 4,
    };
  }
  return {
    pointerSize: 8,
    size: 568,
    pidOffset: 8,
    ppidOffset: 32,
    exeFileOffset: 44,
    exeFileEnd: 44 + MAX_PATH_CHARS * 2,
    unicodeHeaderSize: 16,
    unicodeBufferOffset: 8,
  };
}

function normalizeWindowsCommandLine(raw: string): string {
  return raw.replace(/\0+$/, '').replace(/\r|\n/g, ' ').trim();
}

function readCreationTimeTicksNative(
  api: WindowsNativeClaudeApi, handle: Win32Handle, pid: number, ppid: number,
): string | null {
  if (!api.ntQueryInformationProcess) return null;
  const layout = getWin32StructLayouts(api.layout.pointerSize).processBasicInformation;
  const basic = Buffer.alloc(layout.size);
  const status = api.ntQueryInformationProcess(handle, PROCESS_BASIC_INFORMATION, basic, basic.length, Buffer.alloc(4));
  if (Number(status) < 0 || basic.readUInt32LE(layout.uniqueProcessIdOffset) !== pid
    || basic.readUInt32LE(layout.inheritedFromUniqueProcessIdOffset) !== ppid) return null;
  const created = Buffer.alloc(8);
  const unused = Buffer.alloc(8);
  if (Number(api.getProcessTimes(handle, created, unused, unused, unused)) === 0) return null;
  return fileTimeToDotNetTicks(created.readBigUInt64LE(0));
}

function readProcessCommandLineNative(
  api: WindowsNativeClaudeApi, handle: Win32Handle,
): { cmdLine: string; commandHash: string } | null {
  if (api.ntQueryInformationProcess && api.bufferAddress) {
    let bufferSize = INITIAL_COMMAND_LINE_BUFFER_BYTES;
    const returnLength = Buffer.alloc(4);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const buffer = Buffer.alloc(bufferSize);
      const status = Number(
        api.ntQueryInformationProcess(
          handle,
          PROCESS_COMMAND_LINE_INFORMATION,
          buffer,
          buffer.length,
          returnLength,
        ),
      );
      if (status >= 0) {
        const byteLength = buffer.readUInt16LE(0);
        if (byteLength > 0) {
          const ptr =
            api.layout.pointerSize === 4
              ? BigInt(buffer.readUInt32LE(api.layout.unicodeBufferOffset))
              : buffer.readBigUInt64LE(api.layout.unicodeBufferOffset);
          const base = BigInt(api.bufferAddress(buffer));
          const offset = Number(ptr - base);
          if (
            Number.isSafeInteger(offset) &&
            offset >= api.layout.unicodeHeaderSize &&
            offset + byteLength <= buffer.length
          ) {
            const decoded = buffer.toString('utf16le', offset, offset + byteLength);
            const cmdLine = normalizeWindowsCommandLine(decoded);
            if (cmdLine.length > 0) {
              return { cmdLine, commandHash: hashWindowsCommandLine(decoded.split('\0', 1)[0]!) };
            }
          }
        }
        break;
      }
      const unsignedStatus = status >>> 0;
      if (!NTSTATUS_BUFFER_TOO_SMALL.has(unsignedStatus)) break;
      const needed = returnLength.readUInt32LE(0);
      const nextSize = needed > bufferSize ? needed : bufferSize * 2;
      if (nextSize <= bufferSize || nextSize > MAX_COMMAND_LINE_BUFFER_BYTES) break;
      bufferSize = nextSize;
    }
  }

  return null;
}

function readProcessImageNative(api: WindowsNativeClaudeApi, handle: Win32Handle): string {
  let chars = INITIAL_IMAGE_NAME_CHARS;
  const lenBuf = Buffer.alloc(4);
  while (chars <= MAX_IMAGE_NAME_CHARS) {
    const imageBuf = Buffer.alloc(chars * 2);
    lenBuf.writeUInt32LE(chars, 0);
    const ok = Number(api.queryFullProcessImageNameW(handle, 0, imageBuf, lenBuf));
    if (ok !== 0) {
      const written = Math.min(lenBuf.readUInt32LE(0), chars);
      return normalizeWindowsCommandLine(imageBuf.toString('utf16le', 0, written * 2));
    }
    if (Number(api.getLastError()) !== ERROR_INSUFFICIENT_BUFFER || chars >= MAX_IMAGE_NAME_CHARS) {
      break;
    }
    chars = Math.min(MAX_IMAGE_NAME_CHARS, chars * 2);
  }
  return '';
}

export function createWindowsNativeClaudeScanner(
  binding: Win32KoffiBinding,
): WindowsNativeClaudeScanner {
  const pointerSize = binding.sizeof('void *') === 4 ? 4 : 8;
  const kernel32 = binding.load('kernel32.dll');
  let ntQueryInformationProcess: Win32NativeCall | null = null;
  try {
    ntQueryInformationProcess = binding
      .load('ntdll.dll')
      .func('int32_t NtQueryInformationProcess(intptr_t, uint32_t, void *, uint32_t, void *)');
  } catch {
    ntQueryInformationProcess = null;
  }

  const api: WindowsNativeClaudeApi = {
    layout: getProcessEntryLayout(pointerSize),
    bufferAddress: typeof binding.address === 'function' ? binding.address : null,
    createToolhelp32Snapshot: kernel32.func('intptr_t CreateToolhelp32Snapshot(uint32_t, uint32_t)'),
    process32FirstW: kernel32.func('int Process32FirstW(intptr_t, void *)'),
    process32NextW: kernel32.func('int Process32NextW(intptr_t, void *)'),
    openProcess: kernel32.func('intptr_t OpenProcess(uint32_t, int, uint32_t)'),
    getProcessTimes: kernel32.func('int GetProcessTimes(intptr_t, void *, void *, void *, void *)'),
    queryFullProcessImageNameW: kernel32.func(
      'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)',
    ),
    ntQueryInformationProcess,
    getLastError: kernel32.func('uint32_t GetLastError()'),
    closeHandle: kernel32.func('int CloseHandle(intptr_t)'),
  };

  return () => {
    const snapshot = api.createToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (isInvalidWin32Handle(snapshot)) return null;
    try {
      const entry = Buffer.alloc(api.layout.size);
      entry.writeUInt32LE(api.layout.size, 0);
      if (Number(api.process32FirstW(snapshot, entry)) === 0) {
        return Number(api.getLastError()) === ERROR_NO_MORE_FILES ? [] : null;
      }

      const rows: ProcessRow[] = [];
      do {
        const rawExe = entry.toString('utf16le', api.layout.exeFileOffset, api.layout.exeFileEnd);
        const nulIndex = rawExe.indexOf('\0');
        const exeName = (nulIndex >= 0 ? rawExe.slice(0, nulIndex) : rawExe).toLowerCase();
        if (exeName === 'claude.exe') {
          const pid = entry.readUInt32LE(api.layout.pidOffset);
          const ppid = entry.readUInt32LE(api.layout.ppidOffset);
          let cmdLine = '';
          let commandHash: string | undefined;
          let executablePath = '';
          let creationTimeTicks: string | null = null;
          const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
          if (!isInvalidWin32Handle(handle)) {
            try {
              executablePath = readProcessImageNative(api, handle);
              const command = readProcessCommandLineNative(api, handle);
              cmdLine = command?.cmdLine ?? '';
              commandHash = command?.commandHash;
              if (cmdLine) creationTimeTicks = readCreationTimeTicksNative(api, handle, pid, ppid);
            } finally {
              api.closeHandle(handle);
            }
          }
          rows.push({ pid, ppid, cmdLine: cmdLine || executablePath, commandHash, creationTimeTicks, executablePath });
        }
        entry.writeUInt32LE(api.layout.size, 0);
      } while (Number(api.process32NextW(snapshot, entry)) !== 0);

      return rows;
    } finally {
      api.closeHandle(snapshot);
    }
  };
}

function getDefaultWindowsNativeScanner(): WindowsNativeClaudeScanner | null {
  if (cachedWindowsNativeScanner !== undefined) return cachedWindowsNativeScanner;
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const binding = createRequire(filename)('koffi') as Win32KoffiBinding;
    cachedWindowsNativeScanner = createWindowsNativeClaudeScanner(binding);
  } catch (err) {
    log.debug('failed to initialize native windows claude process scanner; falling back to powershell', {
      error: err instanceof Error ? err.message : String(err),
    });
    cachedWindowsNativeScanner = null;
  }
  return cachedWindowsNativeScanner;
}

export function setWindowsNativeClaudeScannerForTest(
  scanner: WindowsNativeClaudeScanner | null,
): void {
  windowsNativeScannerOverride = scanner;
}

function scanWindowsClaudeProcessesNative(): ProcessRow[] | null {
  const scanner = windowsNativeScannerOverride ?? getDefaultWindowsNativeScanner();
  if (!scanner) return null;
  try {
    return scanner();
  } catch (err) {
    log.debug('native windows claude process scan failed; falling back to powershell', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function execFileText(
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide?: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function scanWindowsClaudeProcesses(): ProcessRow[] {
  const nativeRows = scanWindowsClaudeProcessesNative();
  if (nativeRows !== null) return nativeRows;
  const stdout = execFileSync('powershell.exe', WINDOWS_SCAN_ARGS, {
    encoding: 'utf8',
    timeout: WINDOWS_SCAN_TIMEOUT_MS,
    windowsHide: true,
  });
  return parseWindowsScanOutput(stdout);
}

function parseWindowsScanOutput(stdout: string): ProcessRow[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = lines
    .map(parseWindowsClaudeScanLine)
    .filter((row): row is ProcessRow => row !== null);
  if (lines.length > 0 && rows.length === 0) {
    log.warn('windows claude scan output unparseable; scan is likely broken', {
      lineCount: lines.length,
      firstLine: lines[0]?.slice(0, 120),
    });
  }
  return rows;
}

function isClaudeCommandLine(cmdLine: string): boolean {
  return POSIX_CLAUDE_CMD_RE.test(cmdLine) || POSIX_CLAUDE_CODE_CMD_RE.test(cmdLine);
}

interface ScanResult {
  rows: ProcessRow[];
  childrenByParent: Map<number, number[]>;
}

function scanPosixAllProcesses(): ScanResult {
  const result = spawnSync('ps', POSIX_PS_ARGS, { encoding: 'utf8', timeout: POSIX_PS_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== null) {
    throw new Error(`ps exited with status ${result.status}`);
  }
  return parsePosixPsOutput(result.stdout ?? '');
}

function parsePosixPsOutput(stdout: string): ScanResult {
  const rows: ProcessRow[] = [];
  const childrenByParent = new Map<number, number[]>();

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(POSIX_PS_ROW_RE);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const cmdLine = match[3];
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;

    const siblings = childrenByParent.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenByParent.set(ppid, [pid]);

    if (isClaudeCommandLine(cmdLine)) {
      rows.push({ pid, ppid, cmdLine });
    }
  }

  return { rows, childrenByParent };
}

function scanClaudeProcesses(): ScanResult {
  if (process.platform === 'win32') {
    return { rows: scanWindowsClaudeProcesses(), childrenByParent: new Map() };
  }
  return scanPosixAllProcesses();
}

async function scanClaudeProcessesAsync(): Promise<ScanResult> {
  if (process.platform === 'win32') {
    const nativeRows = scanWindowsClaudeProcessesNative();
    if (nativeRows !== null) {
      return { rows: nativeRows, childrenByParent: new Map() };
    }
    const stdout = await execFileText('powershell.exe', WINDOWS_SCAN_ARGS, {
      timeout: WINDOWS_SCAN_TIMEOUT_MS,
      windowsHide: true,
    });
    return { rows: parseWindowsScanOutput(stdout), childrenByParent: new Map() };
  }
  const stdout = await execFileText('ps', POSIX_PS_ARGS, { timeout: POSIX_PS_TIMEOUT_MS });
  return parsePosixPsOutput(stdout);
}

function hasXdtClaudeMarker(cmdLine: string): boolean {
  const haystack = cmdLine.toLowerCase();
  return XDT_CLAUDE_PATH_MARKERS.some((marker) => haystack.includes(marker))
    || runtimeClaudeEngineRootMarkers.some((marker) => haystack.includes(marker));
}

function isParentAlive(ppid: number): boolean {
  if (ppid <= 4) return false;
  if (ppid === process.pid) return true;

  try {
    process.kill(ppid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

type WindowsProcessIdentity = import('./process-monitor/codex-process-registry.js').RegisteredProcessIdentity;

const WINDOWS_PINNED_KILL_TIMEOUT_MS = 5000;
const MAX_WINDOWS_PID = 0xffffffff;

export const WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE = 42;
export const WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE = 43;
export const WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE = 44;
export const WINDOWS_PINNED_KILL_FAILED_EXIT_CODE = 45;

export type PinnedWindowsKillResult =
  | { status: 'terminated'; via: 'native' | 'powershell' }
  | { status: 'not-found'; via: 'native' | 'powershell' }
  | { status: 'identity-mismatch'; via: 'native' | 'powershell' }
  | { status: 'timeout'; via: 'native' | 'powershell'; reason: string }
  | { status: 'failed'; via: 'native' | 'powershell'; reason: string };

export function buildPinnedWindowsKillScript(pid: number): string {
  return [
    "$ErrorActionPreference='Stop'",
    `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `if ($null -eq $p) { exit ${WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE} }`,
    'try { $null=$p.Handle',
    `if ($p.HasExited) { exit ${WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE} }`,
    `if ($p.StartTime.ToUniversalTime().Ticks.ToString() -ne $env:CINDY_EXPECTED_START) { exit ${WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE} }`,
    "$r=Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid + "'",
    `if ($p.HasExited) { exit ${WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE} }`,
    `if ($null -eq $r -or [string]::IsNullOrEmpty($r.ExecutablePath) -or [string]::IsNullOrEmpty($r.CommandLine)) { exit ${WINDOWS_PINNED_KILL_FAILED_EXIT_CODE} }`,
    "$norm={ param([string]$v) $s=$v; if ($s.StartsWith('\\\\?\\UNC\\',[StringComparison]::OrdinalIgnoreCase)) { $s='\\'+$s.Substring(7) } elseif ($s.StartsWith('\\\\?\\')) { $s=$s.Substring(4) }; [IO.Path]::GetFullPath($s) }",
    `if ((& $norm $r.ExecutablePath) -ine (& $norm $env:CINDY_EXPECTED_EXECUTABLE)) { exit ${WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE} }`,
    '$sha=[Security.Cryptography.SHA256]::Create()',
    'try { $hash=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$r.CommandLine)))).Replace("-","").ToLowerInvariant() } finally { $sha.Dispose() }',
    `if ($hash -ne $env:CINDY_EXPECTED_COMMAND_HASH) { exit ${WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE} }`,
    `if ($p.HasExited) { exit ${WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE} }`,
    '$info=New-Object System.Diagnostics.ProcessStartInfo',
    '$info.FileName=[IO.Path]::Combine([Environment]::SystemDirectory,"taskkill.exe")',
    '$info.Arguments="/T /F /PID " + $p.Id',
    '$info.UseShellExecute=$false; $info.CreateNoWindow=$true',
    '$worker=[Diagnostics.Process]::Start($info)',
    `try { if (-not $worker.WaitForExit(1000)) { try { $worker.Kill() } catch {}; $null=$worker.WaitForExit(500); exit ${WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE} }; if ($worker.ExitCode -eq 0) { exit 0 }; exit ${WINDOWS_PINNED_KILL_FAILED_EXIT_CODE} }`,
    'finally { $worker.Dispose() }',
    '} finally { $p.Dispose() }',
  ].join('\n');
}

function isValidPinnedWindowsTarget(pid: number, original: WindowsProcessIdentity): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= MAX_WINDOWS_PID &&
    /^\d+$/.test(original.start) &&
    Boolean(original.executable) &&
    /^[0-9a-f]{64}$/.test(original.commandHash)
  );
}

function classifyPowerShellPinnedKillError(
  err: unknown,
): Exclude<PinnedWindowsKillResult, { status: 'terminated' }> {
  const execErr = err as {
    code?: unknown;
    errno?: unknown;
    status?: unknown;
    killed?: unknown;
  };
  if (
    execErr?.code === 'ETIMEDOUT' ||
    execErr?.errno === 'ETIMEDOUT' ||
    (execErr?.killed === true && execErr?.status == null)
  ) {
    return { status: 'timeout', via: 'powershell', reason: describeSafeWin32Error(err) };
  }
  const exitCode =
    typeof execErr?.status === 'number'
      ? execErr.status
      : typeof execErr?.code === 'number'
        ? execErr.code
        : null;
  if (exitCode === WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE) {
    return { status: 'identity-mismatch', via: 'powershell' };
  }
  if (exitCode === WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE) {
    return { status: 'not-found', via: 'powershell' };
  }
  if (exitCode === WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE) {
    return { status: 'timeout', via: 'powershell', reason: 'taskkill-wait-timeout' };
  }
  return { status: 'failed', via: 'powershell', reason: describeSafeWin32Error(err) };
}

export function killPinnedWindowsProcessTree(
  pid: number,
  original: WindowsProcessIdentity,
  options: {
    nativeKill?: typeof terminateWin32PinnedProcessTreeNative;
    execPowerShell?: typeof execFileSync;
  } = {},
): PinnedWindowsKillResult {
  if (!isValidPinnedWindowsTarget(pid, original)) {
    return { status: 'failed', via: 'native', reason: 'invalid-process-identity' };
  }
  const nativeKill = options.nativeKill ?? terminateWin32PinnedProcessTreeNative;
  let nativeResult: Win32NativePinnedKillResult;
  try {
    nativeResult = nativeKill(pid, original);
  } catch (err) {
    nativeResult = { status: 'fallback', reason: describeSafeWin32Error(err) };
  }
  if (nativeResult.status !== 'fallback') {
    if (nativeResult.status === 'timeout' || nativeResult.status === 'failed') {
      return { status: nativeResult.status, via: 'native', reason: nativeResult.reason };
    }
    return { status: nativeResult.status, via: 'native' };
  }
  log.warn('native pinned windows kill unavailable; falling back to powershell', {
    pid,
    reason: redactDiagnosticPaths(nativeResult.reason),
  });
  const execPowerShell = options.execPowerShell ?? execFileSync;
  const script = buildPinnedWindowsKillScript(pid);
  try {
    execPowerShell(
      `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        timeout: WINDOWS_PINNED_KILL_TIMEOUT_MS,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          CINDY_EXPECTED_START: original.start,
          CINDY_EXPECTED_EXECUTABLE: original.executable,
          CINDY_EXPECTED_COMMAND_HASH: original.commandHash,
        },
      },
    );
    return { status: 'terminated', via: 'powershell' };
  } catch (err) {
    return classifyPowerShellPinnedKillError(err);
  }
}

export async function killPinnedWindowsProcessTreeAsync(
  pid: number,
  original: WindowsProcessIdentity,
  options: {
    nativeKill?: typeof terminateWin32PinnedProcessTreeNative;
  } = {},
): Promise<PinnedWindowsKillResult> {
  if (!isValidPinnedWindowsTarget(pid, original)) {
    return { status: 'failed', via: 'native', reason: 'invalid-process-identity' };
  }
  const nativeKill = options.nativeKill ?? terminateWin32PinnedProcessTreeNative;
  let nativeResult: Win32NativePinnedKillResult;
  try {
    nativeResult = nativeKill(pid, original);
  } catch (err) {
    nativeResult = { status: 'fallback', reason: describeSafeWin32Error(err) };
  }
  if (nativeResult.status !== 'fallback') {
    if (nativeResult.status === 'timeout' || nativeResult.status === 'failed') {
      return { status: nativeResult.status, via: 'native', reason: nativeResult.reason };
    }
    return { status: nativeResult.status, via: 'native' };
  }
  log.warn('native pinned windows kill unavailable; falling back to async powershell', {
    pid,
    reason: redactDiagnosticPaths(nativeResult.reason),
  });
  const script = buildPinnedWindowsKillScript(pid);
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          timeout: WINDOWS_PINNED_KILL_TIMEOUT_MS,
          windowsHide: true,
          env: {
            ...process.env,
            CINDY_EXPECTED_START: original.start,
            CINDY_EXPECTED_EXECUTABLE: original.executable,
            CINDY_EXPECTED_COMMAND_HASH: original.commandHash,
          },
        },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
    return { status: 'terminated', via: 'powershell' };
  } catch (err) {
    return classifyPowerShellPinnedKillError(err);
  }
}

function killWindowsProcessTree(pid: number): void {
  execFileSync(
    'taskkill',
    ['/T', '/F', '/PID', String(pid)],
    { timeout: 1000, windowsHide: true, stdio: 'ignore' },
  );
}

function collectPosixDescendants(pid: number, childrenByParent: Map<number, number[]>): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const stack: number[] = [pid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    const kids = childrenByParent.get(cur);
    if (kids) for (const k of kids) stack.push(k);
  }
  return out;
}

function killPosixProcessTree(pid: number, childrenByParent: Map<number, number[]>): void {
  const pids = collectPosixDescendants(pid, childrenByParent);
  if (pids.length === 0) return;
  const result = spawnSync(
    'kill',
    ['-9', ...pids.map(String)],
    { encoding: 'utf8', timeout: 1000 },
  );
  if (result.error) throw result.error;
}

export function killProcessTree(pid: number, childrenByParent: Map<number, number[]>, original?: WindowsProcessIdentity): boolean {
  try {
    if (process.platform === 'win32') {
      if (original) {
        const result = killPinnedWindowsProcessTree(pid, original);
        if (result.status === 'terminated') return true;
        if (result.status === 'timeout' || result.status === 'failed') {
          log.warn('pinned windows process tree termination failed', {
            pid,
            status: result.status,
            via: result.via,
            reason: result.reason,
          });
        }
        return false;
      }
      killWindowsProcessTree(pid);
    } else {
      killPosixProcessTree(pid, childrenByParent);
    }
    return true;
  } catch (err) {
    log.debug('failed to kill claude process tree', {
      pid,
      error: describeSafeWin32Error(err),
    });
    return false;
  }
}

function mayReap(proc: ProcessRow): boolean {
  if (process.platform !== 'win32') return true;
  return mayReapWindowsClaude(proc, process.pid, () => {
    const identity = readWin32ProcessIdentityNative(process.pid);
    return identity.status === 'ok' ? identity.creationTimeTicks : null;
  });
}

function killScannedTree(proc: ProcessRow, scan: ScanResult): boolean {
  if (process.platform !== 'win32') return killProcessTree(proc.pid, scan.childrenByParent);
  const identity = windowsClaudeIdentity(proc);
  return identity !== null && killProcessTree(proc.pid, scan.childrenByParent, identity);
}

export function reapClaudeOrphansSync(): ReaperResult {
  const start = Date.now();
  let scan: ScanResult = { rows: [], childrenByParent: new Map() };

  try {
    scan = scanClaudeProcesses();
  } catch (err) {
    log.debug('failed to scan claude processes', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let killedSelfSpawned = 0;
  let killedHistoricalOrphans = 0;

  for (const proc of scan.rows) {
    if (proc.pid === process.pid || !mayReap(proc)) continue;

    if (proc.ppid === process.pid) {
      if (killScannedTree(proc, scan)) killedSelfSpawned += 1;
      continue;
    }

    if (hasXdtClaudeMarker(proc.cmdLine) && !isParentAlive(proc.ppid)) {
      if (killScannedTree(proc, scan)) killedHistoricalOrphans += 1;
    }
  }

  const result = {
    scannedTotal: scan.rows.length,
    killedSelfSpawned,
    killedHistoricalOrphans,
    durationMs: Date.now() - start,
  };
  log.info('claude orphan reap completed', result);
  return result;
}

async function killScannedTreeAsync(proc: ProcessRow, scan: ScanResult): Promise<boolean> {
  const { pid } = proc;
  try {
    if (process.platform === 'win32') {
      const identity = windowsClaudeIdentity(proc);
      return identity !== null && (await killPinnedWindowsProcessTreeAsync(pid, identity)).status === 'terminated';
    } else {
      const pids = collectPosixDescendants(pid, scan.childrenByParent);
      try {
        await execFileText('kill', ['-9', ...pids.map(String)], { timeout: 1000 });
      } catch (err) {
        if (typeof (err as { code?: unknown }).code !== 'number') throw err;
      }
    }
    return true;
  } catch (err) {
    log.debug('failed to kill claude process tree', {
      pid,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function reapHistoricalClaudeOrphans(): Promise<ReaperResult> {
  const start = Date.now();
  let scan: ScanResult = { rows: [], childrenByParent: new Map() };

  try {
    scan = await scanClaudeProcessesAsync();
  } catch (err) {
    log.debug('failed to scan claude processes', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let killedHistoricalOrphans = 0;
  for (const proc of scan.rows) {
    if (proc.pid === process.pid || proc.ppid === process.pid || !mayReap(proc)) continue;
    if (hasXdtClaudeMarker(proc.cmdLine) && !isParentAlive(proc.ppid)) {
      if (await killScannedTreeAsync(proc, scan)) killedHistoricalOrphans += 1;
    }
  }

  const result = {
    scannedTotal: scan.rows.length,
    killedSelfSpawned: 0,
    killedHistoricalOrphans,
    durationMs: Date.now() - start,
  };
  log.info('claude startup orphan reap completed', result);
  return result;
}
