import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { WorkerInfo } from '../hooks/useWorkers';
import {
  getWorkerDisplayOrder,
  parseWorkerOrder,
  readWorkerOrderSnapshot,
  reorderVisibleWorkers,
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
  const [localOrder, setLocalOrder] = useState<{ scope: string | null; snapshot: string | null; ids: string[] } | null>(null);
  const subscribe = useCallback((notify: () => void) => subscribeWorkerOrder(scope, () => {
    setLocalOrder((current) => current?.scope === scope ? null : current);
    notify();
  }), [scope]);
  const read = useCallback(() => readWorkerOrderSnapshot(scope), [scope]);
  const snapshot = useSyncExternalStore(subscribe, read, () => null);
  const stored = useMemo(() => parseWorkerOrder(snapshot), [snapshot]);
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
    const ids = reorderVisibleWorkers(next, savedIds);
    setLocalOrder(scope && writeWorkerOrder(scope, ids, currentIds) ? null : { scope, snapshot, ids });
  };
  return { workers: ordered, reorder, scope };
}
