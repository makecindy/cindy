import { rememberClaudeProcess } from './windows-claude-ownership.js';
import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { readFileSync, readlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

import type { AgentProcessRole } from '../../shared/processMonitor.js';
import {
  normalizeWin32ExecutablePath,
  readWin32ProcessIdentityNative,
} from '../utils/win32NativeProbe.js';
import { measureProcessQuery } from '../diagnostics/eventLoopLagMonitorCore.js';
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
  return normalizeWin32ExecutablePath(executable);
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
      const birth = () => {
        const fields = readFileSync(dir + '/stat', 'utf8');
        return fields.slice(fields.lastIndexOf(')') + 2).split(' ')[19];
      };
      const start = birth();
      const executable = readlinkSync(dir + '/exe');
      const commandHash = createHash('sha256').update(readFileSync(dir + '/cmdline')).digest('hex');
      return start && start === birth() ? { start, executable, commandHash } : null;
    }
    const query = (column: string) => measureProcessQuery(() =>
      execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', column],
        { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } })).trim();
    const command = query('lstart=,command=');
    const start = /^(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+/.exec(command)?.[1];
    const executable = query('comm=');
    if (!start || !executable || query('lstart=,command=') !== command) return null;
    return { start, executable, commandHash: digestCommand(command) };
  } catch { return null; }
}

export async function readRegisteredProcessIdentityAsync(
  pid: number,
  options: { allowSlowWindowsFallback?: boolean } = {},
): Promise<RegisteredProcessIdentity | null> {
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
      const { stdout } = await execFileAsync(program, args, {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      return parseWindowsPowerShellIdentity(stdout);
    }
    return readRegisteredProcessIdentity(pid, options);
  } catch {
    return null;
  }
}

type RegistrationRole = AgentProcessRole | 'task-executor';

interface Registration {
  kind: MonitoredAgentKind;
  role: RegistrationRole;
  sessionId: string | null;
  label: string | null;
  instanceId: string;
  registeredAtMs: number;
  identity: symbol;
  osIdentity: RegisteredProcessIdentity | null;
  codexChild?: ChildProcess;
}

const registrations = new Map<number, Registration>();

export interface AgentProcessRegistration {
  kind: MonitoredAgentKind;
  role: RegistrationRole;
  sessionId: string | null;
  label?: string | null;
  osIdentity?: RegisteredProcessIdentity | null;
  instanceId: string;
  registeredAtMs?: number;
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
  role: RegistrationRole,
  sessionId?: string | null,
  codexChild?: ChildProcess,
  label?: string | null,
): () => void {
  const identity = Symbol(`${kind}-process-${pid}`);
  const windowsService = process.platform === 'win32' && kind === 'codex' &&
    (role === 'control-plane-service' || role === 'shared');
  const osIdentity = role === 'task-host' || windowsService ? readInitialTaskHostIdentity(pid) : null;
  const forgetClaude = process.platform === 'win32' && kind === 'claude' && osIdentity
    ? rememberClaudeProcess(pid, osIdentity)
    : undefined;
  registrations.set(pid, {
    kind,
    role,
    sessionId: sessionId ?? null,
    label: normalizeProcessLabel(label),
    instanceId: randomUUID(),
    registeredAtMs: Date.now(),
    identity,
    osIdentity,
    codexChild,
  });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    forgetClaude?.();
    if (registrations.get(pid)?.identity === identity) registrations.delete(pid);
  };
}

export interface TrackedExecutionProcess {
  pid?: number | undefined;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  once(event: 'exit' | 'close', listener: () => void): unknown;
}

export function trackTaskExecutionProcess(child: TrackedExecutionProcess, kind: MonitoredAgentKind, sessionId: string): void {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return;
  const pid = child.pid;
  const unregister = registerAgentProcess(pid, kind, 'task-executor', sessionId);
  const finish = (): void => {
    unregister();
    if (isProcessGroupAlive(pid)) detachedCommandGroups.set(pid, kind);
  };
  child.once('exit', finish);
  child.once('close', finish);
}

const detachedCommandGroups = new Map<number, MonitoredAgentKind>();

