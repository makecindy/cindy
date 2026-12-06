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
