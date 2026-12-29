import { AsyncLocalStorage } from 'node:async_hooks';
import { reconcileSessionRefsForText, type AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { collectQueuedAttachmentRefs } from '../../../desktop/src/shared/queuedAttachmentRefs.js';
import { throwRemoteTargetUnavailable } from '../agent/remoteTargetCore.js';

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
    throwRemoteTargetUnavailable('ssh', 'Host requires an authorized SSH task send');
  }
  if (facts.workingDir !== scope.workingDir) {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task directory changed');
  }
  return scope;
}

const SSH_NON_TEXT_FIELDS = ['files', 'attachments', 'mentions', 'sessionRefs', 'agentReferences', 'sessionRefDevices',
  'trustedSessionReferenceContexts'] as const;

type SshInputFields = Partial<Record<(typeof SSH_NON_TEXT_FIELDS)[number], unknown>>;
const textOnlyError = () => createIpcError('UNSUPPORTED_CAPABILITY', 'SSH task input currently supports text only');

export function assertSshInputFields(item: SshInputFields) {
  if (SSH_NON_TEXT_FIELDS.some(field => {
    const value = item[field];
    return value != null && (!Array.isArray(value) || value.length > 0);
  })) throw textOnlyError();
}

export function assertSshPlainContent(item: SshInputFields & { text?: unknown; persistedContent?: unknown }) {
  assertSshInputFields(item);
  if (collectQueuedAttachmentRefs(item).size > 0
    || [item.text, item.persistedContent].some(text => typeof text === 'string' && reconcileSessionRefsForText(text, undefined).length > 0)) {
    throw textOnlyError();
  }
}

export function assertSshQueuedInput(item: AgentInputQueuedMessage, remoteHostId = item.createOpts.remoteHostId) {
  if (remoteHostId) assertSshPlainContent(item);
}

export function assertSshDispatchHost(hostId: string) {
  const scope = dispatchScope.getStore();
  if (!scope) return;
  if (scope.remoteHostId !== hostId) {
    throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
  }
  scope.assertCurrent();
}
