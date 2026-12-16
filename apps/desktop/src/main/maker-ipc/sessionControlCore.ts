import {
  normalizeAgentInputClearBoundaryMs, updateQueuedMessageText,
  type AgentInputCreateOpts, type AgentInputQueuedMessage, type AgentInputSessionReferenceContext,
} from '../../shared/agentInputQueue.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { clearLocalTaskActionInputAuth } from './taskActionAuthorization.js';

export function toggleQueueLock(list: string[], value: string, enabled: boolean): string[] {
  if (!value) return list;
  const has = list.includes(value);
  if (enabled) return has ? list : [...list, value];
  return has ? list.filter((item) => item !== value) : list;
}

export function updateInteractionLock(state: {
  queueInteractionLocks: string[];
  interactionLocksPreservedOnStop: string[];
}, lockId: string, locked: boolean, preserveOnStop?: boolean): void {
  state.queueInteractionLocks = toggleQueueLock(state.queueInteractionLocks, lockId, locked);
  if (!locked) {
    state.interactionLocksPreservedOnStop = state.interactionLocksPreservedOnStop.filter(
      (id) => id !== lockId,
    );
  } else if (preserveOnStop) {
    state.interactionLocksPreservedOnStop = toggleQueueLock(
      state.interactionLocksPreservedOnStop,
      lockId,
      true,
    );
  }
}

export function cancelSessionUsageWait(state: {
  usageLimitWait: { token: number } | null;
  networkRecoveryWait: unknown;
}, token?: number): boolean {
  let changed = false;
  if (state.usageLimitWait && (token === undefined || state.usageLimitWait.token === token)) {
    state.usageLimitWait = null;
    changed = true;
  }
  if (token === undefined && state.networkRecoveryWait) {
    state.networkRecoveryWait = null;
    changed = true;
  }
  return changed;
}

export function nextSessionClearBoundary(previous: number | null, clearedAt: string | number): number {
  const observed = normalizeAgentInputClearBoundaryMs(clearedAt) ?? Date.now();
  return previous === null ? observed : Math.max(previous, observed);
}

export function editQueueText(entry: AgentInputQueuedMessage, newText: string,
  sessionRefs: AgentInputQueuedMessage['sessionRefs'], sessionRefDevices: AgentInputQueuedMessage['sessionRefDevices'],
  trustedSessionReferenceContexts: AgentInputSessionReferenceContext[] | undefined, requireTrustedSnapshot: boolean,
  finalizeUpdatedMessage?: (updated: AgentInputQueuedMessage, previous: AgentInputQueuedMessage) => AgentInputQueuedMessage,
): AgentInputQueuedMessage {
  const refsForUpdate = requireTrustedSnapshot && sessionRefs === undefined ? [] : sessionRefs;
  const updated = updateQueuedMessageText(entry, newText, refsForUpdate, sessionRefDevices);
  if (requireTrustedSnapshot && updated.sessionRefs && updated.sessionRefs.length > 0) {
    updated.sessionReferencesRequireTrustedSnapshot = true;
    if (trustedSessionReferenceContexts) {
      updated.trustedSessionReferenceContexts = trustedSessionReferenceContexts;
    }
  } else if (requireTrustedSnapshot) {
    delete updated.sessionReferencesRequireTrustedSnapshot;
    delete updated.trustedSessionReferenceContexts;
  }
  const textOrRefsChanged = updated.text !== entry.text
    || updated.persistedContent !== entry.persistedContent
    || updated.sessionRefs !== entry.sessionRefs;
  if (textOrRefsChanged) clearLocalTaskActionInputAuth(updated);
  return finalizeUpdatedMessage && textOrRefsChanged
    ? finalizeUpdatedMessage(updated, entry)
    : updated;
}

export function finalizeQueueContent(current: AgentInputQueuedMessage, updated: AgentInputQueuedMessage,
  finalizeUpdatedMessage?: (updated: AgentInputQueuedMessage, previous: AgentInputQueuedMessage) => AgentInputQueuedMessage,
): AgentInputQueuedMessage {
  const authorizationContentChanged = updated.text !== current.text
    || updated.persistedContent !== current.persistedContent
    || updated.files !== current.files
    || updated.mentions !== current.mentions
    || updated.sessionRefs !== current.sessionRefs
    || updated.agentReferences !== current.agentReferences;
  if (authorizationContentChanged) clearLocalTaskActionInputAuth(updated);
  return finalizeUpdatedMessage && authorizationContentChanged ? finalizeUpdatedMessage(updated, current) : updated;
}

export function hasQueuedCompactBarrier(state: {
  pendingQueue: readonly unknown[]; pendingCompacts: readonly unknown[]; queuePaused: boolean;
  queueInteractionLocks: readonly string[]; steeringQueueClientIds: readonly string[]; queueAbortPending: boolean;
}): boolean {
  return state.pendingQueue.length > 0 || state.pendingCompacts.length > 0 || state.queuePaused
    || state.queueInteractionLocks.length > 0 || state.steeringQueueClientIds.length > 0 || state.queueAbortPending;
}

export function compactInputOptions(createOpts: unknown): AgentInputCreateOpts {
  if (!createOpts || typeof createOpts !== 'object') {
    throwIpcError('INVALID_PARAMS', 'createOpts required');
  }
  const options = createOpts as AgentInputCreateOpts;
  if (options.agentKind !== 'claude-code') {
    throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
  }
  return options;
}
