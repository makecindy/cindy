import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getSessionFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';

import { refreshWorkerCreationState, type WorkerInfo } from './hooks/workerProjectionStore';

export type OrcaCreationRosterWorker = Pick<WorkerInfo, 'workerId' | 'sessionId' | 'label' | 'status'>;

export interface OrcaActiveTeamCreationState {
  teamId: string | null;
  hardLimit: number;
  workers: readonly OrcaCreationRosterWorker[];
}

export async function readOrcaActiveTeamCreationState(
  leadSessionId: string,
  expectedDeviceId?: string | null,
): Promise<OrcaActiveTeamCreationState | null> {
  const owner = getDataOwnerGeneration();
  const deviceId = getStickySessionDeviceId(leadSessionId);
  if (expectedDeviceId !== undefined && (deviceId ?? null) !== expectedDeviceId) return null;
  const isCurrent = () => isDataOwnerGenerationCurrent(owner) && getStickySessionDeviceId(leadSessionId) === deviceId;
  try {
    const refresh = await refreshWorkerCreationState(leadSessionId);
    if (!isCurrent() || refresh.status !== 'applied' || refresh.hardLimit === null) return null;

    const { workers, hardLimit } = refresh;
    const first = workers[0];
    const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : window.electronAPI.localDb.orcaWorkflows;
    const team = first
      ? await workflows.getByWorkerSession(first.sessionId)
      : await workflows.getByLeadSession(leadSessionId);
    if (!isCurrent() || (team && team.leadSessionId !== leadSessionId)) return null;

    if (team?.status === 'active') {
      if (!team.id || workers.some(worker => worker.teamId !== team.id)) return null;
      return { teamId: team.id, hardLimit, workers };
    }
    if (first) return null;
    if (team) {
      const lead = await getSessionFor(leadSessionId);
      if (!isCurrent() || lead.id !== leadSessionId || lead.status !== 'active' || lead.orcaRole === 'lead') return null;
    }
    return { teamId: null, hardLimit, workers };
  } catch {
    return null;
  }
}
