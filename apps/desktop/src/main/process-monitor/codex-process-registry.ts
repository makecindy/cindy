import { ChildProcess, execFileSync } from 'node:child_process';
import path from 'node:path';
import { readFileSync, readlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { getCodexOwnerGuard } from '@cindy/maker-core/spawn-owned-codex';

import type { AgentProcessRole } from '../../shared/processMonitor.js';
import { readWin32ProcessIdentityNative } from '../utils/win32NativeProbe.js';
import type { MonitoredAgentKind } from './agent-scan.js';

export interface RegisteredProcessIdentity {
  start: string;
  executable: string;
  commandHash: string;
}

export function normalizeProcessExecutable(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return executable;
  let normalized = executable;
  if (normalized.toLowerCase().startsWith('\\\\?\\unc\\')) {
    normalized = `\\${normalized.slice(7)}`;
  } else if (normalized.startsWith('\\\\?\\')) {
    normalized = normalized.slice(4);
  }
  return path.win32.normalize(normalized).toLowerCase();
}

function digestCommand(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function windowsIdentityPowerShellCommand(pid: number): { program: string; args: string[] } {
  const program = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    '$p=Get-Process -Id ' + pid,
    'try { $null=$p.Handle',
    "$r=Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid + "'",
    'if ($p.HasExited) { exit 1 }',
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
    '@{ start=$p.StartTime.ToUniversalTime().Ticks.ToString(); executable=$r.ExecutablePath; command=$r.CommandLine } | ConvertTo-Json -Compress',
    '} finally { $p.Dispose() }',
  ].join('\n');
  return { program, args: ['-NoProfile', '-NonInteractive', '-Command', script] };
}

function parseWindowsPowerShellIdentity(stdout: string): RegisteredProcessIdentity | null {
  try {
    const info = JSON.parse(stdout);
    if (!/^\d+$/.test(info.start) || !info.executable || !info.command) return null;
    return {
      start: info.start,
      executable: normalizeProcessExecutable(info.executable, 'win32'),
      commandHash: digestCommand(info.command),
    };
  } catch {
    return null;
  }
}

function readLinuxProcessStart(pid: number): string | undefined {
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function queryPosixProcess(pid: number, column: string): string {
  return execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', column],
    { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } }).trim();
}

function readOwnedCodexStart(pid: number): string | undefined {
  try {
    return process.platform === 'linux' ? readLinuxProcessStart(pid) : queryPosixProcess(pid, 'lstart=');
  } catch {
    return undefined;
  }
}

export function readRegisteredProcessIdentity(
  pid: number,
  options: { allowSlowWindowsFallback?: boolean } = {},
): RegisteredProcessIdentity | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const native = readWin32ProcessIdentityNative(pid);
      if (native.status === 'ok') {
        return {
          start: native.creationTimeTicks,
          executable: normalizeProcessExecutable(native.executablePath, 'win32'),
          commandHash: digestCommand(native.commandLine),
        };
      }
      if (native.status === 'missing' || options.allowSlowWindowsFallback === false) return null;
      const { program, args } = windowsIdentityPowerShellCommand(pid);
      return parseWindowsPowerShellIdentity(
        execFileSync(program, args, { encoding: 'utf8', timeout: 5000, windowsHide: true }),
      );
    }
    if (process.platform === 'linux') {
      const dir = '/proc/' + pid;
      const start = readLinuxProcessStart(pid);
      const executable = readlinkSync(dir + '/exe');
      const commandHash = createHash('sha256').update(readFileSync(dir + '/cmdline')).digest('hex');
      return start && start === readLinuxProcessStart(pid) ? { start, executable, commandHash } : null;
    }
    const command = queryPosixProcess(pid, 'lstart=,command=');
    const start = /^(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+/.exec(command)?.[1];
    const executable = queryPosixProcess(pid, 'comm=');
    if (!start || !executable || queryPosixProcess(pid, 'lstart=,command=') !== command) return null;
    return { start, executable, commandHash: digestCommand(command) };
  } catch { return null; }
}

interface Registration {
  kind: MonitoredAgentKind;
  role: AgentProcessRole;
  sessionId: string | null;
  label: string | null;
  instanceId: string;
  identity: symbol;
  osIdentity: RegisteredProcessIdentity | null;
  codexChild?: ChildProcess;
}

