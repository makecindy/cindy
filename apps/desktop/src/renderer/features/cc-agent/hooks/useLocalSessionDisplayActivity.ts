import { useMemo, useSyncExternalStore } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useSessionDisplayRunningState } from './useSessionDisplayRunningState';

/** Cache-only display projection for settings surfaces, including activity restored after reload. */
export function useLocalSessionDisplayActivity(sessions: readonly Session[]) {
  const running = useSyncExternalStore(makerChatStore.subscribeAll, makerChatStore.getRunningSnapshot, makerChatStore.getRunningSnapshot);
  const localActivities = useAgentIslandActivityMap();
  const runningIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, value] of running) if (value.isRunning) ids.add(id);
    for (const [id, activity] of localActivities) {
      if (activity.phase === 'running' || activity.currentTurnActive === true) ids.add(id);
    }
    return ids;
  }, [running, localActivities]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(sessions, runningIds);
  return { displayRunningSessionIds, localActivities };
}
