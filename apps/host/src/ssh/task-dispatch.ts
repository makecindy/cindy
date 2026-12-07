import { AsyncLocalStorage } from 'node:async_hooks';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';

export type SshTaskSelection = { remoteHostId: string; workingDir: string; model: string; providerId: string | null };
export interface TaskAuthority extends SshTaskSelection {
  id: string;
  assertCurrent(): void;
}

export type EnqueueScope = {
  id: string;
  clientId: string;
  authority: TaskAuthority;
  assertBeforeAcceptance(): void;
};
export const enqueueScope = new AsyncLocalStorage<EnqueueScope>();
const dispatchScope = new AsyncLocalStorage<TaskAuthority>();

export function currentSshEnqueue(id: string, clientId: string) {
  const scope = enqueueScope.getStore();
  return scope?.id === id && scope.clientId === clientId ? scope : undefined;
}

export function runWithSshDispatch<T>(authority: TaskAuthority | undefined, send: () => T): T {
  return authority ? dispatchScope.run(authority, send) : send();
}

export function checkSshDispatch(id: string, facts: { remoteHostId?: string | null; agentKind?: string }) {
  const scope = dispatchScope.getStore();
  if (!scope || scope.id !== id) return undefined;
  if (facts.remoteHostId !== scope.remoteHostId || facts.agentKind !== 'codex') {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
  }
  scope.assertCurrent();
  return scope;
}

/** Shared Codex transport looks up the current dispatch at the write boundary. */
export function assertSshDispatchHost(hostId: string) {
  const scope = dispatchScope.getStore();
  if (!scope) return;
  if (scope.remoteHostId !== hostId) {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
  }
  scope.assertCurrent();
}
