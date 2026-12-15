import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { WorkerInfo } from '../hooks/useWorkers';
import {
  getWorkerDisplayOrder,
  parseWorkerOrder,
  readWorkerOrderSnapshot,
  subscribeWorkerOrder,
  workerOrderKey,
  writeWorkerOrder,
} from './workerOrderStore';

export function useWorkerTabOrder(workers: WorkerInfo[], leadSessionId?: string) {
  const owner = getDataOwnerGeneration();
  const scope = leadSessionId ? workerOrderKey({
    dataOwnerId: owner.dataOwnerId,
    leadDeviceId: getStickySessionDeviceId(leadSessionId),
    leadSessionId,
  }) : null;
  const subscribe = useCallback((notify: () => void) => subscribeWorkerOrder(scope, notify), [scope]);
  const read = useCallback(() => readWorkerOrderSnapshot(scope), [scope]);
  const snapshot = useSyncExternalStore(subscribe, read, () => null);
  const stored = useMemo(() => parseWorkerOrder(snapshot), [snapshot]);
  const [localOrder, setLocalOrder] = useState<{ scope: string | null; snapshot: string | null; ids: string[] } | null>(null);
  const savedIds = localOrder?.scope === scope && localOrder.snapshot === snapshot ? localOrder.ids : stored;
  const ordered = useMemo(
    () => savedIds.length ? getWorkerDisplayOrder(workers, savedIds) : workers,
    [workers, savedIds],
  );

  const reorder = (nextIds: string[]) => {
    if (!isDataOwnerIdCurrent(owner)) return;
    const currentIds = new Set(workers.map((worker) => worker.workerId));
    const next = [...new Set(nextIds)].filter((id) => currentIds.has(id));
    const retained = new Set(next);
    next.push(...ordered.filter((worker) => !retained.has(worker.workerId)).map((worker) => worker.workerId));
    if (next.every((id, index) => id === ordered[index]?.workerId)) return;
    setLocalOrder(scope && writeWorkerOrder(scope, next) ? null : { scope, snapshot, ids: next });
  };
  return { workers: ordered, reorder, scope };
}
