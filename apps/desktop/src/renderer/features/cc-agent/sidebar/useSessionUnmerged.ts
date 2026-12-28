import { useCallback, useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import {
  getSessionUnmergedMarker,
  refreshSessionUnmerged,
  subscribeSessionUnmerged,
  watchSessionUnmerged,
  type UnmergedMarker,
} from './sessionUnmergedStore';

export function canShowUnmerged(
  session: Pick<Session, 'worktreePath' | 'deviceLinkDeviceId' | 'remoteHostId'>,
  hasPrRef: boolean,
): boolean {
  return Boolean(session.worktreePath) && !session.deviceLinkDeviceId && !session.remoteHostId && !hasPrRef;
}

export function useSessionUnmerged(
  session: Pick<Session, 'id' | 'worktreePath' | 'deviceLinkDeviceId' | 'remoteHostId'>,
  rowRef: RefObject<HTMLElement | null>,
  { enabled: requested, hasPrRef, isRunning }: { enabled: boolean; hasPrRef: boolean; isRunning: boolean },
): UnmergedMarker | null {
  const enabled = requested && canShowUnmerged(session, hasPrRef) && !isRunning;
  const sessionId = session.id;
  const wasRunning = useRef(isRunning);
  const subscribe = useCallback(
    (listener: () => void) => enabled ? subscribeSessionUnmerged(sessionId, listener) : () => {},
    [enabled, sessionId],
  );
  const marker = useSyncExternalStore(subscribe, () => enabled ? getSessionUnmergedMarker(sessionId) : null);

  useEffect(() => {
    const finished = wasRunning.current && !isRunning;
    wasRunning.current = isRunning;
    if (finished && requested) refreshSessionUnmerged(sessionId);
  }, [isRunning, requested, sessionId]);

  useEffect(() => {
    const element = rowRef.current;
    if (!enabled || !element) return undefined;
    return watchSessionUnmerged(sessionId, element);
  }, [enabled, rowRef, sessionId]);

  return marker;
}
