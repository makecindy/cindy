import { historyViewLeaves, historyWorkSummaries } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { findRemoteHistoryView } from './remoteHistoryViews';
import type { RemoteMessage } from './types';

export interface MessageDeletionReceipt {
  confirms(returnedClientIds: unknown): boolean;
  release(): void;
}

interface PendingDeletion {
  sessionId: string;
  observe(deviceId: string, payload: Record<string, unknown>): void;
}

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

export function trackMessageDeletion({ deviceId, sessionId, clientId, isPageCurrent, getMessages, subscribeMessages }: {
  deviceId: string;
  sessionId: string;
  clientId: string;
  isPageCurrent: () => boolean;
  getMessages: () => readonly RemoteMessage[];
  subscribeMessages: (listener: () => void) => () => void;
}): MessageDeletionReceipt {
  const owner = getMobileAuthOwner();
  let deleted: Set<string> | null = null;
  let view: ReturnType<typeof findRemoteHistoryView>;
  let subscriptions: Array<() => void> = [];
  const release = () => {
    pendingDeletions.delete(pending);
    deleted = null;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
  };
  const verify = () => {
    if (deleted && (!isPageCurrent() || !isMobileAuthOwnerCurrent(owner)
      || findRemoteHistoryView(deviceId, sessionId) !== view
      || includesDeleted(deleted, getMessages()) || historyIncludesDeleted(deleted, view))) release();
  };
  const pending: PendingDeletion = {
    sessionId,
    observe(sourceDeviceId, payload) {
      const group = completeGroup(payload.clientIds);
      if (sourceDeviceId !== deviceId || payload.clientId !== clientId || !group?.has(clientId)
        || (deleted && !sameGroup(deleted, group))) {
        release();
        return;
      }
      if (!deleted) {
        deleted = group;
        view = findRemoteHistoryView(deviceId, sessionId);
        subscriptions = [subscribeMessages(verify), ...(view ? [view.subscribe(verify)] : [])];
      }
      verify();
    },
  };
  pendingDeletions.add(pending);
  return {
    confirms(returnedClientIds) {
      verify();
      return deleted !== null && sameGroup(deleted, completeGroup(returnedClientIds));
    },
    release,
  };
}

export function observeMessageDeletion(deviceId: string, sessionId: string, payload: Record<string, unknown>): void {
  for (const pending of pendingDeletions) {
    if (pending.sessionId === sessionId) pending.observe(deviceId, payload);
  }
}
