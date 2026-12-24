import { useMemo, useRef } from 'react';
import { useStableValue } from '@/utils/useStableValue';
import { mapContentEqual } from '@/utils/valueEquality';
import { projectOrcaQuestionRows } from './orcaQuestionRows';
import { remoteSessionStore, useRemoteDeviceDirectory } from './remoteSessionStore';
import type { RemoteSession } from './types';

export function useOrcaQuestionRows(
  sessions: readonly RemoteSession[],
  homeStatusVersion: number,
  isLeadVisible: (session: RemoteSession) => boolean,
  sessionFilter?: (session: RemoteSession) => boolean,
) {
  const devices = useRemoteDeviceDirectory();
  const rows = useMemo(() => {
    const offline = new Set(devices?.devices.filter(device => device.online === false).map(device => device.deviceId));
    return projectOrcaQuestionRows(sessions, remoteSessionStore, undefined, true, row =>
      isLeadVisible(row) && sessionFilter?.(row) !== false
      && !offline.has(row.deviceLinkDeviceId ?? '') && !offline.has(row.canonicalDeviceId ?? ''));
  }, [sessions, homeStatusVersion, devices, isLeadVisible, sessionFilter]);
  const pendingInteractionIndex = useStableValue(rows.pendingCounts, mapContentEqual);
  const visibleWorkerIds = useStableValue(rows.visibleWorkers, (a, b) => a.size === b.size && [...a].every(id => b.has(id)));
  const workerTargets = useRef(rows.workerTargets);
  workerTargets.current = rows.workerTargets;
  return { pendingInteractionIndex, visibleWorkerIds, workerTargets };
}
