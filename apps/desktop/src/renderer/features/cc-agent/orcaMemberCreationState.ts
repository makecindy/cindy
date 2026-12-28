import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getSessionFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';

import { refreshWorkerCreationState, revalidateWorkersProjection, type WorkerInfo } from './hooks/workerProjectionStore';

export type OrcaCreationRosterWorker = Pick<WorkerInfo, 'workerId' | 'sessionId' | 'label' | 'status'>;

export interface OrcaActiveTeamRoster<Worker extends OrcaCreationRosterWorker = OrcaCreationRosterWorker> {
  teamId: string | null;
  failedLocalTeam?: { id: string; createdAt: number; completedAt: number; workerCleanupConfirmed: boolean };
  workers: readonly Worker[];
}

type OrcaCreationStateWorker = OrcaCreationRosterWorker & Partial<Pick<WorkerInfo, 'role' | 'bot'>>;

export interface OrcaActiveTeamCreationState extends OrcaActiveTeamRoster<OrcaCreationStateWorker> {
  hardLimit: number;
}

function readRoute(leadSessionId: string, expectedDeviceId: string | null | undefined) {
  const owner = getDataOwnerGeneration();
  const deviceId = getStickySessionDeviceId(leadSessionId);
  if (expectedDeviceId !== undefined && (deviceId ?? null) !== expectedDeviceId) return null;
  return {
    deviceId,
    isCurrent: () => isDataOwnerGenerationCurrent(owner) && getStickySessionDeviceId(leadSessionId) === deviceId,
  };
}

export function rosterTeamId(leadSessionId: string, workers: readonly WorkerInfo[]): string | null {
  const teamId = workers[0]?.teamId;
  return teamId && workers.every(worker => worker.teamId === teamId && worker.leadSessionId === leadSessionId)
    ? teamId
    : null;
}

async function readEmptyRosterTeam(
  leadSessionId: string,
  { deviceId, isCurrent }: NonNullable<ReturnType<typeof readRoute>>,
): Promise<Omit<OrcaActiveTeamRoster, 'workers'> | null> {
  const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : window.electronAPI.localDb.orcaWorkflows;
  const team = await workflows.getByLeadSession(leadSessionId);
  if (!isCurrent() || (team && team.leadSessionId !== leadSessionId)) return null;
  if (team?.status === 'active') return team.id ? { teamId: team.id } : null;
  if (team) {
    const lead = await getSessionFor(leadSessionId);
    if (!isCurrent() || lead.id !== leadSessionId || lead.status !== 'active' || lead.orcaRole === 'lead') return null;
    if (!deviceId && !window.electronAPI.hostClientMode && lead.orcaRole == null
        && team.status === 'failed' && team.id && team.completedAt) {
      return {
        teamId: null,
        failedLocalTeam: {
          id: team.id, createdAt: Date.parse(team.createdAt), completedAt: Date.parse(team.completedAt),
          workerCleanupConfirmed: team.localWorkerCleanupConfirmed === true,
        },
      };
    }
  }
  return { teamId: null };
}

function isEndedTeamStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

export async function isOrcaCreationTeamEnded(
  leadSessionId: string,
  workerSessionId: string,
  teamId: string,
  expectedDeviceId: string | null,
): Promise<boolean> {
  const route = readRoute(leadSessionId, expectedDeviceId);
  if (!route) return false;
  try {
    const workflows = route.deviceId ? orcaWorkflowsForDevice(route.deviceId) : window.electronAPI.localDb.orcaWorkflows;
    const team = await workflows.getByWorkerSession(workerSessionId);
    return route.isCurrent() && team?.leadSessionId === leadSessionId && team.id === teamId
      && isEndedTeamStatus(team.status);
  } catch {
    return false;
  }
}

export async function isOrcaCreationTeamEndedByLead(
  leadSessionId: string,
  teamId: string,
  expectedDeviceId: string | null,
): Promise<boolean> {
  const route = readRoute(leadSessionId, expectedDeviceId);
  if (!route) return false;
  try {
    const workflows = route.deviceId ? orcaWorkflowsForDevice(route.deviceId) : window.electronAPI.localDb.orcaWorkflows;
    const team = await workflows.getByLeadSession(leadSessionId);
    return route.isCurrent() && team?.leadSessionId === leadSessionId && team.id === teamId
      && isEndedTeamStatus(team.status);
  } catch {
    return false;
  }
}

export async function readOrcaCreationRoster(
  leadSessionId: string,
  expectedDeviceId?: string | null,
  { confirmEmptyTeam = false }: { confirmEmptyTeam?: boolean } = {},
): Promise<OrcaActiveTeamRoster<WorkerInfo> | null> {
  const route = readRoute(leadSessionId, expectedDeviceId);
  if (!route) return null;
  try {
    const refresh = await revalidateWorkersProjection(leadSessionId);
    if (!route.isCurrent() || refresh.status !== 'applied') return null;
    const { workers } = refresh;
    if (workers.length === 0 && confirmEmptyTeam) {
      const team = await readEmptyRosterTeam(leadSessionId, route);
      return team && route.isCurrent() ? { ...team, workers } : null;
    }
    const teamId = rosterTeamId(leadSessionId, workers);
    if (workers.length > 0 && teamId === null) return null;
    return { teamId, workers };
  } catch {
    return null;
  }
}

export async function readOrcaActiveTeamCreationState(
  leadSessionId: string,
  expectedDeviceId?: string | null,
): Promise<OrcaActiveTeamCreationState | null> {
  const route = readRoute(leadSessionId, expectedDeviceId);
  if (!route) return null;
  try {
    const refresh = await refreshWorkerCreationState(leadSessionId);
    if (!route.isCurrent() || refresh.status !== 'applied' || refresh.hardLimit === null) return null;

    const { workers, hardLimit } = refresh;
    if (workers.length > 0) {
      const teamId = rosterTeamId(leadSessionId, workers);
      return teamId === null ? null : { teamId, hardLimit, workers };
    }

    const team = await readEmptyRosterTeam(leadSessionId, route);
    return team && route.isCurrent() ? { ...team, hardLimit, workers } : null;
  } catch {
    return null;
  }
}
