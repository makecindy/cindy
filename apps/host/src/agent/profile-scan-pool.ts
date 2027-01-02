import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ScanPart } from './profile-scan-worker.ts';

export const PROFILE_SCAN_WORKER = new URL(
  import.meta.url.endsWith('.ts') ? './profile-scan-worker.ts' : './profile-scan-worker.mjs', import.meta.url);
const MAX_THREADS = 8;

export type ProfileScanPool = ReturnType<typeof openProfileScanPool>;

export function openProfileScanPool(root: string, hostOwned: boolean, file: string | URL = PROFILE_SCAN_WORKER) {
  const folders = new Map<string, PromiseWithResolvers<ScanPart[]>>();
  const queue: string[] = [];
  const workers: Worker[] = [];
  const idle: Worker[] = [];
  let failure: Error | undefined;
  let changedAt = 0n;
  const fail = (error: Error) => {
    failure ??= error;
    for (const folder of folders.values()) folder.reject(failure);
  };
  const send = () => {
    while (idle.length && queue.length) idle.pop()!.postMessage(queue.shift());
  };
  const scan = (path: string): Promise<ScanPart[]> => {
    let folder = folders.get(path);
    if (!folder) {
      folder = Promise.withResolvers<ScanPart[]>();
      folder.promise.catch(() => {});
      folders.set(path, folder);
      if (failure) folder.reject(failure);
      queue.push(path);
      send();
    }
    return folder.promise;
  };
  try {
    for (let count = Math.min(MAX_THREADS, availableParallelism() + 1); count > 0; count--) {
      const worker = new Worker(file, { workerData: { profileScan: { root, hostOwned } }, execArgv: [] });
      workers.push(worker);
      idle.push(worker);
      worker.on('message', (reply: { path: string; parts: ScanPart[]; changedAt: bigint }) => {
        const { path, parts } = reply;
        if (reply.changedAt > changedAt) changedAt = reply.changedAt;
        idle.push(worker);
        for (const part of parts) if ('folder' in part) void scan(part.folder);
        send();
        folders.get(path)?.resolve(parts);
      });
      worker.on('error', fail);
      worker.on('messageerror', fail);
      worker.on('exit', () => fail(new Error('A profile scan thread stopped')));
    }
  } catch (error) {
    fail(error as Error);
  }
  return {
    scan,
    failed: () => failure !== undefined,
    changedAt: () => changedAt,
    close: () => Promise.all(workers.map(worker => {
      worker.removeAllListeners('exit');
      return worker.terminate();
    })),
  };
}
