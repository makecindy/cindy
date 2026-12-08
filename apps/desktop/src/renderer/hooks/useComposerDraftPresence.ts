import { useCallback, useSyncExternalStore } from 'react';
import {
  getDraftPresence,
  subscribeDraftPresence,
} from '@/lib/composerDraftStore';

export function useComposerDraftPresence(sessionId: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => subscribeDraftPresence(sessionId, cb),
    [sessionId],
  );
  const getSnapshot = useCallback(() => getDraftPresence(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
