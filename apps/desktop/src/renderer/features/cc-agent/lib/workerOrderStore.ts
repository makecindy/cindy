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

export function writeWorkerOrder(key: string, ids: readonly string[]): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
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

export function getWorkerDisplayOrder<T extends OrcaWorkerOrderMember>(
  roster: readonly T[],
  savedIds: readonly string[],
): T[] {
  if (!savedIds.length) return [...roster];
  const remaining = new Map(roster.map((worker) => [worker.workerId, worker]));
  const saved = savedIds.flatMap((id) => {
    const worker = remaining.get(id);
    if (!worker) return [];
    remaining.delete(id);
    return [worker];
  });
  return [...Array.from(remaining.values()).sort(compareUnsavedWorkers), ...saved];
}

export function prependOrcaWorkerOrder(
  scope: OrcaWorkerOrderScope,
  batchIds: readonly string[],
  roster: readonly OrcaWorkerOrderMember[],
): boolean {
  if (!batchIds.length) return true;
  const key = workerOrderKey(scope);
  const batch = new Set(batchIds);
  const displayed = getWorkerDisplayOrder(roster, parseWorkerOrder(readWorkerOrderSnapshot(key)));
  return writeWorkerOrder(key, [...batch, ...displayed.map((worker) => worker.workerId).filter((id) => !batch.has(id))]);
}
