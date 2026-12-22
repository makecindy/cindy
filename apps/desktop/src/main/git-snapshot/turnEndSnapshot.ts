import type { Session } from '@cindy/maker-core';

interface PendingSnapshot {
  generation: number;
  settled: Promise<void>;
}

const pending = new WeakMap<Session, Set<PendingSnapshot>>();

export function trackTurnEndSnapshot(session: Session, generation: number, signal: AbortSignal): () => void {
  const snapshots = pending.get(session) ?? new Set<PendingSnapshot>();
  const { promise, resolve } = Promise.withResolvers<void>();
  const record = { generation, settled: promise };
  snapshots.add(record);
  pending.set(session, snapshots);
  const release = () => {
    signal.removeEventListener('abort', release);
    if (!snapshots.delete(record)) return;
    if (!snapshots.size) pending.delete(session);
    resolve();
  };
  signal.addEventListener('abort', release, { once: true });
  return release;
}

export function pendingTurnEndSnapshot(session: Session, generation?: number) {
  const snapshots = pending.get(session);
  if (!snapshots) return;
  const current = [...snapshots].filter(item => generation === undefined || item.generation === generation);
  if (current.length) return Promise.all(current.map(item => item.settled));
}
