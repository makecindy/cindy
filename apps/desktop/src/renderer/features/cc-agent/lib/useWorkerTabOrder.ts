import { useMemo, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { WorkerInfo } from '../hooks/useWorkers';

function compareUnorderedWorkers(left: WorkerInfo, right: WorkerInfo) {
  const leftDate = left.createdAt;
  const rightDate = right.createdAt;
  if (leftDate && rightDate) {
    return leftDate.localeCompare(rightDate) || left.workerId.localeCompare(right.workerId);
  }
  if (leftDate || rightDate) return leftDate ? -1 : 1;
  return left.workerId.localeCompare(right.workerId);
}

export function useWorkerTabOrder(workers: WorkerInfo[], leadSessionId?: string) {
  const owner = getDataOwnerGeneration();
  const hostId = getStickySessionDeviceId(leadSessionId) ?? 'local';
  const scope = leadSessionId
    ? `orca-worker-tab-order-v1:${JSON.stringify([owner.dataOwnerId, hostId, leadSessionId])}`
    : null;
  const stored = useMemo((): string[] => {
    if (!scope) return [];
    try {
      const value: unknown = JSON.parse(localStorage.getItem(scope) ?? 'null');
      return Array.isArray(value) && value.every((id) => typeof id === 'string')
        ? [...new Set(value)]
        : [];
    } catch {
      return [];
    }
  }, [scope]);
  const [order, setOrder] = useState<{ scope: string | null; ids: string[] } | null>(null);
  const savedIds = order?.scope === scope ? order.ids : stored;
  let ordered = workers;
  if (savedIds.length) {
    const byId = new Map(workers.map((worker) => [worker.workerId, worker]));
    const prefix = savedIds.flatMap((id) => {
      const worker = byId.get(id);
      if (!worker) return [];
      byId.delete(id);
      return [worker];
    });
    ordered = [...prefix, ...Array.from(byId.values()).sort(compareUnorderedWorkers)];
  }

  const reorder = (nextIds: string[]) => {
    if (!isDataOwnerIdCurrent(owner)) return;
    const currentIds = new Set(workers.map((worker) => worker.workerId));
    const next = [...new Set(nextIds)].filter((id) => currentIds.has(id));
    const retained = new Set(next);
    next.push(...ordered.filter((worker) => !retained.has(worker.workerId)).map((worker) => worker.workerId));
    if (next.every((id, index) => id === ordered[index]?.workerId)) return;
    setOrder({ scope, ids: next });
    if (!scope) return;
    try {
      localStorage.setItem(scope, JSON.stringify(next));
    } catch {
      return;
    }
  };
  return { workers: ordered, reorder, scope };
}