function isProcessGroupAlive(groupId: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function listDetachedCommandGroups(): Array<{ groupId: number; kind: MonitoredAgentKind }> {
  for (const groupId of detachedCommandGroups.keys()) {
    if (!isProcessGroupAlive(groupId)) detachedCommandGroups.delete(groupId);
  }
  return [...detachedCommandGroups].map(([groupId, kind]) => ({ groupId, kind }));
}

export function registerCodexProcessRole(
  pid: number,
  role: AgentProcessRole,
  child?: ChildProcess,
  sessionId?: string | null,
): () => void {
  const effectiveRole = role === 'task-host' && sessionId === null ? 'shared' : role;
  return registerAgentProcess(pid, 'codex', effectiveRole, role === 'task-host' ? sessionId : null, child);
}

export const hasRegisteredAgentProcesses = (): boolean => registrations.size > 0;

export function resolveAgentProcessRegistration(pid: number, purpose?: 'sample'): AgentProcessRegistration | null {
  const registration = registrations.get(pid);
  if (!registration) return null;
  return {
    kind: registration.kind,
    role: registration.role,
    sessionId: registration.sessionId,
    ...(registration.label ? { label: registration.label } : {}),
    instanceId: registration.instanceId,
    ...(purpose === 'sample' ? { registeredAtMs: registration.registeredAtMs } : {}),
    ...(registration.osIdentity ? { osIdentity: { ...registration.osIdentity } } : {}),
  };
}

export interface RegisteredLocalAgentProcess {
  pid: number;
  kind: 'claude' | 'codex';
  executablePath?: string;
}

function isExitedCodexChild(registration: Registration): boolean {
  return Boolean(
    registration.codexChild &&
    (registration.codexChild.exitCode !== null || registration.codexChild.signalCode !== null),
  );
}

export function listRegisteredLocalAgentProcesses(): RegisteredLocalAgentProcess[] {
  const rows: RegisteredLocalAgentProcess[] = [];
  for (const [pid, registration] of registrations) {
    if (registration.role === 'task-executor') continue;
    if (registration.kind !== 'claude' && registration.kind !== 'codex') continue;
    if (isExitedCodexChild(registration)) continue;
    rows.push({
      pid,
      kind: registration.kind,
      ...(registration.osIdentity?.executable ? { executablePath: registration.osIdentity.executable } : {}),
    });
  }
  return rows;
}

export function listTaskExecutorProcesses(): Array<{ pid: number; kind: MonitoredAgentKind }> {
  const rows: Array<{ pid: number; kind: MonitoredAgentKind }> = [];
  for (const [pid, registration] of registrations) {
    if (registration.role === 'task-executor') rows.push({ pid, kind: registration.kind });
  }
  return rows;
}

export function listRegisteredAgentProcessRoots(): Array<{ pid: number; kind: MonitoredAgentKind }> {
  const rows: Array<{ pid: number; kind: MonitoredAgentKind }> = [];
  for (const [pid, registration] of registrations) {
    if (isExitedCodexChild(registration)) continue;
    rows.push({ pid, kind: registration.kind });
  }
  return rows;
}

export function listCodexProcessPids(): number[] {
  const pids: number[] = [];
  for (const [pid, registration] of registrations) {
    if (registration.kind === 'codex' && registration.role !== 'task-executor') pids.push(pid);
  }
  return pids;
}

export function listCodexProcessReapTargets(): Array<{ pid: number; isCurrent: () => boolean }> {
  return listCodexProcessPids().map(pid => {
    const registration = registrations.get(pid)!;
    const child = registration.codexChild;
    return {
      pid,
      isCurrent: () => registrations.get(pid) === registration && child instanceof ChildProcess
        && child.pid === pid && !!child.spawnfile && !child.killed
        && child.exitCode === null && child.signalCode === null,
    };
  });
}

export function resolveCodexProcessRole(pid: number): AgentProcessRole | null {
  const registration = registrations.get(pid);
  return registration?.kind === 'codex' && registration.role !== 'task-executor' ? registration.role : null;
}

export function _resetCodexProcessRegistryForTests(): void {
  detachedCommandGroups.clear();
  registrations.clear();
}
