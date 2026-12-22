import { useCallback, useLayoutEffect, useRef } from 'react';

import { restoreSessionAutomaticHistoryLoadAttempts } from '@/lib/sessionScrollStore';

export function useAutomaticHistoryLoadBudget(
  sessionId: string | undefined,
  viewportMaxAttempts: number,
  navRailMaxRounds: number,
  windowSnapshot: {
    historyLoaded: boolean;
    messageCount: number;
    firstMessageClientId: string | null;
  },
) {
  const viewportAttemptsRef = useRef(
    restoreSessionAutomaticHistoryLoadAttempts(sessionId, viewportMaxAttempts),
  );
  const navRailRoundsRef = useRef(
    restoreSessionAutomaticHistoryLoadAttempts(sessionId, navRailMaxRounds),
  );
  const completionSeenRef = useRef(restoreSessionAutomaticHistoryLoadAttempts(sessionId, 1) > 0);
  const previousWindowSnapshotRef = useRef(windowSnapshot);
  const automaticLoadInFlightCountRef = useRef(0);
  const windowInvalidatedDuringAutomaticLoadRef = useRef(false);

  const resetMountedBudgets = useCallback(() => {
    viewportAttemptsRef.current = 0;
    navRailRoundsRef.current = 0;
  }, []);

  useLayoutEffect(() => {
    const completedNow = restoreSessionAutomaticHistoryLoadAttempts(sessionId, 1) > 0;
    const previous = previousWindowSnapshotRef.current;
    const reloadStarted = previous.historyLoaded && !windowSnapshot.historyLoaded;
    const visibleWindowWasTruncated = windowSnapshot.messageCount < previous.messageCount;
    const windowHeadChanged =
      previous.firstMessageClientId !== null &&
      windowSnapshot.firstMessageClientId !== previous.firstMessageClientId;
    const invalidatedWindowShape =
      !completedNow && (visibleWindowWasTruncated || windowHeadChanged);

    if ((completionSeenRef.current && !completedNow) || reloadStarted) {
      resetMountedBudgets();
    } else if (invalidatedWindowShape) {
      if (visibleWindowWasTruncated || automaticLoadInFlightCountRef.current === 0) {
        resetMountedBudgets();
      } else {
        windowInvalidatedDuringAutomaticLoadRef.current = true;
      }
    }
    completionSeenRef.current = completedNow;
    previousWindowSnapshotRef.current = windowSnapshot;
  });

  const runAutomaticLoad = useCallback(
    async (loadMore: (automatic?: boolean) => Promise<boolean>): Promise<boolean> => {
      automaticLoadInFlightCountRef.current += 1;
      try {
        const advanced = await loadMore(true).catch(() => false);
        if (advanced) {
          completionSeenRef.current = true;
          windowInvalidatedDuringAutomaticLoadRef.current = false;
        }
        return advanced;
      } finally {
        automaticLoadInFlightCountRef.current -= 1;
        if (
          automaticLoadInFlightCountRef.current === 0 &&
          windowInvalidatedDuringAutomaticLoadRef.current
        ) {
          windowInvalidatedDuringAutomaticLoadRef.current = false;
          resetMountedBudgets();
        }
      }
    },
    [resetMountedBudgets],
  );

  return { viewportAttemptsRef, navRailRoundsRef, runAutomaticLoad };
}
