import { useEffect, useState, useSyncExternalStore } from 'react';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { goalApiFor, subscribeGoalStatusChanged } from '@/lib/makerTransport';

export function useGoalStatus(sessionId: string | null | undefined): GoalStatusPayload | null {
  const [goal, setGoal] = useState<GoalStatusPayload | null>(null);
  const [trackedSessionId, setTrackedSessionId] = useState(sessionId);
  if (sessionId !== trackedSessionId) {
    setTrackedSessionId(sessionId);
    setGoal(null);
  }

  const originDeviceId = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => getStickySessionDeviceId(sessionId),
  );

  useEffect(() => {
    if (!sessionId) {
      setGoal(null);
      return;
    }
    let active = true;
    void goalApiFor(sessionId)
      .getGoalStatus(sessionId)
      .then((g) => {
        if (active) setGoal(g);
      })
      .catch(() => {
        if (active) setGoal(null);
      });
    const unsub = subscribeGoalStatusChanged(sessionId, (payload) => {
      setGoal(payload.goal);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [sessionId, originDeviceId]);

  return goal;
}
