import { useEffect, useState } from 'react';

import { getSessionTurnActiveOn } from '@/lib/makerTransport';

export function useSessionTurnActiveTruth({
  sessionId,
  activeTurnStartedAt,
  deviceId,
  online,
}: {
  sessionId: string | undefined;
  activeTurnStartedAt: number | null;
  deviceId: string | null;
  online: boolean;
}): boolean | null {
  const [truth, setTruth] = useState<{ sessionId: string; inTurn: boolean } | null>(null);
  useEffect(() => {
    if (!sessionId || activeTurnStartedAt == null || !online) {
      setTruth(null);
      return;
    }
    let cancelled = false;
    setTruth(null);
    getSessionTurnActiveOn(sessionId, deviceId)
      .then((inTurn) => {
        if (!cancelled) setTruth({ sessionId, inTurn });
      })
      .catch(() => {
        if (!cancelled) setTruth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, activeTurnStartedAt, deviceId, online]);
  return truth && truth.sessionId === sessionId ? truth.inTurn : null;
}
