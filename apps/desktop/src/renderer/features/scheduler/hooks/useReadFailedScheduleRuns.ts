import { useEffect } from 'react';
import { isWindowVisiblyFocused, useWindowVisible } from '@/hooks/useWindowVisible';
import { createLogger } from '@/lib/logger';
import { markScheduleRunsReadAndSync } from '../lib/scheduleRunReadSync';

const log = createLogger('ReadFailedScheduleRuns');

export function useReadFailedScheduleRuns(runIds: readonly string[], viewVisible: boolean, deviceId?: string) {
  const windowVisible = useWindowVisible(viewVisible);
  const runIdsKey = JSON.stringify([...runIds].sort());

  useEffect(() => {
    if (!viewVisible || !windowVisible || !isWindowVisiblyFocused() || runIdsKey === '[]') return;
    const seenRunIds: string[] = JSON.parse(runIdsKey);
    void markScheduleRunsReadAndSync(seenRunIds, deviceId)
      .then(({ failed }) => {
        if (failed.length > 0) log.warn('Could not mark seen runs read', { count: failed.length });
      })
      .catch(() => log.warn('Could not sync seen runs'));
  }, [runIdsKey, viewVisible, windowVisible, deviceId]);
}
