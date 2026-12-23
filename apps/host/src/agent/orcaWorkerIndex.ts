import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createOrcaWorkerIndex } from '../../../desktop/src/main/localDb/orcaWorkerIndexCore.js';
import { listWorkersByLeads } from '../../../desktop/src/main/localDb/orcaTeamStore.js';

const indexes = new WeakMap<CurrentDbClientSnapshot, { generation: number; index: ReturnType<typeof createOrcaWorkerIndex> }>();
const source = Symbol('Orca member notification source');
type Stamp = ReturnType<typeof getActiveDataOwnerPushStamp>;
type Origin = { owner: Stamp; epoch: number };

export function workerIndexFor(db: CurrentDbClientSnapshot, generation: number) {
  const active = indexes.get(db);
  if (active?.generation === generation) return active.index;
  const index = createOrcaWorkerIndex(listWorkersByLeads);
  indexes.set(db, { generation, index });
  return index;
}

function matches(origin: Origin | undefined, owner: Stamp | null | undefined) {
  const db = getCurrentDbClientSnapshot();
  return !!origin && !!owner?.dataOwnerId && db?.userId === owner.dataOwnerId && db.clientEpoch === origin.epoch
    && origin.owner.dataOwnerId === owner.dataOwnerId && origin.owner.ownerGeneration === owner.ownerGeneration
    && !isAppSessionBoundaryPending();
}

export function createWorkerChangePublisher(current: () => boolean, publish: (event: Record<string, unknown>) => void) {
  const db = getCurrentDbClientSnapshot();
  const owner = getActiveDataOwnerPushStamp();
  const origin = db && { owner, epoch: db.clientEpoch };
  return (leadSessionId: string) => {
    if (!origin || !current() || !matches(origin, getActiveDataOwnerPushStamp())) return;
    workerIndexFor(db, owner.ownerGeneration).invalidateWorkersByLeadSingleFlight(leadSessionId);
    publish({ type: 'orca_worker_changed', sessionId: leadSessionId, leadSessionId, [source]: origin });
  };
}

export function workerChangeOwner(event: object, subscription: Stamp | undefined) {
  const origin = (event as { [source]?: Origin })[source];
  return matches(origin, subscription) && matches(origin, getActiveDataOwnerPushStamp()) ? origin?.owner : undefined;
}
