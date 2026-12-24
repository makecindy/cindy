import AsyncStorage from '@react-native-async-storage/async-storage';

const MAX_PENDING_READS = 200;
type PendingReads = Record<string, number>;

export interface PendingCompanionReadTarget {
  storageKey: string;
  deviceId: string;
  botId: string;
  threadSessionId?: string;
}

let generation = 0;
const queues = new Map<string, Promise<void>>();
const targetKey = ({ deviceId, botId, threadSessionId }: PendingCompanionReadTarget) => JSON.stringify([deviceId, botId, threadSessionId ?? '']);

function parse(saved: string | null): PendingReads {
  try {
    const raw: unknown = JSON.parse(saved ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, number] =>
      typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0));
  } catch { return {}; }
}

function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task);
  const settled = run.then(() => undefined, () => undefined);
  queues.set(key, settled);
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return run;
}

function change(target: PendingCompanionReadTarget, apply: (reads: PendingReads, id: string) => boolean): Promise<void> {
  const key = target.storageKey;
  const expected = generation;
  return enqueue(key, async () => {
    if (expected !== generation) return;
    const reads = parse(await AsyncStorage.getItem(key));
    if (expected !== generation || !apply(reads, targetKey(target))) return;
    const kept = Object.entries(reads).slice(-MAX_PENDING_READS);
    if (kept.length) await AsyncStorage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
    else await AsyncStorage.removeItem(key);
  });
}

export const keepPendingCompanionRead = (target: PendingCompanionReadTarget, at: number) => change(target, (reads, id) => {
  if (at <= (reads[id] ?? 0)) return false;
  delete reads[id];
  reads[id] = at;
  return true;
});

export const settlePendingCompanionRead = (target: PendingCompanionReadTarget, at: number) => change(target, (reads, id) => {
  if (reads[id] === undefined || reads[id] > at) return false;
  delete reads[id];
  return true;
});

export const readPendingCompanionRead = (target: PendingCompanionReadTarget): Promise<number> =>
  enqueue(target.storageKey, async () => parse(await AsyncStorage.getItem(target.storageKey))[targetKey(target)] ?? 0);

export async function drainPendingCompanionReads(): Promise<void> {
  generation += 1;
  await Promise.allSettled([...queues.values()]);
}
