import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeSharedTasksBeforeAccountHandover } from '../../../device-link/sharedTaskAccountBoundary.js';
import { createMigratedSmokeDb } from '../../__tests__/dbWorkerTestUtils.js';
import * as schema from '../../schema.js';
import { createDbClient, type DbClient } from '../DbClient.js';
import { WorkerThreadTransport } from '../WorkerThreadTransport.js';
import { createDbClientForHandle } from '../createDbClientForHandle.js';
import { createLifecycleDbClientManager, runAccountBoundaryTeardownSteps } from '../lifecycleDbClient.js';
import { retainDbClient } from '../pendingOperations.js';

function barrier() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

function observe(promise: Promise<unknown>) {
  let settled = false;
  const mark = () => { settled = true; };
  void promise.then(mark, mark);
  return () => settled;
}

describe('file-backed database shutdown', () => {
  let dir: string;
  let dbPath: string;
  let drizzleDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-dispose-'));
    dbPath = path.join(dir, 'owner.db');
    drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    createMigratedSmokeDb(dbPath);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function workerOptions() {
    return { dbPath, drizzleDir, useInlineWorker: true, betterSqliteModulePath: require.resolve('better-sqlite3') };
  }

  function verifyReleasedDatabase(recoverWal = false) {
    const moved = dbPath + '.moved';
    fs.renameSync(dbPath, moved);
    if (recoverWal) fs.renameSync(moved, dbPath);
    const reopened = new Database(recoverWal ? dbPath : moved, { fileMustExist: true, readonly: true });
    try {
      expect(reopened.prepare('SELECT name FROM worker_smoke ORDER BY id').all()).toEqual([
        { name: 'alice' }, { name: 'retained' },
      ]);
    } finally {
      reopened.close();
      if (!recoverWal) fs.renameSync(moved, dbPath);
    }
  }

  function makeManager(createWorkerClient = vi.fn(async () => createDbClient(workerOptions()))) {
    let current: DbClient | undefined;
    const deps = {
      getCurrentDbPath: () => dbPath,
      closeMainDb: vi.fn(),
      quarantineMainDb: vi.fn(),
      createWorkerClient,
      createInprocClient: vi.fn(async () => { throw new Error('unexpected fallback'); }),
      setCurrentDbClient: (client: DbClient) => { current = client; },
      clearCurrentDbClient: (client?: DbClient) => { if (!client || current === client) current = undefined; },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const manager = createLifecycleDbClientManager(deps);
    return { manager, deps, createWorkerClient, current: () => current };
  }

  it('waits for retained writes and the same shutdown when logout and quit overlap', async () => {
    const { manager, current } = makeManager();
    await manager.ensure('owner-a', {});
    const client = current()!;
    const dispose = vi.spyOn(client, 'dispose');
    const release = retainDbClient(client);
    const first = manager.dispose('user-switch');
    const second = manager.dispose('quit');
    const quitFinished = observe(second);
    try {
      await nextTurn();
      expect(quitFinished()).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
      await client.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
      release();
      await second;
      verifyReleasedDatabase();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.allSettled([first, second]);
      await manager.dispose('test-end');
    }
  });

  it('opens one replacement worker only after closing the old handle for the same file', async () => {
    const opened = vi.fn(async () => createDbClient(workerOptions()));
    const { manager, current } = makeManager(opened);
    await manager.ensure('owner-a', {});
    const client = current()!;
    await client.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
    const release = retainDbClient(client);
    const first = manager.dispose('user-switch');
    opened.mockImplementationOnce(async () => {
      verifyReleasedDatabase();
      return createDbClient(workerOptions());
    });
    const second = manager.ensure('owner-a', {});
    const third = manager.ensure('owner-a', {});
    const secondSettled = observe(second);
    const thirdSettled = observe(third);
    try {
      await nextTurn();
      expect(opened).toHaveBeenCalledOnce();
      expect(secondSettled()).toBe(false);
      expect(thirdSettled()).toBe(false);
      release();
      await first;
      await expect(second).resolves.toMatchObject({ mode: 'worker' });
      await expect(third).resolves.toMatchObject({ mode: 'unchanged' });
      expect(opened).toHaveBeenCalledTimes(2);
      await expect(current()!.queryOne('SELECT count(*) AS n FROM worker_smoke')).resolves.toEqual({ n: 2 });
    } finally {
      release();
      await Promise.allSettled([first, second, third]);
      await manager.dispose('test-end');
    }
  });

  it.each(['transport', 'client', 'handle'] as const)('waits for both %s close callers before renaming the database', async (kind) => {
    const gate = barrier();
    let close: () => Promise<void>;
    if (kind === 'handle') {
      const db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      const client = createDbClientForHandle({
        db,
        drizzle: drizzle(db, { schema }),
        dispose: async () => { await gate.pending; db.close(); },
      });
      await client.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
      close = () => client.dispose();
    } else {
      const terminate = Worker.prototype.terminate;
      vi.spyOn(Worker.prototype, 'terminate').mockImplementation(async function (this: Worker) {
        await gate.pending;
        return terminate.call(this);
      });
      if (kind === 'transport') {
        const transport = new WorkerThreadTransport(workerOptions());
        await transport.send('exec', { sql: 'INSERT INTO worker_smoke (name) VALUES (?)', params: ['retained'] });
        close = () => transport.close();
      } else {
        const client = await createDbClient(workerOptions());
        await client.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
        close = () => client.dispose();
      }
    }
    const first = close();
    const second = close();
    const done = observe(second);
    try {
      await nextTurn();
      expect(done()).toBe(false);
      gate.release();
      await second;
      verifyReleasedDatabase();
      await first;
    } finally {
      gate.release();
      await Promise.allSettled([first, second]);
    }
  });

  it('reports a closeDb failure to both callers after releasing the worker', async () => {
    const transport = new WorkerThreadTransport(workerOptions());
    await transport.send('exec', { sql: 'INSERT INTO worker_smoke (name) VALUES (?)', params: ['retained'] });
    const error = new Error('closeDb failed');
    vi.spyOn(transport, 'send').mockRejectedValueOnce(error);
    const first = transport.close();
    const second = transport.close();
    try {
      const result = await Promise.allSettled([first, second]);
      expect(result).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
      verifyReleasedDatabase(true);
      await expect(transport.close()).rejects.toBe(error);
    } finally {
      await Promise.allSettled([first, second]);
    }
  });

  it('allows a later owner to connect after a reported close failure', async () => {
    const { manager, current, createWorkerClient } = makeManager();
    await manager.ensure('owner-a', {});
    const client = current()!;
    await client.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
    const close = client.dispose.bind(client);
    const error = new Error('close reported failure');
    const dispose = vi.spyOn(client, 'dispose').mockImplementation(async () => { await close(); throw error; });
    const first = manager.dispose('user-switch');
    const second = manager.dispose('quit');
    try {
      const result = await Promise.allSettled([first, second]);
      expect(result).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
      expect(dispose).toHaveBeenCalledOnce();
      verifyReleasedDatabase();
      await expect(manager.ensure('owner-b', {})).resolves.toMatchObject({ mode: 'worker' });
      expect(createWorkerClient).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.allSettled([first, second]);
      await manager.dispose('test-end');
    }
  });

  it('recovers corruption twice when only the first closeDb fails', async () => {
    const { manager, deps, createWorkerClient, current } = makeManager();
    const originalSend = WorkerThreadTransport.prototype.send;
    let failedOnce = false;
    vi.spyOn(WorkerThreadTransport.prototype, 'send').mockImplementation(function (
      this: WorkerThreadTransport,
      op: string,
      args?: unknown,
      transferList?: unknown[],
      preSend?: () => void,
    ) {
      if (op === 'closeDb' && !failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error('first closeDb failed'));
      }
      return originalSend.call(this, op, args, transferList, preSend);
    });
    try {
      await manager.ensure('owner-a', {});
      const firstClient = current()!;
      const corruption1 = Object.assign(new Error('corrupt-1'), { code: 'SQLITE_CORRUPT' });
      Object.defineProperty(firstClient, 'corruptionError', { value: corruption1 });

      await expect(manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
      expect(current()).toBeUndefined();
      expect(deps.log.warn).toHaveBeenCalledWith(
        '[DbClient] dispose during corruption recovery failed',
        { userId: 'owner-a', error: 'first closeDb failed' },
      );
      expect(deps.closeMainDb).toHaveBeenCalledTimes(1);

      await expect(manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
      const secondClient = current()!;
      expect(secondClient).not.toBe(firstClient);
      const corruption2 = Object.assign(new Error('corrupt-2'), { code: 'SQLITE_CORRUPT' });
      Object.defineProperty(secondClient, 'corruptionError', { value: corruption2 });

      await expect(manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
      expect(current()).toBeUndefined();
      expect(deps.closeMainDb).toHaveBeenCalledTimes(2);

      await expect(manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
      const thirdClient = current()!;
      expect(thirdClient).not.toBe(secondClient);
      expect(createWorkerClient).toHaveBeenCalledTimes(3);
      await expect(thirdClient.queryOne('SELECT count(*) AS n FROM worker_smoke')).resolves.toEqual({ n: 1 });
    } finally {
      await manager.dispose('test-end');
    }
  });

  it('waits for ensure user-switch disposal before prepareForEnsure returns and rechecks isCurrent', async () => {
    const { manager, deps, current } = makeManager();
    await manager.ensure('owner-a', {});
    const clientA = current()!;
    await clientA.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
    const release = retainDbClient(clientA);
    const switching = manager.ensure('owner-b', {});
    await nextTurn();
    let staleCurrent = true;
    const preparing = manager.prepareForEnsure('owner-b', true);
    const stalePreparing = manager.prepareForEnsure('owner-b', true, () => staleCurrent);
    const preparingDone = observe(preparing);
    const staleDone = observe(stalePreparing);
    try {
      await nextTurn();
      expect(preparingDone()).toBe(false);
      expect(staleDone()).toBe(false);
      expect(deps.closeMainDb).not.toHaveBeenCalled();

      staleCurrent = false;
      release();
      await expect(switching).resolves.toMatchObject({ mode: 'worker' });
      await expect(preparing).resolves.toBeUndefined();
      await expect(stalePreparing).resolves.toBeUndefined();
      expect(deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-b');
      expect(deps.quarantineMainDb).not.toHaveBeenCalled();
      expect(current()).not.toBe(clientA);
      await expect(current()!.queryOne('SELECT count(*) AS n FROM worker_smoke')).resolves.toEqual({ n: 2 });
    } finally {
      release();
      await Promise.allSettled([switching, preparing, stalePreparing]);
      await manager.dispose('test-end');
    }
  });

  it('completes account-switch cleanup when dispose or a flush throws and preserves closure blocking', async () => {
    async function runAccountSwitchTeardown(options: {
      manager: ReturnType<typeof makeManager>['manager'];
      events: string[];
      failFirstFlush?: Error;
      failFirstClosure?: Error;
    }) {
      const { events } = options;
      const blockingFailures: unknown[] = [];
      const reason = 'account-switch';
      let pass = 0;
      let flushTaskCount = 0;
      const runHandover = () => closeSharedTasksBeforeAccountHandover({
        closeSharedTasks: async () => {
          pass += 1;
          events.push(`closeSharedTasks:${pass}`);
          if (pass === 1 && options.failFirstClosure) throw options.failFirstClosure;
        },
        releaseOwnership: async () => {
          events.push(`releaseOwnership:${pass}`);
        },
        onClosureFailure: () => { events.push('markAborted'); },
        onReleaseFailure: () => { events.push('releaseFailure'); },
      });
      const makeSteps = (round: number) => [
        {
          label: 'flushPluginTaskLifecycle',
          run: async () => {
            flushTaskCount += 1;
            events.push(`flushTask:${round}`);
            if (flushTaskCount === 1 && options.failFirstFlush) throw options.failFirstFlush;
          },
        },
        { label: 'flushPluginUsageLifecycle', run: async () => { events.push(`flushUsage:${round}`); } },
        { label: 'flushSessionPiTurnUsage', run: async () => { events.push(`flushPiUsage:${round}`); } },
        {
          label: 'dispose lifecycle DB client',
          run: async () => {
            events.push(`dispose:${round}`);
            await options.manager.dispose(reason);
          },
        },
      ];
      try {
        try {
          await runHandover();
          await runAccountBoundaryTeardownSteps(makeSteps(1), blockingFailures, (label) => {
            events.push(`failed:${label}:1`);
          });
        } finally {
          events.push('releaseEndedSuppression');
        }
      } finally {
        events.push('releaseFence');
      }
      await runHandover();
      try {
        await runAccountBoundaryTeardownSteps(makeSteps(2), blockingFailures, (label) => {
          events.push(`failed:${label}:2`);
        });
      } finally {
        events.push('localDbCloseDb');
        events.push('resetRuntimeState');
      }
      if (blockingFailures.length > 0) {
        throw new AggregateError(blockingFailures, `account boundary teardown on ${reason} was incomplete`);
      }
      events.push('clearAbortMark');
    }

    const disposeFailure = new Error('closeDb rejected during switch');
    const originalSend = WorkerThreadTransport.prototype.send;
    let failedCloseOnce = false;
    const sendSpy = vi.spyOn(WorkerThreadTransport.prototype, 'send').mockImplementation(function (
      this: WorkerThreadTransport,
      op: string,
      args?: unknown,
      transferList?: unknown[],
      preSend?: () => void,
    ) {
      if (op === 'closeDb' && !failedCloseOnce) {
        failedCloseOnce = true;
        return Promise.reject(disposeFailure);
      }
      return originalSend.call(this, op, args, transferList, preSend);
    });
    const caseA = makeManager();
    await caseA.manager.ensure('owner-a', {});
    await caseA.current()!.exec('INSERT INTO worker_smoke (name) VALUES (?)', ['retained']);
    const eventsA: string[] = [];
    const caughtA = await runAccountSwitchTeardown({
      manager: caseA.manager,
      events: eventsA,
    }).catch((err: unknown) => err);
    sendSpy.mockRestore();
    expect(caughtA).toBeInstanceOf(AggregateError);
    expect((caughtA as AggregateError).errors).toEqual([disposeFailure]);
    expect(eventsA).toEqual([
      'closeSharedTasks:1',
      'releaseOwnership:1',
      'flushTask:1',
      'flushUsage:1',
      'flushPiUsage:1',
      'dispose:1',
      'failed:dispose lifecycle DB client:1',
      'releaseEndedSuppression',
      'releaseFence',
      'closeSharedTasks:2',
      'releaseOwnership:2',
      'flushTask:2',
      'flushUsage:2',
      'flushPiUsage:2',
      'dispose:2',
      'localDbCloseDb',
      'resetRuntimeState',
    ]);
    expect(caseA.current()).toBeUndefined();
    verifyReleasedDatabase(true);

    const flushFailure = new Error('flush task lifecycle failed');
    const caseB = makeManager();
    await caseB.manager.ensure('owner-a', {});
    const eventsB: string[] = [];
    const disposeSpyB = vi.spyOn(caseB.manager, 'dispose');
    const caughtB = await runAccountSwitchTeardown({
      manager: caseB.manager,
      events: eventsB,
      failFirstFlush: flushFailure,
    }).catch((err: unknown) => err);
    expect(caughtB).toBeInstanceOf(AggregateError);
    expect((caughtB as AggregateError).errors).toEqual([flushFailure]);
    expect(disposeSpyB).toHaveBeenCalledTimes(2);
    expect(eventsB).toEqual([
      'closeSharedTasks:1',
      'releaseOwnership:1',
      'flushTask:1',
      'failed:flushPluginTaskLifecycle:1',
      'flushUsage:1',
      'flushPiUsage:1',
      'dispose:1',
      'releaseEndedSuppression',
      'releaseFence',
      'closeSharedTasks:2',
      'releaseOwnership:2',
      'flushTask:2',
      'flushUsage:2',
      'flushPiUsage:2',
      'dispose:2',
      'localDbCloseDb',
      'resetRuntimeState',
    ]);
    expect(caseB.current()).toBeUndefined();
    verifyReleasedDatabase();

    const closureFailure = new Error('shared task closure failed');
    const caseC = makeManager();
    await caseC.manager.ensure('owner-a', {});
    const eventsC: string[] = [];
    const disposeSpyC = vi.spyOn(caseC.manager, 'dispose');
    await expect(runAccountSwitchTeardown({
      manager: caseC.manager,
      events: eventsC,
      failFirstClosure: closureFailure,
    })).rejects.toBe(closureFailure);
    expect(disposeSpyC).not.toHaveBeenCalled();
    expect(eventsC).toEqual([
      'closeSharedTasks:1',
      'markAborted',
      'releaseOwnership:1',
      'releaseEndedSuppression',
      'releaseFence',
    ]);
    await caseC.manager.dispose('test-end');
  });

  it('supports A-B-A switches, reopens after closeDb timeout, and rejects in-flight and queued RPCs on close', async () => {
    const { manager, current, createWorkerClient } = makeManager();
    let timeoutTransport: WorkerThreadTransport | undefined;
    let busyTransport: WorkerThreadTransport | undefined;
    try {
      await manager.ensure('owner-a', {});
      const firstA = current()!;
      await manager.dispose('switch-a-to-b');
      await manager.ensure('owner-b', {});
      const clientB = current()!;
      expect(clientB).not.toBe(firstA);
      await manager.dispose('switch-b-to-a');
      await manager.ensure('owner-a', {});
      const secondA = current()!;
      expect(secondA).not.toBe(firstA);
      expect(secondA).not.toBe(clientB);
      expect(createWorkerClient).toHaveBeenCalledTimes(3);
      await manager.dispose('aba-done');

      timeoutTransport = new WorkerThreadTransport(workerOptions());
      await timeoutTransport.send('exec', { sql: 'INSERT INTO worker_smoke (name) VALUES (?)', params: ['retained'] });
      (timeoutTransport as unknown as { opts: { rpcTimeoutMs?: number } }).opts.rpcTimeoutMs = 80;
      const rawWorker = (timeoutTransport as unknown as { worker: Worker }).worker;
      const origPostMessage = rawWorker.postMessage.bind(rawWorker);
      vi.spyOn(rawWorker, 'postMessage').mockImplementation((msg: unknown, ...rest: unknown[]) => {
        if (msg && typeof msg === 'object' && (msg as { op?: string }).op === 'closeDb') return;
        return (origPostMessage as (...args: unknown[]) => void)(msg, ...rest);
      });
      const timeoutResults = await Promise.allSettled([timeoutTransport.close(), timeoutTransport.close()]);
      expect(timeoutResults.every((r) => r.status === 'rejected')).toBe(true);
      expect(rawWorker.threadId).toBe(-1);
      verifyReleasedDatabase(true);

      busyTransport = new WorkerThreadTransport({ ...workerOptions(), maxInFlightRpcs: 1 });
      await busyTransport.send('queryOne', { sql: 'SELECT 1 AS n', params: [] });
      const busyWorker = (busyTransport as unknown as { worker: Worker }).worker;
      const origBusyPost = busyWorker.postMessage.bind(busyWorker);
      let blockedInFlight = false;
      vi.spyOn(busyWorker, 'postMessage').mockImplementation((msg: unknown, ...rest: unknown[]) => {
        if (!blockedInFlight && msg && typeof msg === 'object' && (msg as { op?: string }).op === 'query') {
          blockedInFlight = true;
          return;
        }
        return (origBusyPost as (...args: unknown[]) => void)(msg, ...rest);
      });
      const inFlight = busyTransport.send('query', { sql: 'SELECT 1', params: [] });
      const queued = busyTransport.send('query', { sql: 'SELECT 2', params: [] });
      const rpcResultsPromise = Promise.allSettled([inFlight, queued]);
      await nextTurn();
      await busyTransport.close();
      const rpcResults = await rpcResultsPromise;
      expect(rpcResults[0]).toMatchObject({ status: 'rejected', reason: { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' } });
      expect(rpcResults[1]).toMatchObject({ status: 'rejected', reason: { code: 'DB_TRANSPORT_NOT_SENT' } });
      verifyReleasedDatabase(true);
    } finally {
      await timeoutTransport?.close().catch(() => undefined);
      await busyTransport?.close().catch(() => undefined);
      await manager.dispose('test-end');
    }
  });
});
