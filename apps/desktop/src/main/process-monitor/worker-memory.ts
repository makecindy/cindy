import type { HeapInfo } from 'node:v8';

type WorkerRole = 'db' | 'libraryDb' | 'cliProxy' | 'speaker';
type HeapSample = Pick<HeapInfo,
  'used_heap_size' | 'total_heap_size' | 'total_physical_size' | 'external_memory' | 'malloced_memory'>;

interface WorkerProbe {
  once(event: 'exit', listener: () => void): unknown;
  getHeapStatistics?(): Promise<HeapSample>;
}

type Counters = Record<string, number>;
const workers = new Map<WorkerProbe, { role: WorkerRole; counters?: () => Counters }>();
const pending = new WeakSet<object>();

export function trackMemoryWorker(role: WorkerRole, worker: WorkerProbe, counters?: () => Counters): void {
  if (workers.has(worker) || typeof worker.once !== 'function') return;
  workers.set(worker, { role, counters });
  worker.once('exit', () => workers.delete(worker));
}

async function probe<T>(key: object, read: () => Promise<T>): Promise<T | undefined> {
  if (pending.has(key)) return;
  pending.add(key);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = Promise.resolve().then(read).finally(() => pending.delete(key));
    return await Promise.race([result, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 1_000);
      timer.unref?.();
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function sampleWorkerMemory(
  processInfo?: () => Promise<{ private: number; shared: number }>,
): Promise<Counters> {
  const out: Counters = { trackedWorkers: workers.size, sampledWorkers: 0 };
  const add = (key: string, value: number) => {
    if (Number.isFinite(value)) out[key] = (out[key] ?? 0) + value;
  };
  const processSample = processInfo && probe(processInfo, processInfo);
  await Promise.all([...workers].map(async ([worker, { role, counters }]) => {
    add(role + 'Workers', 1);
    if (counters) {
      for (const [key, value] of Object.entries(counters())) add(key, value);
    }
    if (!worker.getHeapStatistics) return;
    const heap = await probe(worker, worker.getHeapStatistics.bind(worker));
    if (!heap || !workers.has(worker)) return;
    out.sampledWorkers++;
    add(role + 'Sampled', 1);
    add(role + 'HeapUsedBytes', heap.used_heap_size);
    add(role + 'HeapTotalBytes', heap.total_heap_size);
    add(role + 'HeapPhysicalBytes', heap.total_physical_size);
    add(role + 'ExternalBytes', heap.external_memory);
    add(role + 'V8MallocBytes', heap.malloced_memory);
  }));
  const info = await processSample;
  if (info) {
    add('processPrivateKiB', info.private);
    add('processSharedKiB', info.shared);
  }
  return out;
}
