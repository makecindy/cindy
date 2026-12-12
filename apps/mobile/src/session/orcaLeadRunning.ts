import {
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  type OrcaBoundSessionRef,
} from '@cindy/maker-shared/orca-team';
import type { RemoteSession } from './types';

export function collectOrcaLeadsWithRunningWorkers(
  sessions: readonly RemoteSession[],
  isWorkerRunning: (worker: OrcaBoundSessionRef) => boolean,
): Set<string> {
  const leadIds = new Set<string>();
  let workerIndex: ReturnType<typeof indexActiveOrcaWorkersByLead> | null = null;
  for (const session of sessions) {
    if (session.status !== 'active' || session.orcaRole !== 'lead') continue;
    workerIndex ??= indexActiveOrcaWorkersByLead(sessions);
    if (getActiveOrcaWorkersForLead(workerIndex, session).some(isWorkerRunning)) leadIds.add(session.id);
  }
  return leadIds;
}

export interface OrcaWorkerRunStateReader {
  hasOrcaWorkerActivity(deviceId: string | null | undefined): boolean;
  isSessionRunning(sessionId: string, deviceId?: string): boolean;
  getSessionLiveActivity(sessionId: string, deviceId?: string): { phase: string } | null;
}

export function createOrcaWorkerRunningReader(
  store: OrcaWorkerRunStateReader,
  isScheduleRunning: (sessionId: string) => boolean,
): (worker: OrcaBoundSessionRef) => boolean {
  return ({ sessionId, deviceId }) => {
    if (!store.hasOrcaWorkerActivity(deviceId)) return false;
    const device = deviceId ?? undefined;
    return store.isSessionRunning(sessionId, device)
      || store.getSessionLiveActivity(sessionId, device)?.phase === 'running'
      || isScheduleRunning(sessionId);
  };
}