const registrations = new Map<number, Registration>();

export interface AgentProcessRegistration {
  kind: MonitoredAgentKind;
  role: AgentProcessRole;
  sessionId: string | null;
  label?: string | null;
  osIdentity?: RegisteredProcessIdentity | null;
  instanceId: string;
}

function normalizeProcessLabel(label: string | null | undefined): string | null {
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

export function readInitialTaskHostIdentity(
  pid: number,
  options: {
    platform?: NodeJS.Platform;
    readWindowsNative?: typeof readWin32ProcessIdentityNative;
  } = {},
): RegisteredProcessIdentity | null {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const readNative = options.readWindowsNative ?? readWin32ProcessIdentityNative;
    const native = readNative(pid);
    if (native.status !== 'ok') return null;
    return {
      start: native.creationTimeTicks,
      executable: normalizeProcessExecutable(native.executablePath, 'win32'),
      commandHash: digestCommand(native.commandLine),
    };
  }
  return readRegisteredProcessIdentity(pid);
}

export function registerAgentProcess(
  pid: number,
  kind: MonitoredAgentKind,
  role: AgentProcessRole,
  sessionId?: string | null,
  codexChild?: ChildProcess,
  label?: string | null,
): () => void {
  const identity = Symbol(`${kind}-process-${pid}`);
  const taskOutput = role === 'task-host' && kind === 'codex' && codexChild?.pid === pid && getCodexOwnerGuard(codexChild)
    ? codexChild.stdout
    : null;
  const start = taskOutput ? readOwnedCodexStart(pid) : undefined;
  const registration: Registration = {
    kind,
    role,
    sessionId: sessionId ?? null,
    label: normalizeProcessLabel(label),
    instanceId: randomUUID(),
    identity,
    osIdentity: role === 'task-host' && !taskOutput ? readInitialTaskHostIdentity(pid) : null,
    codexChild,
  };
  registrations.set(pid, registration);
  const captureExecutedIdentity = () => {
    if (!start || registrations.get(pid) !== registration || codexChild?.exitCode !== null || codexChild.signalCode !== null) return;
    const current = readRegisteredProcessIdentity(pid);
    if (current?.start === start) registration.osIdentity = current;
  };
  if (start) taskOutput?.prependOnceListener('data', captureExecutedIdentity);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    taskOutput?.off('data', captureExecutedIdentity);
    if (registrations.get(pid)?.identity === identity) registrations.delete(pid);
  };
}

export function registerCodexProcessRole(pid: number, role: AgentProcessRole, child?: ChildProcess): () => void {
  return registerAgentProcess(pid, 'codex', role, null, child);
}

export function resolveAgentProcessRegistration(pid: number): AgentProcessRegistration | null {
  const registration = registrations.get(pid);
  if (!registration) return null;
  return {
    kind: registration.kind,
    role: registration.role,
    sessionId: registration.sessionId,
    ...(registration.label ? { label: registration.label } : {}),
    instanceId: registration.instanceId,
    ...(registration.osIdentity ? { osIdentity: { ...registration.osIdentity } } : {}),
  };
}

export function listCodexProcessPids(): number[] {
  const pids: number[] = [];
  for (const [pid, registration] of registrations) {
    if (registration.kind === 'codex') pids.push(pid);
  }
  return pids;
}

export function listCodexProcessReapTargets(): Array<{ pid: number; child: ChildProcess | undefined; isCurrent: () => boolean }> {
  return listCodexProcessPids().map(pid => {
    const registration = registrations.get(pid)!;
    const child = registration.codexChild;
    return {
      pid,
      child,
      isCurrent: () => registrations.get(pid) === registration && child instanceof ChildProcess
        && child.pid === pid && !!child.spawnfile && !child.killed
        && child.exitCode === null && child.signalCode === null,
    };
  });
}

export function resolveCodexProcessRole(pid: number): AgentProcessRole | null {
  const registration = registrations.get(pid);
  return registration?.kind === 'codex' ? registration.role : null;
}

export function _resetCodexProcessRegistryForTests(): void {
  registrations.clear();
}
