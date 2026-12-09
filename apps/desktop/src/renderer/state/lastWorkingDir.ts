import type { Session } from '../lib/ccAgent.types';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir';

export type TaskSettingsScope =
  | { kind: 'device' }
  | { kind: 'project'; workingDir: string }
  | { kind: 'remote' }
  | { kind: 'pending' };

type ScopeSession = Pick<Session, 'deviceLinkDeviceId' | 'remoteHostId' | 'workspaceKind' | 'workingDir'>;

export function resolveTaskSettingsScope(
  session: ScopeSession | null,
  origin: 'local' | 'remote' | 'pending',
): TaskSettingsScope {
  if (origin === 'remote' || session?.deviceLinkDeviceId) return { kind: 'remote' };
  if (!session || origin === 'pending') return { kind: 'pending' };
  if (!session.remoteHostId && session.workspaceKind === 'project') {
    const workingDir = normalizeWorkingDirForStorage(session.workingDir);
    return workingDir ? { kind: 'project', workingDir } : { kind: 'pending' };
  }
  return { kind: 'device' };
}

let lastTask: { sessionId?: string; scope: TaskSettingsScope } = { scope: { kind: 'device' } };
const listeners = new Set<() => void>();

export function setLastTaskScope(sessionId: string | undefined, scope: TaskSettingsScope): void {
  if (lastTask.sessionId === sessionId && lastTask.scope.kind === scope.kind
    && (scope.kind !== 'project' || lastTask.scope.kind === 'project' && lastTask.scope.workingDir === scope.workingDir)) return;
  lastTask = { sessionId, scope };
  for (const listener of listeners) listener();
}

export function getLastTaskScope() {
  return lastTask;
}

export function getLastWorkingDir(): string | null {
  return lastTask.scope.kind === 'project' ? lastTask.scope.workingDir : null;
}

export function subscribeToLastWorkingDir(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
