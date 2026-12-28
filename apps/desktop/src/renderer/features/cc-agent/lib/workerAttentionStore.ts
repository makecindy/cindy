import { useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

interface DirectResult {
  workerId: string;
  leadSessionId: string;
  sessionId: string;
  completedAt: number;
  read?: boolean;
}

const direct = new Map<string, DirectResult>();
const visibleWorkers = new Map<string, number>();
const confirmed = new Set<string>();
let storageKey = '';

function persist(): void {
  if (!storageKey) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify([...direct.values()].slice(-2048)));
  } catch {
    console.warn('Worker attention storage unavailable');
  }
}

function restore(): void {
  attentionWorkerIds.clear();
  direct.clear();
  confirmed.clear();
  visibleWorkers.clear();
  const { dataOwnerId } = getDataOwnerGeneration();
  storageKey = dataOwnerId ? `cindy.worker-results.v1:${dataOwnerId}` : '';
  if (storageKey) {
    try {
      const rows: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      if (Array.isArray(rows)) for (const row of rows.slice(-2048)) {
        if (row && typeof row.workerId === 'string' && typeof row.sessionId === 'string' &&
          typeof row.leadSessionId === 'string' && Number.isFinite(row.completedAt) &&
          row.completedAt > Date.now() - 90 * 86400000) direct.set(row.workerId, row);
      }
    } catch {
      console.warn('Worker attention restore failed');
    }
  }
  emit();
}

export function viewWorker(workerId: string): () => void {
  visibleWorkers.set(workerId, (visibleWorkers.get(workerId) ?? 0) + 1);
  clearWorkerAttention(workerId);
  return () => {
    const count = visibleWorkers.get(workerId) ?? 0;
    if (count > 1) visibleWorkers.set(workerId, count - 1);
    else visibleWorkers.delete(workerId);
  };
}

export function isWorkerViewed(id: string): boolean {
  return visibleWorkers.has(id);
}

export function directResultFor(id: string): DirectResult | undefined {
  return confirmed.has(id) && attentionWorkerIds.has(id) ? direct.get(id) : undefined;
}

export function completeDirectResults(leadId: string): void {
  clearWorkerAttentionMany([...direct.values()].filter(row => row.leadSessionId === leadId).map(row => row.workerId));
}

export function pruneMissingLeads(leadIds: ReadonlySet<string>): void {
  let changed = false;
  for (const [id, row] of direct) {
    if (leadIds.has(row.leadSessionId)) continue;
    direct.delete(id);
    confirmed.delete(id);
    attentionWorkerIds.delete(id);
    changed = true;
  }
  if (changed) {
    persist();
    emit();
  }
}

export function reconcileWorkerResults(leadId: string, workers: readonly {
  workerId: string; sessionId: string; status: string; directCompletedAt?: number;
}[]): void {
  let changed = false;
  const done = new Set<string>();
  for (const { workerId, sessionId, status, directCompletedAt } of workers) {
    if (status !== 'done') {
      if (attentionWorkerIds.delete(workerId)) changed = true;
      continue;
    }
    done.add(workerId);
    let row = direct.get(workerId);
    if (row && (row.sessionId !== sessionId || row.leadSessionId !== leadId)) {
      direct.delete(workerId);
      confirmed.delete(workerId);
      row = undefined;
      changed = true;
    }
    if (directCompletedAt && row?.completedAt !== directCompletedAt) {
      row = { workerId, sessionId, leadSessionId: leadId, completedAt: directCompletedAt };
      direct.set(workerId, row);
      changed = true;
    }
    if (!row) continue;
    confirmed.add(workerId);
    if (isWorkerViewed(workerId) && !row.read) {
      row.read = true;
      changed = true;
    }
    if (row.read) {
      if (attentionWorkerIds.delete(workerId)) changed = true;
    } else if (!attentionWorkerIds.has(workerId)) {
      attentionWorkerIds.add(workerId);
      changed = true;
    }
  }
  for (const [id, row] of direct) {
    if (row.leadSessionId !== leadId || done.has(id)) continue;
    direct.delete(id);
    confirmed.delete(id);
    attentionWorkerIds.delete(id);
    changed = true;
  }
  if (changed) {
    persist();
    emit();
  }
}

const listeners = new Set<() => void>();
const attentionWorkerIds = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();

function emit(): void {
  snapshot = new Set(attentionWorkerIds);
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getWorkerAttentionSnapshot(): ReadonlySet<string> {
  return snapshot;
}

export function useWorkerAttentionSnapshot(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    getWorkerAttentionSnapshot,
    getWorkerAttentionSnapshot,
  );
}

export function hasWorkerAttention(workerId: string): boolean {
  return attentionWorkerIds.has(workerId);
}

export function markWorkerAttention(workerId: string): void {
  if (attentionWorkerIds.has(workerId) || direct.get(workerId)?.read) return;
  attentionWorkerIds.add(workerId);
  emit();
}

export function clearWorkerAttention(workerId: string): boolean {
  return clearWorkerAttentionMany([workerId]) > 0;
}

export function clearWorkerAttentionMany(workerIds: Iterable<string>): number {
  let changed = 0;
  let dirty = false;
  for (const workerId of workerIds) {
    const row = direct.get(workerId);
    if (row && !row.read) {
      row.read = true;
      dirty = true;
    }
    if (attentionWorkerIds.delete(workerId)) changed += 1;
  }
  if (dirty) persist();
  if (changed > 0) emit();
  return changed;
}

export function __resetWorkerAttentionStoreForTest(): void {
  attentionWorkerIds.clear();
  snapshot = new Set();
  listeners.clear();
  visibleWorkers.clear();
  restore();
}

export function __getWorkerAttentionSnapshotForTest(): ReadonlySet<string> {
  return getWorkerAttentionSnapshot();
}

subscribeDataOwnerGeneration(restore);
restore();
