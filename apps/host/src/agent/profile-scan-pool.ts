import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ScanPart } from './profile-scan-worker.ts';

const workerFile = new URL(import.meta.url.endsWith('.ts') ? './profile-scan-worker.ts' : './profile-scan-worker.mjs', import.meta.url);
const MAX_THREADS = 8;
type Job = { parts: Promise<ScanPart[]>; resolve(parts: ScanPart[]): void; reject(error: unknown): void };

export function openProfileScanPool(root: string, hostOwned: boolean, file: string | URL = workerFile) {
  const jobs = new Map<string, Job>();
  const queue: string[] = [];
  const idle: Worker[] = [];
  const workers: Worker[] = [];
  let failure: unknown;
  const fail = (error: unknown) => {
    failure ??= error;
    for (const job of jobs.values()) job.reject(failure);
  };
  const send = () => {
    while (idle.length && queue.length) idle.pop()!.postMessage(queue.shift());
  };
  const scan = (folder: string) => {
    if (failure) return Promise.reject(failure);
    let job = jobs.get(folder);
    if (!job) {
      job = Promise.withResolvers<ScanPart[]>() as never as Job;
      job.parts = (job as never as PromiseWithResolvers<ScanPart[]>).promise;
      job.parts.catch(() => {});
      jobs.set(folder, job);
      queue.push(folder);
      send();
    }
    return job.parts;
  };
  try {
    for (let n = Math.min(MAX_THREADS, Number(process.env.SCAN_THREADS) || availableParallelism() + 1); n > 0; n--) {
      const worker = new Worker(file, { workerData: { profileScanRoot: root, hostOwned }, execArgv: [] });
      workers.push(worker);
      idle.push(worker);
      worker.on('message', ({ folder, parts }: { folder: string; parts: ScanPart[] }) => {
        idle.push(worker);
        for (const part of parts) if ('folder' in part) void scan(part.folder).catch(() => {});
        send();
        jobs.get(folder)!.resolve(parts);
      });
      worker.on('error', fail);
      worker.on('messageerror', fail);
      worker.on('exit', () => fail(new Error('Profile scan thread stopped')));
    }
  } catch (error) { fail(error); }
  return {
    scan,
    failed: () => failure !== undefined,
    async close() { await Promise.all(workers.map(worker => { worker.removeAllListeners('exit'); return worker.terminate(); })); },
  };
}
