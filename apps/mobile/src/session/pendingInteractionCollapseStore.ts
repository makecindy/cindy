import { useSyncExternalStore } from 'react';
import type { PendingInteractionLike } from '@cindy/maker-shared/interaction';
import {
  prunePendingInteractionCollapsed,
  togglePendingInteractionCollapsed,
} from '@/session/interactionModel';

const collapsedBySession = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();

const EMPTY: readonly string[] = [];

const MAX_TRACKED_SESSIONS = 32;

export function getCollapsedPendingRequestIds(sessionId: string): readonly string[] {
  if (!sessionId) return EMPTY;
  return collapsedBySession.get(sessionId) ?? EMPTY;
}

export function subscribeCollapsedPendingRequestIds(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCollapsedPendingRequestIds(sessionId: string): readonly string[] {
  return useSyncExternalStore(
    subscribeCollapsedPendingRequestIds,
    () => getCollapsedPendingRequestIds(sessionId),
  );
}

export function togglePendingInteractionCollapse(sessionId: string, requestId: string): void {
  if (!sessionId || !requestId) return;
  write(sessionId, togglePendingInteractionCollapsed(getCollapsedPendingRequestIds(sessionId), requestId));
}

export function setPendingInteractionCollapsed(
  sessionId: string,
  requestId: string,
  collapsed: boolean,
): void {
  if (!sessionId || !requestId) return;
  setPendingInteractionsCollapsed(sessionId, [requestId], collapsed);
}

export function setPendingInteractionsCollapsed(
  sessionId: string,
  requestIds: readonly string[],
  collapsed: boolean,
): void {
  if (!sessionId || requestIds.length === 0) return;
  let next = getCollapsedPendingRequestIds(sessionId);
  for (const requestId of requestIds) {
    if (!requestId) continue;
    const alreadyCollapsed = next.includes(requestId);
    if (alreadyCollapsed !== collapsed) {
      next = togglePendingInteractionCollapsed(next, requestId);
    }
  }
  write(sessionId, next);
}

export function prunePendingInteractionCollapse<T extends PendingInteractionLike>(
  sessionId: string,
  pending: readonly T[],
  options: { authoritative: boolean },
): void {
  if (!sessionId) return;
  const current = getCollapsedPendingRequestIds(sessionId);
  if (current.length === 0) return;
  write(sessionId, prunePendingInteractionCollapsed(current, pending, options));
}

export function clearAllPendingInteractionCollapse(): void {
  if (collapsedBySession.size === 0) return;
  collapsedBySession.clear();
  emit();
}

function write(sessionId: string, next: readonly string[]): void {
  const current = collapsedBySession.get(sessionId) ?? EMPTY;
  if (current === next) return;
  if (next.length === 0) {
    if (!collapsedBySession.delete(sessionId)) return;
    emit();
    return;
  }
  collapsedBySession.set(sessionId, next);
  while (collapsedBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = collapsedBySession.keys().next();
    if (oldest.done) break;
    collapsedBySession.delete(oldest.value);
  }
  emit();
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}
