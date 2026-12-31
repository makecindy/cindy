// eslint-disable-next-line no-restricted-imports -- Preparing an update reads and hashes gigabytes, which must stay off the Electron main thread.
import { parentPort, workerData } from 'node:worker_threads';

import { loadRealFs, verifyHostRelease } from './releaseHandoverCore.js';
import { defaultVerifyThreads } from './releaseVerifyPool.js';
import { composeUpdate, findChangedFiles, type UpdatePart } from './updatePartsCore';
import type { UpdatePartsReply, UpdatePartsWork } from './updatePartsThread';

const port = parentPort!;
const reply = (message: UpdatePartsReply) => port.postMessage(message);

function fetchParts(parts: UpdatePart[]): Promise<void> {
  return new Promise((resolve) => {
    port.once('message', () => resolve());
    reply({ type: 'fetch', parts });
  });
}

async function work({ fsKind, task }: UpdatePartsWork): Promise<string[]> {
  const io = loadRealFs(fsKind);
  if (!io) throw new Error('update_worker_fs_unavailable');
  if (task.kind === 'compare') return (await findChangedFiles(io, task.installedApp, task.files)).map(({ path }) => path);
  if (task.kind === 'compose') await composeUpdate({ ...task, io, fetchParts });
  else {
    await verifyHostRelease(io, task.root, task.target, task.pin, undefined, undefined,
      defaultVerifyThreads(task.target.platform, task.verifyWorker));
  }
  return [];
}

void work(workerData as UpdatePartsWork).then(
  (changed) => reply({ type: 'done', changed }),
  (error: NodeJS.ErrnoException) => reply({ type: 'failed', message: error.message, code: error.code }),
);
