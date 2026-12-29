import { historyViewLeaves, historyWorkSummaries } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { findRemoteHistoryView } from './remoteHistoryViews';
import type { RemoteMessage } from './types';

export interface MessageDeletionReceipt {
  confirms(returnedClientIds: unknown): boolean;
  retain(returnedClientIds: unknown): void;
  release(): void;
}

interface PendingDeletion {
  sessionId: string;
  observe(deviceId: string, payload: Record<string, unknown>): void;
  claim(deviceId: string, sessionId: string, payload: Record<string, unknown>): boolean;
}

type DeletionPhase = 'requesting' | 'pushed' | 'retained';

const PENDING_DELETION_TTL_MS = 60_000;
const pendingDeletions = new Set<PendingDeletion>();

function completeGroup(value: unknown): Set<string> | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every((id): id is string => typeof id === 'string' && id.length > 0) ? new Set(value) : null;
}

function sameGroup(left: ReadonlySet<string>, right: ReadonlySet<string> | null): boolean {
  return right !== null && left.size === right.size && [...left].every(id => right.has(id));
}

function includesDeleted(ids: ReadonlySet<string>, messages: readonly RemoteMessage[]): boolean {
  return messages.some(message => ids.has(message.clientId) || ids.has(message.id));
}

function historyIncludesDeleted(ids: ReadonlySet<string>, view: ReturnType<typeof findRemoteHistoryView>): boolean {
  if (!view) return false;
  const { items, details } = view.getSnapshot();
  return historyViewLeaves(items).some(item => item.type === 'messages' && includesDeleted(ids, item.messages))
    || [...details.values()].some(detail => includesDeleted(ids, detail.messages))
    || historyWorkSummaries(items).some(summary => [
      summary.firstMessageId, summary.lastMessageId, summary.firstStoredMessageId, summary.lastStoredMessageId,
      summary.anchorClientId, ...(summary.liveMessageIds ?? []),
    ].some(id => id !== undefined && ids.has(id)));
}

export function trackMessageDeletion({ deviceId, sessionId, clientId, isPageCurrent, subscribePage, getMessages, subscribeMessages }: {
  deviceId: string;
  sessionId: string;
  clientId: string;
  isPageCurrent: () => boolean;
  subscribePage: (listener: () => void) => () => void;
  getMessages: () => readonly RemoteMessage[];
  subscribeMessages: (listener: () => void) => () => void;
}): MessageDeletionReceipt {
  const owner = getMobileAuthOwner();
  let phase: DeletionPhase = 'requesting';
  let deleted: Set<string> | null = null;
  let view: ReturnType<typeof findRemoteHistoryView>;
  let subscriptions: Array<() => void> = [];
  let active = true;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (!active) return;
    active = false;
    pendingDeletions.delete(pending);
    deleted = null;
    view = undefined;
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = undefined;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
  };
  const armExpiry = () => {
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = setTimeout(release, PENDING_DELETION_TTL_MS);
  };
  const verify = () => {
    if (!active || !isPageCurrent() || !isMobileAuthOwnerCurrent(owner)) {
      release();
      return;
    }
    if (deleted && (findRemoteHistoryView(deviceId, sessionId) !== view
      || includesDeleted(deleted, getMessages()) || historyIncludesDeleted(deleted, view))) release();
  };
  const watchHistory = (group: Set<string>) => {
    deleted = group;
    view = findRemoteHistoryView(deviceId, sessionId);
    subscriptions.push(subscribeMessages(verify), ...(view ? [view.subscribe(verify)] : []));
  };
  const pending: PendingDeletion = {
    sessionId,
    observe(sourceDeviceId, payload) {
      if (phase === 'retained') return;
      const group = completeGroup(payload.clientIds);
      if (sourceDeviceId !== deviceId || payload.clientId !== clientId || !group?.has(clientId)
        || (deleted && !sameGroup(deleted, group))) {
        release();
        return;
      }
      if (!deleted) {
        phase = 'pushed';
        watchHistory(group);
      }
      verify();
    },
    claim(sourceDeviceId, sourceSessionId, payload) {
      if (phase !== 'retained') return false;
      verify();
      if (!active) return false;
      const group = completeGroup(payload.clientIds);
      const matches = sourceDeviceId === deviceId && sourceSessionId === sessionId
        && payload.clientId === clientId && group !== null && group.has(clientId)
        && deleted !== null && sameGroup(deleted, group);
      release();
      return matches;
    },
  };
  pendingDeletions.add(pending);
  subscriptions.push(subscribeMobileAuthOwner(verify), subscribePage(verify));
  armExpiry();
  return {
    confirms(returnedClientIds) {
      verify();
      if (!active || phase !== 'pushed' || !deleted) return false;
      if (!sameGroup(deleted, completeGroup(returnedClientIds))) return false;
      release();
      return true;
    },
    retain(returnedClientIds) {
      if (!active) return;
      verify();
      if (!active || phase !== 'requesting') {
        release();
        return;
      }
      const group = completeGroup(returnedClientIds);
      if (!group?.has(clientId)) {
        release();
        return;
      }
      phase = 'retained';
      watchHistory(group);
      armExpiry();
      verify();
    },
    release,
  };
}

export function claimMessageDeletionReadingPosition(
  deviceId: string,
  sessionId: string,
  payload: Record<string, unknown>,
): boolean {
  let keepReadingPosition = false;
  for (const pending of [...pendingDeletions]) {
    if (pending.claim(deviceId, sessionId, payload)) keepReadingPosition = true;
  }
  return keepReadingPosition;
}

export function observeMessageDeletion(deviceId: string, sessionId: string, payload: Record<string, unknown>): void {
  for (const pending of [...pendingDeletions]) {
    if (pending.sessionId === sessionId) pending.observe(deviceId, payload);
  }
}
