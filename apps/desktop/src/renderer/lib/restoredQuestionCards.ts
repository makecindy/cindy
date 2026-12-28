import { useCallback, useEffect, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import * as messageService from '@/lib/messageService';
import { mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';

export interface RestoredQuestionCard {
  clientId: string;
  requestId: string;
  askedAt: number | null;
  message: ChatMessage | null;
}

export interface RestoredQuestionCards {
  batch: string;
  cards: RestoredQuestionCard[];
}

async function loadCard(sessionId: string, clientId: string, requestId: string): Promise<RestoredQuestionCard | null> {
  const rows = await messageService.aroundClientId(sessionId, clientId, { radius: 0 });
  const row = rows.find((item) => item.sessionId === sessionId && item.clientId === clientId && item.role === 'ask_user');
  if (!row) return null;
  const [message] = mapServerMessages([row]);
  if (!message || message.askUserRequestId !== requestId) return null;
  return { clientId, requestId, askedAt: new Date(row.createdAt).getTime(), message: { ...message, askUserStatus: 'expired' } };
}

export async function verifyRestoredQuestionIds(sessionId: string): Promise<string[]> {
  const restored = await window.electronAPI?.agentIsland?.listRestoredQuestionCards?.(sessionId, { verify: true });
  return restored?.cards.map((card) => card.clientId) ?? [];
}

export async function readRestoredQuestionCards(sessionId: string): Promise<RestoredQuestionCards | null> {
  const restored = await window.electronAPI?.agentIsland?.listRestoredQuestionCards?.(sessionId);
  if (!restored?.cards.length) return null;
  const cards = await Promise.all(restored.cards.map((card) => loadCard(sessionId, card.clientId, card.requestId)
    .catch(() => ({ clientId: card.clientId, requestId: card.requestId, askedAt: null, message: null }))));
  const loaded = cards.filter((card): card is RestoredQuestionCard => card !== null);
  return loaded.length ? { batch: restored.batch, cards: loaded } : null;
}

export function useRestoredQuestionCards(sessionId: string | null | undefined): {
  restored: RestoredQuestionCards | null;
  refresh: () => Promise<RestoredQuestionCards | null>;
} {
  const [state, setState] = useState<{ sessionId: string | null | undefined; restored: RestoredQuestionCards | null }>({ sessionId, restored: null });
  const refresh = useCallback(async () => {
    if (!sessionId) return null;
    const owner = getDataOwnerGeneration();
    const restored = await readRestoredQuestionCards(sessionId).catch(() => null);
    if (isDataOwnerGenerationCurrent(owner)) setState({ sessionId, restored });
    return restored;
  }, [sessionId]);
  useEffect(() => {
    setState({ sessionId, restored: null });
    if (!sessionId) return undefined;
    void refresh();
    return window.electronAPI?.agentIsland?.onRestoredAwaitingQuestionsChanged?.(() => { void refresh(); });
  }, [refresh, sessionId]);
  return { restored: state.sessionId === sessionId ? state.restored : null, refresh };
}
