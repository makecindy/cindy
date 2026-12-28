import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __getWorkerAttentionSnapshotForTest,
  __resetWorkerAttentionStoreForTest,
  clearWorkerAttention,
  clearWorkerAttentionMany,
  hasWorkerAttention,
  markWorkerAttention,
  subscribe,
  reconcileWorkerResults, directResultFor, viewWorker,
} from '@/features/cc-agent/lib/workerAttentionStore';

const WORKER_ID = 'worker-1';
const OTHER_WORKER_ID = 'worker-2';

afterEach(() => {
  __resetWorkerAttentionStoreForTest();
});

describe('workerAttentionStore', () => {
  it('reconciles restored results by owner and does not revive read or removed rows', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key), setItem: (key: string, value: string) => data.set(key, value) });
    const row = { workerId: 'a', sessionId: 's', status: 'done' };
    const done = { ...row, directCompletedAt: Date.now() };
    try {
      setDataOwnerGeneration('one');
      reconcileWorkerResults('lead', [done]);
      expect(directResultFor('a')).toBeDefined();
      setDataOwnerGeneration('two');
      reconcileWorkerResults('lead', [row]);
      expect(directResultFor('a')).toBeUndefined();
      setDataOwnerGeneration('one');
      expect(directResultFor('a')).toBeUndefined();
      reconcileWorkerResults('lead', [row]);
      expect(directResultFor('a')).toBeDefined();
      for (const status of ['running', 'idle', 'error', 'removed']) {
        reconcileWorkerResults('lead', [done]);
        reconcileWorkerResults('lead', status === 'removed' ? [] : [{ ...row, status }]);
        setDataOwnerGeneration('one');
        reconcileWorkerResults('lead', [row]);
        expect(directResultFor('a')).toBeUndefined();
      }
      const close = viewWorker('a');
      reconcileWorkerResults('lead', [done]);
      close();
      reconcileWorkerResults('lead', [done]);
      expect(directResultFor('a')).toBeUndefined();
    } finally {
      setDataOwnerGeneration(null);
      vi.unstubAllGlobals();
    }
  });

  it('marks and clears worker attention', () => {
    markWorkerAttention(WORKER_ID);

    expect(hasWorkerAttention(WORKER_ID)).toBe(true);
    expect(__getWorkerAttentionSnapshotForTest().has(WORKER_ID)).toBe(true);

    expect(clearWorkerAttention(WORKER_ID)).toBe(true);
    expect(hasWorkerAttention(WORKER_ID)).toBe(false);
  });

  it('clears many worker attention ids', () => {
    markWorkerAttention(WORKER_ID);
    markWorkerAttention(OTHER_WORKER_ID);

    expect(clearWorkerAttentionMany([WORKER_ID, 'missing'])).toBe(1);

    const snapshot = __getWorkerAttentionSnapshotForTest();
    expect(snapshot.has(WORKER_ID)).toBe(false);
    expect(snapshot.has(OTHER_WORKER_ID)).toBe(true);
  });

  it('notifies subscribers when the snapshot changes', () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);

    markWorkerAttention(WORKER_ID);
    clearWorkerAttention(WORKER_ID);
    unsubscribe();
    markWorkerAttention(WORKER_ID);

    expect(listener).toHaveBeenCalledTimes(2);
  });
});
