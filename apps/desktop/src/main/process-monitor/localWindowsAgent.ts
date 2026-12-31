import {
  normalizeWin32ExecutablePath,
  readWin32ProcessIdentityNative,
  type Win32NativeProcessIdentityResult,
} from '../utils/win32NativeProbe.js';
import type { OsProcessRow } from './agent-scan.js';
import type {
  AgentProcessRegistration,
  RegisteredLocalAgentProcess,
} from './codex-process-registry.js';

export type ListLocalAgentProcesses = () => readonly RegisteredLocalAgentProcess[];
export type ReadWin32NativeIdentity = (pid: number) => Win32NativeProcessIdentityResult;

function readNativeIdentitySafe(
  pid: number,
  readNativeIdentity: ReadWin32NativeIdentity,
): Win32NativeProcessIdentityResult | null {
  try {
    return readNativeIdentity(pid);
  } catch {
    return null;
  }
}

export function matchesWindowsLocalExecutableWithIdentity(
  pid: number,
  expectedExecutablePath: string,
  scannedExecutablePath: string,
  scannedCommandLine: string,
  registration: AgentProcessRegistration | null,
  readNativeIdentity: ReadWin32NativeIdentity = readWin32ProcessIdentityNative,
): boolean {
  if (!expectedExecutablePath) return false;
  if (matchesWindowsLocalExecutable(expectedExecutablePath, scannedExecutablePath, scannedCommandLine)) {
    return true;
  }
  const identity = registration?.osIdentity;
  if (!identity) return false;
  if (!matchesWindowsLocalExecutable(expectedExecutablePath, identity.executable, '')) return false;
  const native = readNativeIdentitySafe(pid, readNativeIdentity);
  if (!native || native.status !== 'ok') return false;
  if (native.creationTimeTicks !== identity.start) return false;
  return (
    normalizeWin32ExecutablePath(native.executablePath) ===
    normalizeWin32ExecutablePath(identity.executable)
  );
}

export function localWindowsAgentKind(
  row: OsProcessRow,
  registration: AgentProcessRegistration | null,
  entries?: readonly RegisteredLocalAgentProcess[],
  readNativeIdentity: ReadWin32NativeIdentity = readWin32ProcessIdentityNative,
): 'claude' | 'codex' | null {
  if (!registration || (registration.kind !== 'claude' && registration.kind !== 'codex')) return null;
  const entry = entries?.find(item => item.pid === row.pid && item.kind === registration.kind);
  if (!entry?.executablePath) return null;
  const identity = registration.osIdentity;
  if (identity) {
    if (!matchesWindowsLocalExecutable(entry.executablePath, identity.executable, '')) return null;
    const start = row.startIdentity;
    const matchesAtCimMicrosecondPrecision =
      start && /^\d+0$/.test(start) && start.slice(0, -1) === identity.start.slice(0, -1);
    if (start !== identity.start && !matchesAtCimMicrosecondPrecision) return null;
  }
  if (
    !matchesWindowsLocalExecutableWithIdentity(
      row.pid,
      entry.executablePath,
      row.executablePath ?? '',
      row.cmdLineLower,
      registration,
      readNativeIdentity,
    )
  ) {
    return null;
  }
  return registration.kind;
}

export function matchesWindowsLocalExecutable(
  expected: string,
  executablePath: string,
  commandLine: string,
): boolean {
  const normalizedExpected = normalizeWin32ExecutablePath(expected);
  if (!normalizedExpected) return false;
  const trimmedExe = executablePath.trim();
  if (trimmedExe) {
    return normalizeWin32ExecutablePath(trimmedExe) === normalizedExpected;
  }
  const trimmedCmd = commandLine.trim();
  if (!trimmedCmd) return false;
  const candidate = trimmedCmd.startsWith('"')
    ? trimmedCmd.slice(1, trimmedCmd.indexOf('"', 1) === -1 ? undefined : trimmedCmd.indexOf('"', 1))
    : trimmedCmd.split(/\s+/, 1)[0] ?? '';
  if (candidate && normalizeWin32ExecutablePath(candidate) === normalizedExpected) {
    return true;
  }
  const normalizedCmd = trimmedCmd.replace(/\//g, '\\').toLowerCase();
  return (
    normalizedCmd === normalizedExpected ||
    normalizedCmd.startsWith(`${normalizedExpected} `) ||
    normalizedCmd === `"${normalizedExpected}"` ||
    normalizedCmd.startsWith(`"${normalizedExpected}" `)
  );
}
