import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  utilityProcess: { fork: vi.fn() },
}));

vi.mock('../sqliteVecLoader', () => ({
  resolveSqliteVecExtPath: () => 'C:\\native\\vec0.dll',
}));

const {
  runDbSlimmingScanInWorker,
  DB_SLIMMING_SCAN_TIMEOUT_MS,
  DB_SLIMMING_WORKER_READY_TIMEOUT_MS,
  DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS,
  DbSlimmingCancelledError,
  DbSlimmingWorkerPreReplacementError,
  DbSlimmingWorkerStartupError,
  DbSlimmingWorkerTerminationUnconfirmedError,
  dbSlimmingWorkerInactivityTimeoutMs,
  deferReleaseUntilDbSlimmingWorkerTermination,
  runDbSlimmingMaintenanceInWorker,
} = await import('../dbSlimmingWorkerClient');

class FakeUtilityProcess extends EventEmitter {
  readonly posted: unknown[] = [];
  kill = vi.fn(() => true);

  postMessage(message: unknown): void {
    this.posted.push(message);
  }
}

function createRequest() {
  return {
    version: 1 as const,
    id: 'request-1',
    ownerId: 'owner-1',
    createdAt: 1,
    scannedAt: 2,
    archivedBeforeMs: 3,
    archiveAgeMonths: '7-days' as const,
    deletedTaskCount: 4,
    archivedTaskCount: 5,
    messageCount: 6,
    estimatedMessageBytes: 4_096,
    beforeBytes: 8_192,
    backupEnabled: false,
    phase: 'scheduled' as const,
  };
}

describe('runDbSlimmingScanInWorker', () => {
  const input = { dbFilePath: 'owner.db', archivedBeforeMs: 42, includeActiveTasks: false };
  const row = { activeTaskCount: 0, archivedTaskCount: 1, deletedTaskCount: 0, messageCount: 2, estimatedMessageBytes: 64 };

  afterEach(() => { vi.useRealTimers(); });

  it('reaps a timed out scan, ignores late replies and accepts a fresh retry', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const result = runDbSlimmingScanInWorker(input, vi.fn(), () => child);
    child.emit('message', { type: 'ready' });
    child.emit('message', { type: 'ready' });
    expect(child.posted).toEqual([{ type: 'scan', input }]);
    vi.advanceTimersByTime(DB_SLIMMING_SCAN_TIMEOUT_MS);
    child.emit('message', { type: 'scan-result', row });
    child.emit('exit', 1);
    await expect(result).rejects.toMatchObject({ code: 'DB_SCAN_TIMEOUT' });
    expect(child.kill).toHaveBeenCalledTimes(2);
    const retry = new FakeUtilityProcess();
    const next = runDbSlimmingScanInWorker(input, vi.fn(), () => retry);
    retry.emit('message', { type: 'ready' });
    retry.emit('message', { type: 'scan-result', row });
    retry.emit('exit', 0);
    await expect(next).resolves.toEqual(row);
    expect(retry.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports corruption even after timeout without replacing the timeout result', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    child.kill.mockReturnValue(false);
    const report = vi.fn();
    const pending = runDbSlimmingScanInWorker(input, report, () => child);
    child.emit('message', { type: 'ready' });
    vi.advanceTimersByTime(DB_SLIMMING_SCAN_TIMEOUT_MS);
    await expect(pending).rejects.toMatchObject({ code: 'DB_SCAN_TIMEOUT' });
    child.emit('message', { type: 'error', error: { code: 'SQLITE_CORRUPT', message: 'bad page' } });
    child.emit('exit', 1);
    expect(report).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds termination when kill fails and an exit event never arrives', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    child.kill.mockReturnValue(false);
    const pending = runDbSlimmingScanInWorker(input, vi.fn(), () => child);
    vi.advanceTimersByTime(DB_SLIMMING_SCAN_TIMEOUT_MS + DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);
    await expect(pending).rejects.toMatchObject({ code: 'DB_SCAN_TIMEOUT' });
    expect(child.kill).toHaveBeenCalledTimes(2);
    const retry = new FakeUtilityProcess();
    const fork = vi.fn(() => retry);
    await expect(runDbSlimmingScanInWorker(input, vi.fn(), fork)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fork).not.toHaveBeenCalled();
    child.emit('message', { type: 'scan-result', row });
    expect(child.kill).toHaveBeenCalledTimes(3);
    child.emit('exit', 1);
    const next = runDbSlimmingScanInWorker(input, vi.fn(), fork);
    retry.emit('message', { type: 'ready' });
    retry.emit('message', { type: 'scan-result', row });
    retry.emit('exit', 0);
    await expect(next).resolves.toEqual(row);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed on early exit, invalid counts and SQLite corruption', async () => {
    const child = new FakeUtilityProcess();
    const first = runDbSlimmingScanInWorker(input, vi.fn(), () => child);
    child.emit('exit', 1);
    await expect(first).rejects.toThrow('exited');
    const second = runDbSlimmingScanInWorker(input, vi.fn(), () => child);
    child.emit('message', { type: 'ready' });
    child.emit('message', { type: 'scan-result', row: { ...row, messageCount: -1 } });
    child.emit('exit', 1);
    await expect(second).rejects.toThrow('invalid database scan result');
    const third = runDbSlimmingScanInWorker(input, vi.fn(), () => child);
    child.emit('message', { type: 'error', error: { code: 'SQLITE_CORRUPT', message: 'bad page' } });
    child.emit('exit', 1);
    await expect(third).rejects.toMatchObject({ code: 'SQLITE_CORRUPT' });
  });
});

