import { useSyncExternalStore } from 'react';
import { parseOrcaCommunicationContent } from './userMessageDisplayText';

interface ShareableMessageLike {
  role: string;
  clientId?: string | undefined;
  content?: string | undefined;
  systemCardType?: unknown;
  isSyntheticTrigger?: boolean | undefined;
}

export function isShareableMessage(message: ShareableMessageLike): boolean {
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (message.systemCardType) return false;
  if (message.isSyntheticTrigger) return false;
  if (message.role === 'user' && parseOrcaCommunicationContent(message.content ?? '')) return false;
  return true;
}

export function isShareableToolMedia(items: readonly { kind: string }[]): boolean {
  return items.some((item) => item.kind === 'image');
}

let activeSessionId: string | null = null;
const selected = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
    }
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export const shareSelectionStore = {
  subscribe,

  getActiveSessionId(): string | null {
    return activeSessionId;
  },

  isActive(sessionId: string | undefined): boolean {
    return Boolean(sessionId) && activeSessionId === sessionId;
  },

  isSelected(clientId: string | undefined): boolean {
    return clientId ? selected.has(clientId) : false;
  },

  count(): number {
    return selected.size;
  },

  getSelectedIds(): string[] {
    return Array.from(selected);
  },

  enter(sessionId: string, preselectClientId?: string): void {
    if (!sessionId) return;
    if (activeSessionId !== sessionId) selected.clear();
    activeSessionId = sessionId;
    if (preselectClientId) selected.add(preselectClientId);
    notify();
  },

  exit(): void {
    if (activeSessionId === null && selected.size === 0) return;
    activeSessionId = null;
    selected.clear();
    notify();
  },

  toggle(clientId: string): void {
    if (!clientId) return;
    if (selected.has(clientId)) selected.delete(clientId);
    else selected.add(clientId);
    notify();
  },

  setSelection(clientIds: readonly string[]): void {
    selected.clear();
    for (const id of clientIds) {
      if (id) selected.add(id);
    }
    notify();
  },

  clearSelection(): void {
    if (selected.size === 0) return;
    selected.clear();
    notify();
  },

  getSelectedIdsInOrder(orderedIds: readonly string[]): string[] {
    return orderedIds.filter((id) => selected.has(id));
  },

  exitIfNotSession(sessionId: string | undefined): void {
    if (activeSessionId === null) return;
    if (activeSessionId === sessionId) return;
    shareSelectionStore.exit();
  },

  reset(): void {
    activeSessionId = null;
    selected.clear();
    listeners.clear();
  },
};

export function useShareSelectionActive(sessionId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => shareSelectionStore.isActive(sessionId),
    () => false,
  );
}

export function useIsMessageSelected(clientId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => shareSelectionStore.isSelected(clientId),
    () => false,
  );
}

export function useShareSelectionCount(): number {
  return useSyncExternalStore(
    subscribe,
    () => shareSelectionStore.count(),
    () => 0,
  );
}
