import { useEffect, useRef } from 'react';
import type { MessageHistoryRead } from './sessionEmptyState';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';

export function sessionActivitySignature(activity: RemoteSessionLiveActivity | undefined | null): string {
  if (!activity) return 'none';
  return activity.attention === true
    ? `${activity.phase}|1|${activity.compactDetail}`
    : `${activity.phase}|0`;
}

export function useSessionActivityInvalidation({
  liveActivitySig,
  liveAttention,
  sessionSubscriptionIdentity,
  readAckGateGenRef,
  setReadAckSyncedKey,
  setSessionMetadataSyncedKey,
  setMessageHistoryRead,
  noteRemoteHistoryChange,
  load,
}: {
  liveActivitySig: string;
  liveAttention: boolean;
  sessionSubscriptionIdentity: string;
  readAckGateGenRef: { current: number };
  setReadAckSyncedKey: (key: string | null) => void;
  setSessionMetadataSyncedKey: (key: string | null) => void;
  setMessageHistoryRead: (read: MessageHistoryRead | null) => void;
  noteRemoteHistoryChange: () => void;
  load: () => Promise<void>;
}) {
  const prevLiveActivitySigRef = useRef<string | null>(null);
  useEffect(() => {
    const prevSig = prevLiveActivitySigRef.current ?? liveActivitySig;
    if (liveAttention && liveActivitySig !== prevSig) {
      setReadAckSyncedKey(null);
      setSessionMetadataSyncedKey(null);
      setMessageHistoryRead({ key: sessionSubscriptionIdentity, synced: false });
      readAckGateGenRef.current += 1;
      noteRemoteHistoryChange();
      void load();
    }
    prevLiveActivitySigRef.current = liveActivitySig;
  }, [liveActivitySig, liveAttention, sessionSubscriptionIdentity, readAckGateGenRef,
    setReadAckSyncedKey, setSessionMetadataSyncedKey, setMessageHistoryRead, noteRemoteHistoryChange, load]);
}
