// eslint-disable-next-line no-restricted-imports -- Physical archive I/O must not change Electron main's ASAR semantics.
import { parentPort, workerData } from 'node:worker_threads';
import { executeRecoveryArchiveTask } from './recoveryArchiveTask';
import type { RecoveryArchiveTask } from './recoveryArchiveTask';

process.noAsar = true;
void executeRecoveryArchiveTask(workerData as RecoveryArchiveTask).then(
  (result) => parentPort!.postMessage({ ok: true, result }),
  (error: unknown) => parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
);
