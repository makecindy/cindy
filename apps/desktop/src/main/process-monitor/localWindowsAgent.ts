import { normalizeWin32ExecutablePath } from '../utils/win32NativeProbe.js';
import type { OsProcessRow } from './agent-scan.js';
import type { AgentProcessRegistration, RegisteredLocalAgentProcess } from './codex-process-registry.js';

export type ListLocalAgentProcesses = () => readonly RegisteredLocalAgentProcess[];

export function localWindowsAgentKind(
  row: OsProcessRow,
  registration: AgentProcessRegistration | null,
  entries?: readonly RegisteredLocalAgentProcess[],
): 'claude' | 'codex' | null {
  if (!registration || (registration.kind !== 'claude' && registration.kind !== 'codex')) return null;
  const entry = entries?.find(item => item.pid === row.pid && item.kind === registration.kind);
  if (!entry?.executablePath || !matchesWindowsLocalExecutable(entry.executablePath, '', row.cmdLineLower)) return null;
  const identity = registration.osIdentity;
  if (identity) {
    if (!matchesWindowsLocalExecutable(entry.executablePath, identity.executable, '')) return null;
    // CIM reports creation time in microseconds, native FILETIME in 100 ns ticks.
    const start = row.startIdentity;
    if (start !== identity.start && !(start && /^\d+0$/.test(start) && start.slice(0, -1) === identity.start.slice(0, -1))) {
      return null;
    }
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
