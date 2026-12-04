/** Main-only numeric observation. No DB RPC, owner identifiers or database contents. */
export type WorkerMetricState = 'available' | 'unsupported' | 'failed' | 'timeout';
export type WorkerResourceReason = 'none' | 'partial' | 'no-worker' | 'unsupported' | 'failed' | 'timeout' | 'stale';
export interface WorkerResourceData {
  status: 'available' | 'unknown';
  reason: WorkerResourceReason;
  threadId: number | null;
  cpuState: WorkerMetricState;
  cpuUserMicros: number | null;
  cpuSystemMicros: number | null;
  heapState: WorkerMetricState;
  heapUsedBytes: number | null;
  heapTotalBytes: number | null;
  workingSetBytes: null;
  samplingWallMs: number;
  cpuAttribution: 'observed-thread-including-sampling';
}
/** Identity predicate stays inside Main and must never be serialized. */
export interface WorkerResourceObservation { data: WorkerResourceData; isCurrent(): boolean }
export interface ResourceWorker {
  readonly threadId: number;
  cpuUsage?: () => Promise<{ user: number; system: number }>;
  getHeapStatistics?: () => Promise<{ used_heap_size: number; total_heap_size: number }>;
}
export function unknownWorkerResources(reason: WorkerResourceReason, samplingWallMs = 0): WorkerResourceData {
  return { status: 'unknown', reason, threadId: null, cpuState: 'unsupported', cpuUserMicros: null,
    cpuSystemMicros: null, heapState: 'unsupported', heapUsedBytes: null, heapTotalBytes: null,
    workingSetBytes: null, samplingWallMs, cpuAttribution: 'observed-thread-including-sampling' };
}
const numeric = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
async function readMetric<T>(read: (() => Promise<T>) | undefined): Promise<{ state: WorkerMetricState; value?: T }> {
  if (!read) return { state: 'unsupported' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read).then(value => ({ state: 'available' as const, value }), () => ({ state: 'failed' as const })),
      new Promise<{ state: 'timeout' }>(resolve => { timer = setTimeout(() => resolve({ state: 'timeout' }), 200); }),
    ]);
  } finally { clearTimeout(timer); }
}
export async function observeWorkerResources(worker: ResourceWorker, isCurrent: () => boolean): Promise<WorkerResourceObservation> {
  const start = performance.now();
  if (!isCurrent()) return { data: unknownWorkerResources('no-worker'), isCurrent: () => false };
  const threadId = worker.threadId;
  const [cpu, heap] = await Promise.all([
    readMetric(typeof worker.cpuUsage === 'function' ? () => worker.cpuUsage!() : undefined),
    readMetric(typeof worker.getHeapStatistics === 'function' ? () => worker.getHeapStatistics!() : undefined),
  ]);
  const cost = Math.max(0, performance.now() - start);
  if (!isCurrent()) return { data: unknownWorkerResources('stale', cost), isCurrent: () => false };
  if (cpu.state === 'available' && (!numeric(cpu.value?.user) || !numeric(cpu.value?.system))) cpu.state = 'failed';
  if (heap.state === 'available' && (!numeric(heap.value?.used_heap_size) || !numeric(heap.value?.total_heap_size)
    || heap.value.total_heap_size < heap.value.used_heap_size)) heap.state = 'failed';
  const available = cpu.state === 'available' || heap.state === 'available';
  return { isCurrent, data: { status: available ? 'available' : 'unknown',
    reason: cpu.state === 'available' && heap.state === 'available' ? 'none' : available ? 'partial'
      : cpu.state === 'timeout' || heap.state === 'timeout' ? 'timeout'
        : cpu.state === 'unsupported' && heap.state === 'unsupported' ? 'unsupported' : 'failed',
    threadId, cpuState: cpu.state, cpuUserMicros: cpu.state === 'available' ? cpu.value!.user : null,
    cpuSystemMicros: cpu.state === 'available' ? cpu.value!.system : null, heapState: heap.state,
    heapUsedBytes: heap.state === 'available' ? heap.value!.used_heap_size : null,
    heapTotalBytes: heap.state === 'available' ? heap.value!.total_heap_size : null,
    workingSetBytes: null, samplingWallMs: cost, cpuAttribution: 'observed-thread-including-sampling' } };
}
