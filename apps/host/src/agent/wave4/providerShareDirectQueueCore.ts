import type {
  ProviderShareDirectReceiptRoute as Route, ProviderShareDirectTaskIdentity as Task,
} from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';

export type DirectPair = Pick<Route,
  'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId' | 'guestDeviceId' | 'executorDeviceId'>;

export const directTaskKey = (t: Task) => JSON.stringify([
  t.ownerScope, t.ownerDeviceId, t.shareId, t.memberId, t.guestDeviceId, t.sessionId,
]);

export const directPairKey = (p: DirectPair) => JSON.stringify([
  p.ownerScope, p.ownerDeviceId, p.shareId, p.memberId, p.guestDeviceId, p.executorDeviceId,
]);

function serial() {
  const pending = new Map<string, Promise<void>>();
  return async <T>(key: string, work: () => Promise<T>) => {
    const result = (pending.get(key) ?? Promise.resolve()).then(work);
    const settled = result.then(() => {}, () => {});
    pending.set(key, settled);
    try {
      return await result;
    } finally {
      if (pending.get(key) === settled) pending.delete(key);
    }
  };
}

export function createShareDirectQueue() {
  const task = serial();
  const pair = serial();
  return {
    task: <T>(identity: Task, work: () => Promise<T>) => task(directTaskKey(identity), work),
    pair: <T>(identity: DirectPair, work: () => Promise<T>) => pair(directPairKey(identity), work),
  };
}
