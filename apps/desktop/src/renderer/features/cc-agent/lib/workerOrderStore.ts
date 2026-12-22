export interface OrcaWorkerOrderScope {
  dataOwnerId: string | null;
  leadDeviceId?: string | null;
  leadSessionId: string;
}

export interface OrcaWorkerOrderMember {
  workerId: string;
  createdAt?: string;
}

export function workerOrderKey({ dataOwnerId, leadDeviceId, leadSessionId }: OrcaWorkerOrderScope): string {
  return `orca-worker-tab-order-v1:${JSON.stringify([dataOwnerId, leadDeviceId ?? 'local', leadSessionId])}`;
}

export function readWorkerOrderSnapshot(key: string | null): string | null {
  if (!key) return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function parseWorkerOrder(snapshot: string | null): string[] {
  try {
    const value: unknown = JSON.parse(snapshot ?? 'null');
    return Array.isArray(value) && value.every((id) => typeof id === 'string') ? [...new Set(value)] : [];
  } catch {
    return [];
  }
}

export function subscribeWorkerOrder(key: string | null, notify: () => void): () => void {
  if (!key) return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener(key, notify);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(key, notify);
    window.removeEventListener('storage', onStorage);
  };
}

const maxSavedWorkerOrder = 500;

export function writeWorkerOrder(key: string, ids: readonly string[], rosterIds: ReadonlySet<string>): boolean {
  let absentSlots = Math.max(0, maxSavedWorkerOrder - rosterIds.size);
  const bounded = ids.filter((id) => rosterIds.has(id) || absentSlots-- > 0);
  try {
    localStorage.setItem(key, JSON.stringify(bounded));
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(key));
  return true;
}

function compareUnsavedWorkers(left: OrcaWorkerOrderMember, right: OrcaWorkerOrderMember) {
  if (left.createdAt && right.createdAt) {
    return right.createdAt.localeCompare(left.createdAt) || left.workerId.localeCompare(right.workerId);
  }
  if (left.createdAt || right.createdAt) return left.createdAt ? -1 : 1;
  return left.workerId.localeCompare(right.workerId);
}

function getWorkerOrderWithAbsent(roster: readonly OrcaWorkerOrderMember[], savedIds: readonly string[]): string[] {
  if (!savedIds.length) return roster.map((worker) => worker.workerId);
  const saved = new Set(savedIds);
  const unsaved = roster.filter((worker) => !saved.has(worker.workerId)).sort(compareUnsavedWorkers);
  return [...unsaved.map((worker) => worker.workerId), ...savedIds];
}

export function getWorkerDisplayOrder<T extends OrcaWorkerOrderMember>(
  roster: readonly T[],
  savedIds: readonly string[],
): T[] {
  const byId = new Map(roster.map((worker) => [worker.workerId, worker]));
  return getWorkerOrderWithAbsent(roster, savedIds).flatMap((id) => {
    const worker = byId.get(id);
    return worker ? [worker] : [];
  });
}

export function reorderVisibleWorkers(visibleIds: readonly string[], savedIds: readonly string[]): string[] {
  const visible = new Set(visibleIds);
  const previouslySaved = new Set(savedIds);
  const unsaved = visibleIds.filter((id) => !previouslySaved.has(id));
  let next = 0;
  return [...unsaved, ...savedIds].map((id) => visible.has(id) ? visibleIds[next++] : id);
}

export function prependOrcaWorkerOrder(
  scope: OrcaWorkerOrderScope,
  batchIds: readonly string[],
  roster: readonly OrcaWorkerOrderMember[],
): boolean {
  if (!batchIds.length) return true;
  const key = workerOrderKey(scope);
  const batch = new Set(batchIds);
  const previous = getWorkerOrderWithAbsent(roster, parseWorkerOrder(readWorkerOrderSnapshot(key)));
  return writeWorkerOrder(key, [...batch, ...previous.filter((id) => !batch.has(id))],
    new Set(roster.map((worker) => worker.workerId)));
}
