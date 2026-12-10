import { useCallback, useSyncExternalStore } from 'react';
import { makerChatStore } from '@/lib/makerChatStore';

export function useSessionQueuedInput(sessionId: string): boolean {
  const getSnapshot = useCallback(
    () => makerChatStore.hasQueuedInput(sessionId),
    [sessionId],
  );
  return useSyncExternalStore(makerChatStore.subscribeAll, getSnapshot);
}
