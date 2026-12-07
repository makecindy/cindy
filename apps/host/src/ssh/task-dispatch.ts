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

export function requireSshTaskDispatch(id: string, facts: {
  remoteHostId: string; agentKind: string; workingDir: string | null;
}) {
  const scope = checkSshDispatch(id, facts);
  if (!scope) {
    throw createIpcError('UNSUPPORTED_CAPABILITY', 'Host requires an authorized SSH task send');
  }
  if (facts.workingDir !== scope.workingDir) {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task directory changed');
  }
  return scope;
}

export function assertSshPlainContent(item: Record<string, unknown>) {
  for (const field of ['files', 'attachments', 'mentions', 'sessionRefs', 'agentReferences', 'sessionRefDevices']) {
    if (item[field] != null && (!Array.isArray(item[field]) || item[field].length)) {
      throw createIpcError('UNSUPPORTED_CAPABILITY', 'SSH task input currently supports text only');
    }
  }
}

export function assertSshDispatchHost(hostId: string) {
  const scope = dispatchScope.getStore();
  if (!scope) return;
  if (scope.remoteHostId !== hostId) {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
  }
  scope.assertCurrent();
}
