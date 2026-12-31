import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- Preparing an update reads and hashes gigabytes, which must stay off the Electron main thread.
import { Worker } from 'node:worker_threads';

import { loadRealFs, type ReleasePin, type ReleaseTarget } from './releaseHandoverCore.js';
import type { ComposeUpdateInput, UpdatePart, UpdatePartFile } from './updatePartsCore';

export type UpdatePartsTask =
  | { kind: 'compare'; installedApp: string; files: UpdatePartFile[] }
  | ({ kind: 'compose' } & ComposeUpdateInput)
  | { kind: 'verify-host'; root: string; target: ReleaseTarget; pin: ReleasePin; verifyWorker: string };
export interface UpdatePartsWork {
  fsKind: 'fs' | 'original-fs';
  task: UpdatePartsTask;
}
export type UpdatePartsReply =
  | { type: 'fetch'; parts: UpdatePart[] }
  | { type: 'done'; changed: string[] }
  | { type: 'failed'; message: string; code?: string };

function runTask(task: UpdatePartsTask, fetchParts?: (parts: UpdatePart[]) => Promise<void>): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const work: UpdatePartsWork = { fsKind: loadRealFs('original-fs') ? 'original-fs' : 'fs', task };
    const worker = new Worker(path.join(__dirname, 'updatePartsWorker.js'), { workerData: work });
    let finished = false;
    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      void worker.terminate().then(settle, settle);
    };
    const fail = (error: unknown) => finish(() => reject(error));
    worker.on('message', (reply: UpdatePartsReply) => {
      if (reply.type === 'done') finish(() => resolve(reply.changed));
      else if (reply.type === 'failed') fail(Object.assign(new Error(reply.message), { code: reply.code }));
      else if (fetchParts) void fetchParts(reply.parts).then(() => worker.postMessage('fetched')).catch(fail);
      else fail(new Error('update_worker_unexpected_fetch'));
    });
    worker.on('error', fail);
    worker.on('messageerror', fail);
    worker.on('exit', (code) => fail(new Error(`update_worker_exited_${code}`)));
  });
}

export async function findChangedFilesInThread(installedApp: string, files: UpdatePartFile[]): Promise<UpdatePartFile[]> {
  const changed = new Set(await runTask({ kind: 'compare', installedApp, files }));
  return files.filter((file) => changed.has(file.path));
}

export async function composeUpdateInThread(
  input: ComposeUpdateInput, fetchParts: (parts: UpdatePart[]) => Promise<void>,
): Promise<void> {
  await runTask({ kind: 'compose', ...input }, fetchParts);
}

export async function verifyHostReleaseInThread(root: string, target: ReleaseTarget, pin: ReleasePin): Promise<void> {
  await runTask({ kind: 'verify-host', root, target, pin, verifyWorker: path.join(__dirname, 'releaseVerifyWorker.js') });
}
