import {
  shouldRefreshLatestMessageWindowOnReopen,
  type MessagePageRetryResult,
} from '@/session/messagePaging';
import type { RemoteMessage, RemoteSession } from '@/session/types';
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
  return historyRead?.source === 'raw' && historyRead.synced
    && historyRead.key === subscriptionIdentity && historyRead.detailGeneration === detailGeneration;
}

interface SessionMessageWindowSync {
  isReopen: boolean;
  eager?: boolean;
  forceLatest?: boolean;
  storedSession: RemoteSession | null;
  readMetadata(): Promise<RemoteSession>;
  readLatest(): Promise<MessagePageRetryResult>;
  isCurrent(): boolean;
  isWindowSynced(session: RemoteSession): boolean;
  commitMessages?(page: MessagePageRetryResult): void;
  commit(session: RemoteSession, page: MessagePageRetryResult | null): void;
  historyConfirmation?: {
    key: string;
    detailGeneration: number;
    generation: number;
    generationRef: { current: number };
    source?(): NonNullable<MessageHistoryRead['source']>;
    commit(read: MessageHistoryRead): void;
  };
}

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
    shouldReadMessages: (metadata) => input.forceLatest === true || shouldRefreshLatestMessageWindowOnReopen({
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

export async function readReplacementCoveringSends(input: {
  baseline: readonly RemoteMessage[];
  storedRows(): readonly RemoteMessage[];
  read(): Promise<MessagePageRetryResult>;
  isCurrent(): boolean;
}): Promise<MessagePageRetryResult> {
  let before = input.baseline;
  for (let rereads = 0; ; rereads += 1) {
    const page = await input.read();
    if (rereads === 2 || !input.isCurrent()) return page;
    const known = [...before, ...page.messages];
    const ids = new Set(known.map((row) => row.id).filter(Boolean));
    const clientIds = new Set(known.map((row) => row.clientId).filter(Boolean));
    before = input.storedRows();
    if (before.every((row) => row.role !== 'user' || ids.has(row.id) || clientIds.has(row.clientId))) return page;
  }
}
