import { useEffect, useRef } from 'react';
import { nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '../auth/authOwnerGeneration';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteMessage } from './types';

type Around = (sessionId: string, clientId: string, opts?: { radius?: number }) => Promise<RemoteMessage[]>;

function storedCard(row: RemoteMessage): { status?: unknown; requestId?: unknown } | undefined {
  return row.content && typeof row.content === 'object' && !Array.isArray(row.content)
    ? row.content as { status?: unknown; requestId?: unknown } : undefined;
}

export function uncertainAskUserCardClientIds(
  rows: readonly RemoteMessage[],
  pendingQuestionIds: ReadonlySet<string> | undefined,
): string[] {
  if (!pendingQuestionIds) return [];
  return rows.flatMap((row) => {
    const card = row.role === 'ask_user' ? storedCard(row) : undefined;
    return card?.status === 'pending' && typeof card.requestId === 'string' && !pendingQuestionIds.has(card.requestId)
      ? [row.clientId] : [];
  });
}

function sessionClearedAtMs(sessionId: string): number | null {
  const clearedAt = Date.parse(remoteSessionStore.getSessions().find((session) => session.id === sessionId)?.clearedAt ?? '');
  return Number.isFinite(clearedAt) ? clearedAt : null;
}

export async function recheckAskUserCards({ sessionId, clientIds, around, merge, clearedAtMs = () => sessionClearedAtMs(sessionId) }: {
  sessionId: string;
  clientIds: readonly string[];
  around: Around;
  merge: (rows: RemoteMessage[]) => void;
  clearedAtMs?: () => number | null;
}): Promise<void> {
  for (const clientId of clientIds) {
    const owner = getMobileAuthOwner();
    const rows = await around(sessionId, clientId, { radius: 0 }).catch(() => null);
    if (!isMobileAuthOwnerCurrent(owner)) return;
    const fresh = Array.isArray(rows) ? rows.find((row) => row.sessionId === sessionId && row.clientId === clientId) : undefined;
    const clearedAt = clearedAtMs();
    if (fresh && storedCard(fresh)?.status !== 'pending' && (clearedAt === null || Date.parse(fresh.createdAt) > clearedAt)) {
      merge([{ ...fresh, cacheReceipt: nextHistoryCacheReceipt() }]);
    }
  }
}

export function useAskUserCardRecheck({ sessionId, deviceId, rows, pendingQuestionIds, available, around, merge }: {
  sessionId: string;
  deviceId?: string | null;
  rows: readonly RemoteMessage[];
  pendingQuestionIds: ReadonlySet<string> | undefined;
  available: boolean;
  around: Around;
  merge: (rows: RemoteMessage[]) => void;
}): void {
  const checked = useRef(new Set<string>());
  useEffect(() => { checked.current = new Set(); }, [sessionId, deviceId, available]);
  useEffect(() => {
    if (!available) return;
    const clientIds = uncertainAskUserCardClientIds(rows, pendingQuestionIds).filter((clientId) => !checked.current.has(clientId));
    if (clientIds.length === 0) return;
    for (const clientId of clientIds) checked.current.add(clientId);
    void recheckAskUserCards({ sessionId, clientIds, around, merge });
  }, [rows, pendingQuestionIds, sessionId, available, around, merge]);
}
