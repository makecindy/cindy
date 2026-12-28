import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from './client/current.js';

const completions = new WeakMap<CurrentDbClientSnapshot, Map<string, number>>();

export function noteWorkerCompletion(sessionId: string, direct: boolean): void {
  const db = getCurrentDbClientSnapshot();
  if (!db) return;
  const records = completions.get(db) ?? new Map<string, number>();
  records.delete(sessionId);
  if (direct) records.set(sessionId, Date.now());
  if (records.size > 4096) records.delete(records.keys().next().value!);
  completions.set(db, records);
}

export function withWorkerCompletion<T extends { sessionId: string; status: string }>(worker: T): T {
  const db = getCurrentDbClientSnapshot();
  const directCompletedAt = db && worker.status === 'done' && completions.get(db)?.get(worker.sessionId);
  return directCompletedAt ? { ...worker, directCompletedAt } : worker;
}
