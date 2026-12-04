import { mkdirSync, writeFileSync, readFileSync, lstatSync, statSync, renameSync } from 'node:fs';
import { writeHeapSnapshot } from 'node:v8';
import path from 'node:path';
import { captureCollectionScope } from './collection-context';

export const PRIVATE_MEMORY_STAGES = ['baseline', 'loaded', 'left-idle', 'archived-idle'] as const;
export type PrivateMemoryStage = typeof PRIVATE_MEMORY_STAGES[number];
type CaptureIdentity = ReturnType<typeof captureCollectionScope> & { pid: number; requestId: string };
export interface PrivateMemoryStageOptions {
  captureNative?: (args: { directory: string; stage: PrivateMemoryStage; identity: CaptureIdentity }) => Promise<unknown>;
  captureWorkers?: (args: { directory: string; stage: PrivateMemoryStage; identity: CaptureIdentity }) => Promise<unknown>;
}

/** Explicit local diagnostic, outside logs/export. The host creates the directory;
 * the local owner writes one bounded request per named lifecycle phase. Renderer
 * IPC cannot choose a path or trigger a snapshot. No work occurs without a request.
 * Raw graphs can contain content and stop isolates/force GC. Use isolated fixtures.
 */
export function startPrivateMainMemoryDiagnostic(directory: string | undefined, options: PrivateMemoryStageOptions = {}): () => void {
  if (!directory || !path.isAbsolute(directory)) return () => {};
  try { mkdirSync(directory, { recursive: false, mode: 0o700 }); }
  catch { return () => {}; }
  const consumed = new Set<PrivateMemoryStage>();
  let busy = false, stopped = false;
  const capture = async (stage: PrivateMemoryStage, requestId: string) => {
    const startedAt = new Date().toISOString(), start = performance.now();
    const scope = captureCollectionScope(), identity = { ...scope, pid: process.pid, requestId };
    const file = `main-${stage}.heapsnapshot`;
    let bytes: number | null = null, status = 'collected', native: unknown, workers: unknown;
    try {
      // Obtain allocator dumps before heap snapshot GC changes the phase's graph.
      if (options.captureNative) {
        try { native = await options.captureNative({ directory, stage, identity }); }
        catch { native = { status: 'capture-failed' }; }
      }
      if (stopped) { status = 'stopped'; return; }
      try {
        writeHeapSnapshot(path.join(directory, file + '.partial'));
        bytes = statSync(path.join(directory, file + '.partial')).size;
        if (!(bytes > 0)) throw Error('empty-snapshot');
        renameSync(path.join(directory, file + '.partial'), path.join(directory, file));
      } catch { status = 'snapshot-failed'; bytes = null; }
      if (options.captureWorkers) {
        try { workers = await options.captureWorkers({ directory, stage, identity }); }
        catch { workers = { status: 'capture-failed' }; }
      }
    } finally {
      try {
        const collected=(value:unknown)=>!!value && typeof value==='object' && (value as {status?:string}).status==='collected';
        const overall=stopped?'stopped':status!=='collected'?status:
          (options.captureNative&&!collected(native))||(options.captureWorkers&&!collected(workers))?'incomplete':'collected';
        const receipt = { schema: 'cindy-private-main-heap-v2', ...scope, pid: process.pid, requestId, stage,
          processStartedAt: Date.now() - process.uptime() * 1000,
          processIdentitySource: 'node-uptime-estimate-use-launch-receipt-for-os-birth',
          startedAt, endedAt: new Date().toISOString(), wallMs: performance.now() - start,
          file, bytes, status:overall, mainStatus:status, native, workers, gcPerturbed: true, scope: 'main-v8-isolate-only' };
        const dest = path.join(directory, `main-${stage}.json`);
        writeFileSync(dest + '.partial', JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
        renameSync(dest + '.partial', dest);
      } catch { /* Missing receipt is failure; never publish an incomplete artifact. */ }
    }
  };
  const poll = () => {
    if (stopped || busy) return;
    for (const stage of PRIVATE_MEMORY_STAGES) {
      if (consumed.has(stage)) continue;
      const file = path.join(directory, `request-${stage}.json`);
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) { consumed.add(stage); continue; }
        const request = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        const scope = captureCollectionScope();
        if (request.schema !== 'cindy-private-memory-request-v1' || request.stage !== stage ||
            request.runId !== scope.runId || request.buildId !== scope.buildId ||
            typeof request.requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.requestId)) {
          consumed.add(stage); continue;
        }
        consumed.add(stage); busy = true;
        void capture(stage, request.requestId).catch(() => {}).finally(() => { busy = false; });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') consumed.add(stage);
      }
    }
    if (consumed.size === PRIVATE_MEMORY_STAGES.length) clearInterval(timer);
  };
  const timer = setInterval(poll, 500); timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
