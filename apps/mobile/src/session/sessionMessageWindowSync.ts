import {
  shouldRefreshLatestMessageWindowOnReopen,
  type MessagePageRetryResult,
} from '@/session/messagePaging';
import type { RemoteSession } from '@/session/types';
import type { MessageHistoryRead } from '@/session/sessionEmptyState';
import { readProgressiveMessageWindow } from '@/device-link/sessionSnapshotSingleFlight';

export function isSessionReadingTailFresh(input: {
  snapshot: { ready: boolean; stale?: boolean };
  cacheRestoring: boolean;
  historyRead: MessageHistoryRead | null;
  subscriptionIdentity: string;
  detailGeneration: number;
}): boolean {
  const { snapshot, cacheRestoring, historyRead, subscriptionIdentity, detailGeneration } = input;
  if (cacheRestoring) return false;
  if (snapshot.ready) return !snapshot.stale;
  // Without a ready outline, cache can position the list but cannot settle
  // entry validation. A raw read must belong to this connection and this visit.
  return historyRead?.source === 'raw' && historyRead.synced
    && historyRead.key === subscriptionIdentity && historyRead.detailGeneration === detailGeneration;
}

interface SessionMessageWindowSync {
  isReopen: boolean;
  eager?: boolean;
  storedSession: RemoteSession | null;
  readMetadata(): Promise<RemoteSession>;
  readLatest(): Promise<MessagePageRetryResult>;
  isCurrent(): boolean;
  isWindowSynced(session: RemoteSession): boolean;
  commitMessages?(page: MessagePageRetryResult): void;
  commit(session: RemoteSession, page: MessagePageRetryResult | null): void;
  /** 历史读取独立确认成功；generation 为启动时快照，ref 为当前访问代次。 */
  historyConfirmation?: {
    key: string;
    detailGeneration: number;
    generation: number;
    generationRef: { current: number };
    source?(): NonNullable<MessageHistoryRead['source']>;
    commit(read: MessageHistoryRead): void;
  };
}

/**
 * History owns its read/commit independently of pending-interaction and input
 * snapshots. A failed projection must not discard a fetched page or prevent a
 * reopened task from checking its history. Full sync/dispatch readiness is
 * still decided by the caller after all resources succeed.
 */
export async function syncSessionMessageWindow(input: SessionMessageWindowSync): Promise<void> {
  const markHistorySynced = () => {
    const confirmation = input.historyConfirmation;
    if (confirmation && input.isCurrent()
      && confirmation.generationRef.current === confirmation.generation) {
      const source = confirmation.source?.();
      confirmation.commit({ key: confirmation.key, synced: true, detailGeneration: confirmation.detailGeneration,
        ...(source ? { source } : {}) });
    }
  };
  const { metadata: session, history: page } = await readProgressiveMessageWindow({
    readMetadata: input.readMetadata,
    readMessages: input.readLatest,
    eager: input.eager ?? !input.isReopen,
    isCurrent: input.isCurrent,
    shouldReadMessages: (metadata) => shouldRefreshLatestMessageWindowOnReopen({
      freshSession: metadata,
      storedSession: input.storedSession,
      messageWindowSynced: input.isWindowSynced(metadata),
    }),
    commitMessages: (history) => {
      input.commitMessages?.(history);
      markHistorySynced();
    },
  });
  if (input.isCurrent()) {
    input.commit(session, page);
    if (page === null) markHistorySynced();
  }
}
