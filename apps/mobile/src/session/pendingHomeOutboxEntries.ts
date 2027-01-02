import type { DurableOutboxRecord } from './durableOutbox';

export type PendingHomeOutboxPhase = 'pending' | 'uploading' | 'creating' | 'failed';

export interface PendingHomeOutboxEntry {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  title: string;
  createdAt: number;
  phase: PendingHomeOutboxPhase;
  retryable: boolean;
  error?: string;
}

export interface SelectPendingHomeOutboxEntriesParams {
  records: readonly DurableOutboxRecord[];
  accountKey: string;
  formalSessionIds?: ReadonlySet<string>;
  formalSessionKeys?: ReadonlySet<string>;
  deviceIdFilter?: string;
}

function hasPendingUploads(record: DurableOutboxRecord): boolean {
  if (record.uploads.length === 0) return false;
  return record.uploads.some((upload) => !record.item.attachmentSlots[upload.slot]);
}

function resolvePhase(record: DurableOutboxRecord): PendingHomeOutboxPhase {
  if (record.state === 'failed') return 'failed';
  if (hasPendingUploads(record)) return 'uploading';
  if (record.creation?.hostCreateStarted || record.creation?.atomicEnqueueStarted || record.state === 'sending' || record.state === 'confirming') {
    return 'creating';
  }
  return 'pending';
}

function deriveEntryTitle(record: DurableOutboxRecord): string {
  const firstMessage = record.creation?.draft.firstMessage?.trim() ?? '';
  if (firstMessage) return firstMessage;
  return record.item.text.trim();
}

/**
 * Selects independent, user-recoverable pending new-session entries for HomeSurface
 * strictly from durable outbox records, without touching creationPreviewOnly,
 * formal visibleSessions, or mobileHomeListCache.
 */
export function selectPendingHomeOutboxEntries(
  params: SelectPendingHomeOutboxEntriesParams,
): PendingHomeOutboxEntry[] {
  const { records, accountKey, formalSessionIds, formalSessionKeys, deviceIdFilter } = params;
  if (!accountKey) return [];

  const bySessionKey = new Map<string, PendingHomeOutboxEntry>();
  for (const record of records) {
    // Only normal first-message creations (not follow-ups, side-chats, or bot group chats).
    if (!record.creation || record.chat || record.thread) continue;
    // Account and device isolation.
    if (record.accountId !== accountKey) continue;
    if (deviceIdFilter && record.deviceId !== deviceIdFilter) continue;
    const key = `${record.deviceId}:${record.item.sessionId}`;
    if (formalSessionKeys ? formalSessionKeys.has(key) : formalSessionIds?.has(record.item.sessionId)) continue;
    // Respect #6281 / #15168: cancelled or returned-to-edit drafts never resurrect on home.
    if (record.cancelRequested || record.creation.cancelled || record.creation.editReady) continue;
    if (record.suspended) continue;
    // Cancelled cleanup outcomes never reappear; accepted/host-owned stay until formal row arrives.
    if (record.cleanupOutcome === 'cancelled') continue;
    // Explicit archived signal persisted by durableOutboxDelivery when found.status === archived.
    if (record.creation.hostArchived) continue;

    const phase = resolvePhase(record);
    const existing = bySessionKey.get(key);
    if (existing && existing.createdAt >= record.createdAt) continue;

    bySessionKey.set(key, {
      sessionId: record.item.sessionId,
      deviceId: record.deviceId,
      deviceName: record.creation.deviceName,
      title: deriveEntryTitle(record),
      createdAt: record.createdAt,
      phase,
      retryable: phase === 'failed' && record.retrySafe !== false,
      ...(record.error ? { error: record.error } : {}),
    });
  }

  return [...bySessionKey.values()].sort((a, b) => b.createdAt - a.createdAt);
}
