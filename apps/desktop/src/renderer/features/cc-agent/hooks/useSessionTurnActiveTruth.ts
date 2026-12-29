import { useEffect, useState } from 'react';
import { hasPendingSessionInterruption, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';

import { getSessionTurnActiveOn } from '@/lib/makerTransport';

export function useSessionTurnActiveTruth({
  session,
  deviceId,
  online,
}: {
  session: (SessionInterruptionState & { id: string }) | null;
  deviceId: string | null;
  online: boolean;
}): boolean | null {
  const sessionId = session?.id;
  const activeTurnStartedAt = deviceId && !hasPendingSessionInterruption(session ?? undefined)
    ? null
    : session?.activeTurnStartedAt ?? null;
  const [truth, setTruth] = useState<{
    sessionId: string;
    deviceId: string | null;
    activeTurnStartedAt: number;
    inTurn: boolean;
  } | null>(null);
  useEffect(() => {
    if (!sessionId || activeTurnStartedAt == null || !online) {
      setTruth(null);
      return;
    }
    let cancelled = false;
    setTruth(null);
    getSessionTurnActiveOn(sessionId, deviceId)
      .then((inTurn) => {
        if (!cancelled) setTruth({ sessionId, deviceId, activeTurnStartedAt, inTurn });
      })
      .catch(() => {
        if (!cancelled) setTruth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, activeTurnStartedAt, deviceId, online]);
  return online && truth && truth.sessionId === sessionId && truth.deviceId === deviceId
    && truth.activeTurnStartedAt === activeTurnStartedAt ? truth.inTurn : null;
}
