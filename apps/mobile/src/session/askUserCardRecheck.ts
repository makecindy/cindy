import { useEffect, useRef } from 'react';
import { nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import type { MobileMessageRenderItem } from './messageRenderModel';
import type { RemoteMessage } from './types';

type Around = (sessionId: string, clientId: string, opts?: { radius?: number }) => Promise<RemoteMessage[]>;

function storedStatus(row: RemoteMessage): unknown {
  return row.content && typeof row.content === 'object' && !Array.isArray(row.content)
    ? (row.content as { status?: unknown }).status : undefined;
}

export function uncertainAskUserCardClientIds(items: readonly MobileMessageRenderItem[]): string[] {
  const ids: string[] = [];
  const visit = (list: readonly { type: string }[]) => {
    for (const item of list as MobileMessageRenderItem[]) {
      if (item.type === 'work_group') visit(item.children);
      else if (item.type === 'message' && item.message.kind === 'ask_user' && item.message.askUserCard?.status === 'expired'
        && storedStatus(item.message.source) === 'pending') ids.push(item.message.source.clientId);
    }
  };
  visit(items);
  return ids;
}

export async function recheckAskUserCards({ sessionId, clientIds, around, merge }: {
  sessionId: string;
  clientIds: readonly string[];
  around: Around;
  merge: (rows: RemoteMessage[]) => void;
}): Promise<void> {
  for (const clientId of clientIds) {
    const rows = await around(sessionId, clientId, { radius: 0 }).catch(() => null);
    const fresh = Array.isArray(rows) ? rows.find((row) => row.sessionId === sessionId && row.clientId === clientId) : undefined;
    if (fresh && storedStatus(fresh) !== 'pending') merge([{ ...fresh, cacheReceipt: nextHistoryCacheReceipt() }]);
  }
}

export function useAskUserCardRecheck({ sessionId, deviceId, items, available, around, merge }: {
  sessionId: string;
  deviceId?: string | null;
  items: readonly MobileMessageRenderItem[];
  available: boolean;
  around: Around;
  merge: (rows: RemoteMessage[]) => void;
}): void {
  const checked = useRef(new Set<string>());
  useEffect(() => { checked.current = new Set(); }, [sessionId, deviceId, available]);
  useEffect(() => {
    if (!available) return;
    const clientIds = uncertainAskUserCardClientIds(items).filter((clientId) => !checked.current.has(clientId));
    if (clientIds.length === 0) return;
    for (const clientId of clientIds) checked.current.add(clientId);
    void recheckAskUserCards({ sessionId, clientIds, around, merge });
  }, [items, sessionId, available, around, merge]);
}