describe('runDbSlimmingMaintenanceInWorker', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['start', 'commit'] as const)('terminates and preserves classification when sending %s fails', async command => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const controller = new AbortController();
    const brokenPipe = Object.assign(new Error('IPC pipe closed'), { code: 'EPIPE' });
    const send = vi.spyOn(child, 'postMessage').mockImplementation(message => {
      if ((message as { type: string }).type === command) throw brokenPipe;
    });
    const rejected = vi.fn();
    const pending = runDbSlimmingMaintenanceInWorker({
      userDataDir: 'test-data', dbFilePath: 'test-data/owner.db', request: createRequest(),
      signal: controller.signal, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }, () => child).catch(rejected);
    if (command === 'commit') child.emit('message', { type: 'ready' });
    const type = command === 'start' ? 'ready' : 'commit-ready';
    expect(() => child.emit('message', { type })).not.toThrow();
    expect(() => child.emit('message', { type })).not.toThrow();
    controller.abort();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(send.mock.calls.filter(([message]) => (message as { type: string }).type === command)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await Promise.resolve();
    expect(rejected).not.toHaveBeenCalled();
    child.emit('exit', 1);
    await pending;
    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(
      command === 'start' ? DbSlimmingWorkerStartupError : DbSlimmingWorkerPreReplacementError,
    ));
    expect(rejected.mock.calls[0]?.[0]).toMatchObject({ cause: brokenPipe });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the writer lease when start cannot be sent and the child does not exit', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    child.kill.mockReturnValue(false);
    const brokenPipe = Object.assign(new Error('IPC pipe closed'), { code: 'EPIPE' });
    vi.spyOn(child, 'postMessage').mockImplementation(() => { throw brokenPipe; });
    const pending = runDbSlimmingMaintenanceInWorker({
      userDataDir: 'test-data', dbFilePath: 'test-data/owner.db', request: createRequest(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }, () => child).catch((error: unknown) => error);
    expect(() => child.emit('message', { type: 'ready' })).not.toThrow();
    expect(child.kill).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);
    const error = await pending;
    if (!(error instanceof DbSlimmingWorkerTerminationUnconfirmedError)) {
      throw new Error('expected unconfirmed termination');
    }
    expect(error.cause).toBe(brokenPipe);
    const release = vi.fn();
    expect(deferReleaseUntilDbSlimmingWorkerTermination(error, release)).toBe(true);
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    child.emit('exit', 1);
    await error.terminationConfirmed;
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends commit once and keeps cancellation disabled after commit dispatch', async () => {
    const child = new FakeUtilityProcess();
    const controller = new AbortController();
    const pending = runDbSlimmingMaintenanceInWorker({
      userDataDir: 'test-data', dbFilePath: 'test-data/owner.db', request: createRequest(),
      signal: controller.signal, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }, () => child).catch((error: unknown) => error);
    child.emit('message', { type: 'ready' });
    child.emit('message', { type: 'commit-ready' });
    child.emit('message', { type: 'commit-ready' });
    child.emit('message', {
      type: 'progress', progress: { phase: 'cleaning', progress: 40, cancellable: true },
    });
    controller.abort();
    child.emit('exit', 1);
    expect(child.posted.filter(message => (message as { type: string }).type === 'commit')).toHaveLength(1);
    expect(child.kill).not.toHaveBeenCalled();
    const error = await pending;
    expect(error?.constructor).toBe(Error);
    expect(error).toMatchObject({ message: 'database cleanup process exited with code 1' });
  });

  it('allows proportionally more inactivity time for a 20 GiB database', () => {
    expect(dbSlimmingWorkerInactivityTimeoutMs(20 * 1024 ** 3)).toBe(45 * 60_000);
  });

  it('times out when the utility process never becomes ready or reports an exit', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );
    const resultError = resultPromise.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_READY_TIMEOUT_MS);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);

    const error = await resultError;
    expect(error).toBeInstanceOf(DbSlimmingWorkerTerminationUnconfirmedError);
    expect(error).toMatchObject({
      message: 'database cleanup process termination was not confirmed',
    });
    if (!(error instanceof DbSlimmingWorkerTerminationUnconfirmedError)) {
      throw new Error('expected an unconfirmed termination error');
    }
    const releaseWriterLease = vi.fn();
    expect(deferReleaseUntilDbSlimmingWorkerTermination(error, releaseWriterLease)).toBe(true);
    await Promise.resolve();
    expect(releaseWriterLease).not.toHaveBeenCalled();

    child.emit('exit', 1);
    await error.terminationConfirmed;
    expect(releaseWriterLease).toHaveBeenCalledTimes(1);
  });

  it('times out safely while only disposable copies have been touched', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const request = createRequest();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );
    const resultError = resultPromise.catch((error: unknown) => error);

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'cleaning', progress: 52, cancellable: true },
    });
    await vi.advanceTimersByTimeAsync(dbSlimmingWorkerInactivityTimeoutMs(request.beforeBytes));
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit('exit', 1);

    expect(await resultError).toBeInstanceOf(DbSlimmingWorkerPreReplacementError);
  });

  it('fails closed when the utility process stalls after the commit boundary', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const request = createRequest();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );
    const resultError = resultPromise.catch((error: unknown) => error);

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'finalizing', progress: 96, cancellable: false },
    });
    child.emit('message', { type: 'commit-ready' });
    await vi.advanceTimersByTimeAsync(dbSlimmingWorkerInactivityTimeoutMs(request.beforeBytes));
    expect(child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);

    const error = await resultError;
    expect(error).toBeInstanceOf(DbSlimmingWorkerTerminationUnconfirmedError);
    if (!(error instanceof DbSlimmingWorkerTerminationUnconfirmedError)) {
      throw new Error('expected an unconfirmed termination error');
    }
    const releaseWriterLease = vi.fn();
    expect(
      deferReleaseUntilDbSlimmingWorkerTermination(error, releaseWriterLease),
    ).toBe(true);
    await Promise.resolve();
    expect(releaseWriterLease).not.toHaveBeenCalled();

    child.emit('exit', 1);
    await error.terminationConfirmed;
    expect(releaseWriterLease).toHaveBeenCalledTimes(1);
  });

  it('starts the utility process, forwards progress and waits for the final commit handshake', async () => {
    const child = new FakeUtilityProcess();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const onProgress = vi.fn();
    const request = createRequest();
    const outcome = {
      result: {
        id: request.id,
        ownerId: request.ownerId,
        status: 'failed' as const,
        finishedAt: 8,
        archiveAgeMonths: request.archiveAgeMonths,
        reason: 'cleanup-failed' as const,
        originalDatabaseRestored: true,
      },
      originalDatabaseReady: true,
    };

    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request,
        loadVectorExtension: vi.fn(() => true),
        log,
        onProgress,
      },
      () => child,
    );

    child.emit('message', { type: 'ready' });
    expect(child.posted[0]).toEqual({
      type: 'start',
      input: {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request,
        sqliteVecExtensionPath: 'C:\\native\\vec0.dll',
      },
    });

    child.emit('message', {
      type: 'progress',
      progress: { phase: 'compacting', progress: 70, cancellable: true },
    });
    child.emit('message', { type: 'log', level: 'info', message: 'phase', meta: { step: 1 } });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'finalizing', progress: 96, cancellable: false },
    });
    child.emit('message', { type: 'commit-ready' });

    expect(onProgress).toHaveBeenLastCalledWith({
      phase: 'finalizing',
      progress: 96,
      cancellable: false,
    });
    expect(child.posted.at(-1)).toEqual({ type: 'commit' });

    child.emit('message', { type: 'result', outcome });
    await expect(resultPromise).resolves.toEqual(outcome);
    expect(log.info).toHaveBeenCalledExactlyOnceWith('phase', { step: 1 });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('kills cancellable native work and resolves cancellation after the process exits', async () => {
    const child = new FakeUtilityProcess();
    const controller = new AbortController();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        signal: controller.signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'cleaning', progress: 52, cancellable: true },
    });
    controller.abort();
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit('exit', 0);

    await expect(resultPromise).rejects.toBeInstanceOf(DbSlimmingCancelledError);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('ignores an abort before the worker reports progress for a scheduled recovery', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-slimming-worker-'));
    try {
      const request = createRequest();
      const dbFilePath = path.join(userDataDir, 'owner.db');
      fs.writeFileSync(`${dbFilePath}.slimming-${request.id}.rollback`, 'original');
      const child = new FakeUtilityProcess();
      const controller = new AbortController();
      const resultPromise = runDbSlimmingMaintenanceInWorker(
        { userDataDir, dbFilePath, request, signal: controller.signal, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
        () => child,
      );

      child.emit('message', { type: 'ready' });
      controller.abort();
      child.emit('exit', 1);

      await expect(resultPromise).rejects.toBeInstanceOf(DbSlimmingWorkerPreReplacementError);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('holds the writer lease when cancellation cannot confirm termination', async () => {
    const child = new FakeUtilityProcess();
    child.kill.mockImplementation(() => {
      throw new Error('termination request failed');
    });
    const controller = new AbortController();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        signal: controller.signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );
    const resultError = resultPromise.catch((error: unknown) => error);

    child.emit('message', { type: 'ready' });
    controller.abort();

    const error = await resultError;
    expect(error).toBeInstanceOf(DbSlimmingWorkerTerminationUnconfirmedError);
    if (!(error instanceof DbSlimmingWorkerTerminationUnconfirmedError)) {
      throw new Error('expected an unconfirmed termination error');
    }
    const releaseWriterLease = vi.fn();
    expect(deferReleaseUntilDbSlimmingWorkerTermination(error, releaseWriterLease)).toBe(true);
    await Promise.resolve();
    expect(releaseWriterLease).not.toHaveBeenCalled();

    child.emit('exit', 1);
    await error.terminationConfirmed;
    expect(releaseWriterLease).toHaveBeenCalledTimes(1);
  });

  it('ignores cancellation after the replacement safety boundary', async () => {
    const child = new FakeUtilityProcess();
    const controller = new AbortController();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        signal: controller.signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'finalizing', progress: 96, cancellable: false },
    });
    child.emit('message', { type: 'commit-ready' });
    controller.abort();
    expect(child.kill).not.toHaveBeenCalled();

    const request = createRequest();
    const outcome = {
      result: {
        id: request.id,
        ownerId: request.ownerId,
        status: 'completed' as const,
        finishedAt: 8,
        archiveAgeMonths: request.archiveAgeMonths,
        deletedTaskCount: 4,
        archivedTaskCount: 5,
        messageCount: 6,
        beforeBytes: 8_192,
        afterBytes: 4_096,
        reclaimedBytes: 4_096,
        backupCreated: false,
      },
      originalDatabaseReady: true,
    };
    child.emit('message', { type: 'result', outcome });

    await expect(resultPromise).resolves.toEqual(outcome);
  });

  it('holds the writer lease when a process error does not confirm exit', async () => {
    vi.useFakeTimers();
    const child = new FakeUtilityProcess();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );
    const resultError = resultPromise.catch((error: unknown) => error);

    child.emit('message', { type: 'ready' });
    child.emit('error', new Error('ipc failed'));
    expect(child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DB_SLIMMING_WORKER_TERMINATION_TIMEOUT_MS);

    const error = await resultError;
    expect(error).toBeInstanceOf(DbSlimmingWorkerTerminationUnconfirmedError);
    if (!(error instanceof DbSlimmingWorkerTerminationUnconfirmedError)) {
      throw new Error('expected an unconfirmed termination error');
    }
    const releaseWriterLease = vi.fn();
    expect(deferReleaseUntilDbSlimmingWorkerTermination(error, releaseWriterLease)).toBe(true);
    await Promise.resolve();
    expect(releaseWriterLease).not.toHaveBeenCalled();

    child.emit('exit', 1);
    await error.terminationConfirmed;
    expect(releaseWriterLease).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a process startup failure before maintenance begins', async () => {
    const child = new FakeUtilityProcess();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );

    child.emit('error', new Error('bundle missing'));
    child.emit('exit', 1);

    await expect(resultPromise).rejects.toBeInstanceOf(DbSlimmingWorkerStartupError);
  });

  it('marks an unexpected exit as safely recoverable while only copies were touched', async () => {
    const child = new FakeUtilityProcess();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'copying', progress: 30, cancellable: true },
    });
    child.emit('exit', 1);

    await expect(resultPromise).rejects.toBeInstanceOf(DbSlimmingWorkerPreReplacementError);
  });

  it('does not claim the original is untouched after replacement begins', async () => {
    const child = new FakeUtilityProcess();
    const resultPromise = runDbSlimmingMaintenanceInWorker(
      {
        userDataDir: 'C:\\user-data',
        dbFilePath: 'C:\\user-data\\owner.db',
        request: createRequest(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      () => child,
    );

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'progress',
      progress: { phase: 'finalizing', progress: 96, cancellable: false },
    });
    child.emit('message', { type: 'commit-ready' });
    child.emit('exit', 1);

    await expect(resultPromise).rejects.not.toBeInstanceOf(DbSlimmingWorkerPreReplacementError);
  });

  it('rejects negative or non-integer aux reclaimable counts from the scan worker', async () => {
    const child = new FakeUtilityProcess();
    const scanPromise = runDbSlimmingScanInWorker(
      { dbFilePath: 'C:\\user-data\\owner.db', archivedBeforeMs: 1_000, includeActiveTasks: false },
      vi.fn(),
      () => child,
    );

    child.emit('message', { type: 'ready' });
    child.emit('message', {
      type: 'scan-result',
      row: {
        activeTaskCount: 0,
        deletedTaskCount: 0,
        archivedTaskCount: 0,
        messageCount: 0,
        estimatedMessageBytes: 0,
        auxReclaimableCount: -1,
        auxReclaimableBytes: 128,
      },
    });
    child.emit('exit', 0);

    await expect(scanPromise).rejects.toThrow('invalid database scan result');
  });
});
