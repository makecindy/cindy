// eslint-disable-next-line no-restricted-imports -- Release hashing runs off the Electron main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { createVerifyBuffers, loadRealFs, verifyRegularReleaseFile } from './releaseHandoverCore.js';
import type {
  VerifyFsKind,
  VerifyResult,
  VerifyWorkerInit,
  VerifyWorkerReply,
  VerifyWorkerRequest,
} from './releaseVerifyPool.js';

const port = parentPort;
if (port) {
  const init = workerData as VerifyWorkerInit;
  const io = loadRealFs(init.fsKind);
  const buffers = createVerifyBuffers();
  const policy = {
    platform: init.platform,
    nodeName: init.nodeName,
    rootDev: init.rootDev,
    useRealFsPath: true,
  };
  const reply = (message: VerifyWorkerReply) => port.postMessage(message);
  const actualKind: VerifyFsKind = io ? init.fsKind : init.fsKind === 'fs' ? 'original-fs' : 'fs';
  reply({ type: 'ready', fsKind: actualKind });
  port.on('message', (request: VerifyWorkerRequest) => {
    void (async () => {
      if (!io || request.type !== 'batch') {
        reply({ type: 'rejected', batch: (request as { batch?: number }).batch ?? -1 });
        return;
      }
      const results: VerifyResult[] = [];
      try {
        for (const job of request.jobs) {
          const { id, header, size } = await verifyRegularReleaseFile(
            io,
            { file: job.file, name: job.name, expected: job.expected, isObserver: job.isObserver },
            policy,
            buffers,
          );
          results.push({ index: job.index, id, header, size });
        }
      } catch {
        reply({ type: 'rejected', batch: request.batch });
        return;
      }
      reply({ type: 'done', batch: request.batch, results });
    })();
  });
}
