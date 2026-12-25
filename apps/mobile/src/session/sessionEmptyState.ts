import type { DeviceLinkStatus } from '@cindy/device-link';

export interface MessageEmptyStateInput {
  loading: boolean;
  showSyncingShell: boolean;
  messageCount: number;
  hasSyncedThisOpen: boolean;
  remoteUnavailable: boolean;
}

export function shouldSuppressEmptyMessageState(input: MessageEmptyStateInput): boolean {
  if (input.loading || input.showSyncingShell) return true;
  if (input.messageCount === 0 && !input.hasSyncedThisOpen && !input.remoteUnavailable) return true;
  return false;
}

export type MessageHistoryRead = {
  key: string;
  synced: boolean;
  source?: 'outline' | 'raw';
  detailGeneration?: number;
};

export interface SessionMessageEmptyStateInput {
  loading: boolean;
  showSyncingShell: boolean;
  subscriptionIdentity: string;
  historyRead: MessageHistoryRead | null;
  historySnapshot: { ready: boolean; items: readonly unknown[] };
  messageCount: number;
  status: DeviceLinkStatus;
  targetAvailable: boolean | null;
  remoteUnavailableReason: string | null;
  historyNotCachedMessage: string;
}

export function shouldShowCachedHistoryNotice(status: DeviceLinkStatus, targetAvailable: boolean | null): boolean {
  return status === 'online' && targetAvailable === false;
}

export function resolveSessionMessageEmptyState(input: SessionMessageEmptyStateInput) {
  const hasSyncedHistory = input.historyRead?.synced !== false
    && (input.historyRead?.key === input.subscriptionIdentity || input.historySnapshot.ready);
  const remoteUnavailable = !!input.remoteUnavailableReason
    || shouldShowCachedHistoryNotice(input.status, input.targetAvailable);
  return {
    syncingWhileEmpty: shouldSuppressEmptyMessageState({
      loading: input.loading,
      showSyncingShell: input.showSyncingShell,
      messageCount: input.historySnapshot.ready ? input.historySnapshot.items.length : input.messageCount,
      hasSyncedThisOpen: hasSyncedHistory,
      remoteUnavailable,
    }),
    emptyMessage: !hasSyncedHistory && remoteUnavailable ? input.historyNotCachedMessage : undefined,
  };
}

export interface RemoteListEmptyStateInput {
  itemCount: number;
  hasSyncedThisOpen: boolean;
  loading?: boolean;
  failed?: boolean;
}

export function shouldSuppressRemoteListEmptyState(input: RemoteListEmptyStateInput): boolean {
  return input.itemCount === 0 && (!input.hasSyncedThisOpen || input.loading === true || input.failed === true);
}
