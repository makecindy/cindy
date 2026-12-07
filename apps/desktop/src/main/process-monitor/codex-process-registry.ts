import { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { AgentProcessRole } from '../../shared/processMonitor.js';
import type { MonitoredAgentKind } from './agent-scan.js';

interface Registration {
  kind: MonitoredAgentKind;
  role: AgentProcessRole;
  sessionId: string | null;
  label: string | null;
  instanceId: string;
  identity: symbol;
  codexChild?: ChildProcess;
}

const registrations = new Map<number, Registration>();

export interface AgentProcessRegistration {
  kind: MonitoredAgentKind;
  role: AgentProcessRole;
  sessionId: string | null;
  label?: string | null;
  instanceId: string;
}

function normalizeProcessLabel(label: string | null | undefined): string | null {
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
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
  registrations.set(pid, {
    kind,
    role,
    sessionId: sessionId ?? null,
    label: normalizeProcessLabel(label),
    instanceId: randomUUID(),
    identity,
    codexChild,
  });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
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
  };
}

export function updateAgentProcessLabel(pid: number, label: string | null | undefined): void {
  const registration = registrations.get(pid);
  if (!registration) return;
  registration.label = normalizeProcessLabel(label);
}

export function listCodexProcessPids(): number[] {
  const pids: number[] = [];
  for (const [pid, registration] of registrations) {
    if (registration.kind === 'codex') pids.push(pid);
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
  return registration?.kind === 'codex' ? registration.role : null;
}

export function _resetCodexProcessRegistryForTests(): void {
  registrations.clear();
}
