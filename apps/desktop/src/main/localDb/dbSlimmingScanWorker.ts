import { createIpcError } from '../../shared/ipc-errors.js';
import type { DbMaintenanceReader } from './client/DbClient.js';
import { isSqliteCorruption } from './client/sqliteCorruption.js';
import type { DbSlimmingProcessMessage } from './dbSlimmingProcessProtocol.js';
import type { DbSlimmingScanCounts, DbSlimmingScanRequest } from './dbSlimmingScan.js';
import {
  DB_SLIMMING_WORKER_READY_TIMEOUT_MS,
  DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS,
  forkDbSlimmingUtilityProcess,
  type DbSlimmingUtilityProcessLike,
} from './dbSlimmingWorkerClient.js';

export const DB_SLIMMING_SCAN_TIMEOUT_MS = 3 * 60_000;

function validCounts(counts: DbSlimmingScanCounts | undefined): counts is DbSlimmingScanCounts {
  return !!counts && [
    counts.activeTaskCount, counts.deletedTaskCount, counts.archivedTaskCount,
    counts.messageCount, counts.estimatedMessageBytes,
  ].every(n => Number.isSafeInteger(n) && n >= 0);
}

function workerFailed() {
  return createIpcError('DB_SCAN_WORKER_FAILED', 'database scan process failed');
}

export function createDbSlimmingScanner(
  fork: () => DbSlimmingUtilityProcessLike = () => forkDbSlimmingUtilityProcess('cindy-database-scan'),
) {
  let active = false;
  return async (input: DbSlimmingScanRequest, reader: DbMaintenanceReader): Promise<DbSlimmingScanCounts> => {
    if (active) throw createIpcError('DB_SCAN_BUSY', 'database scan already running');
    if (reader.signal.aborted || input.dbFilePath !== reader.dbPath) {
      throw createIpcError('PRECONDITION_FAILED', 'database reader is unavailable');
    }
    let child: DbSlimmingUtilityProcessLike;
    try {
      child = fork();
    } catch {
      throw workerFailed();
    }
    active = true;
    return new Promise((resolve, reject) => {
      let ready = false;
      let stopping = false;
      let result: DbSlimmingScanCounts | undefined;
      let failure: Error | undefined;
      let timer: NodeJS.Timeout;

      const stop = (error?: Error) => {
        if (stopping) return;
        stopping = true;
        failure = error;
        clearTimeout(timer);
        reader.signal.removeEventListener('abort', cancel);
        timer = setTimeout(() => reject(failure ?? workerFailed()), DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);
        timer.unref?.();
        try {
          child.kill();
        } catch {
          reject(failure ?? workerFailed());
        }
      };
      const cancel = () => stop(createIpcError('PRECONDITION_FAILED', 'database reader closed'));
      const timedOut = () => stop(createIpcError('DB_SCAN_TIMEOUT', 'database scan timed out'));
      child.on('exit', () => {
        active = false;
        stopping = true;
        clearTimeout(timer);
        reader.signal.removeEventListener('abort', cancel);
        if (result && !failure) resolve(result);
        else reject(failure ?? workerFailed());
      });
      child.on('error', () => stop(workerFailed()));
      child.on('message', message => {
        const reply = message as DbSlimmingProcessMessage | null;
        if (ready && reply?.type === 'scan-error' && isSqliteCorruption(reply)) {
          reader.reportCorruption({ code: reply.code, message: 'database scan detected corruption' });
          stop(createIpcError('DB_SCAN_CORRUPT', 'database scan detected corruption'));
          return;
        }
        if (stopping) return;
        if (!ready && reply?.type === 'ready') {
          ready = true;
          clearTimeout(timer);
          timer = setTimeout(timedOut, DB_SLIMMING_SCAN_TIMEOUT_MS);
          timer.unref?.();
          try {
            child.postMessage({ type: 'scan', input });
          } catch {
            stop(workerFailed());
          }
        } else if (ready && reply?.type === 'scan-result' && validCounts(reply.counts)) {
          result = reply.counts;
          stop();
        } else if (ready && reply?.type === 'scan-error') {
          stop(/^SQLITE_(BUSY|LOCKED)(_|$)/.test(reply.code)
            ? createIpcError('DB_SCAN_BUSY', 'database is busy')
            : createIpcError('DB_SCAN_READ_FAILED', 'database could not be read'));
        } else {
          stop(workerFailed());
        }
      });
      timer = setTimeout(timedOut, DB_SLIMMING_WORKER_READY_TIMEOUT_MS);
      timer.unref?.();
      reader.signal.addEventListener('abort', cancel, { once: true });
      if (reader.signal.aborted) cancel();
    });
  };
}
