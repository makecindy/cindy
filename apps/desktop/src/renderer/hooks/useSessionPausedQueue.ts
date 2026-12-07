import { useCallback, useSyncExternalStore } from 'react';
import { makerChatStore } from '@/lib/makerChatStore';

export function useSessionPausedQueue(sessionId: string): boolean {
  const getSnapshot = useCallback(
    () => makerChatStore.hasPausedQueue(sessionId),
    [sessionId],
  );
  return useSyncExternalStore(makerChatStore.subscribeAll, getSnapshot);
}
