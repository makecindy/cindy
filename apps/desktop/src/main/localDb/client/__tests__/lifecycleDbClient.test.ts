import { describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../DbClient.js';
import { retainDbClient } from '../pendingOperations.js';
import {
  createLifecycleDbClientManager,
  type LifecycleDbClientLog,
} from '../lifecycleDbClient.js';

describe('lifecycle DbClient manager', () => {
  it.each(['worker', 'inproc-fallback'])('keeps the outgoing %s database open until all paid operations settle', async mode => {
    const worker = makeClient('worker');
    const fallback = makeClient('fallback');
    if (mode === 'inproc-fallback') worker.query.mockRejectedValueOnce(new Error('worker unavailable'));
    const clearCurrent = vi.fn();
    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(), getCurrentDbPath: () => '/tmp/owner-a.db',
      createWorkerClient: vi.fn(async () => worker),
      createInprocClient: vi.fn(async () => fallback),
      setCurrentDbClient: vi.fn(),
      clearCurrentDbClient: clearCurrent,
      log: makeLog(),
    });
    await manager.ensure('owner-a', {});
    const client = mode === 'worker' ? worker : fallback;
    const first = retainDbClient(client);
    const second = retainDbClient(client);
    const disposing = manager.dispose('user-switch');
    expect(clearCurrent).toHaveBeenCalledWith(client);
    await Promise.resolve();
    expect(client.dispose).not.toHaveBeenCalled();
    first();
    first();
    await Promise.resolve();
    expect(client.dispose).not.toHaveBeenCalled();
    second();
    await disposing;
    expect(client.dispose).toHaveBeenCalledOnce();
  });

  it('keeps main db active and installs inproc fallback when worker smoke fails', async () => {
    const worker = makeClient('worker');
    const fallback = makeClient('fallback');
    worker.query.mockRejectedValueOnce(new Error('missing worker bundle'));
    const log = makeLog();
    const setCurrent = vi.fn();

    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(), getCurrentDbPath: () => 'C:/Users/test/xdt-maker.db',
      createWorkerClient: vi.fn(async () => worker),
      createInprocClient: vi.fn(async () => fallback),
      setCurrentDbClient: setCurrent,
      clearCurrentDbClient: vi.fn(),
      log,
    });

    const result = await manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    });

    expect(result).toEqual({
      mode: 'inproc-fallback',
      shouldReleaseMainDb: false,
    });
    expect(worker.dispose).toHaveBeenCalledTimes(1);
    expect(setCurrent).toHaveBeenCalledWith(fallback, 'user-1');
    expect(log.error).toHaveBeenCalledWith(
      '[DbClient] worker smoke failed; main localDb path remains active',
      expect.objectContaining({ userId: 'user-1' }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      '[DbClient] inproc fallback active after worker takeover failed',
      expect.objectContaining({ userId: 'user-1' }),
    );
  });

  it('releases main db only after worker smoke succeeds', async () => {
    const worker = makeClient('worker');
    worker.query.mockResolvedValueOnce([{ c: 7 }]);
    const setCurrent = vi.fn();

    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(), getCurrentDbPath: () => 'C:/Users/test/xdt-maker.db',
      createWorkerClient: vi.fn(async () => worker),
      createInprocClient: vi.fn(),
      setCurrentDbClient: setCurrent,
      clearCurrentDbClient: vi.fn(),
      log: makeLog(),
    });

    const result = await manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    });

    expect(result).toEqual({
      mode: 'worker',
      shouldReleaseMainDb: true,
    });
    expect(setCurrent).toHaveBeenCalledWith(worker, 'user-1');
  });

  it('releases a reopened main db when a worker client re-enters for the same user', async () => {
    const worker = makeClient('worker');
    worker.query.mockResolvedValueOnce([{ c: 7 }]);
    const createWorkerClient = vi.fn(async () => worker);

    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(), getCurrentDbPath: () => 'C:/Users/test/xdt-maker.db',
      createWorkerClient,
      createInprocClient: vi.fn(),
      setCurrentDbClient: vi.fn(),
      clearCurrentDbClient: vi.fn(),
      log: makeLog(),
    });

    await expect(manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    })).resolves.toEqual({
      mode: 'worker',
      shouldReleaseMainDb: true,
    });
    await expect(manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    })).resolves.toEqual({
      mode: 'unchanged',
      shouldReleaseMainDb: true,
    });
    expect(createWorkerClient).toHaveBeenCalledTimes(1);
  });

  it('keeps main db active when an inproc fallback re-enters for the same user', async () => {
    const worker = makeClient('worker');
    const fallback = makeClient('fallback');
    worker.query.mockRejectedValueOnce(new Error('missing worker bundle'));
    const createWorkerClient = vi.fn(async () => worker);

    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(), getCurrentDbPath: () => 'C:/Users/test/xdt-maker.db',
      createWorkerClient,
      createInprocClient: vi.fn(async () => fallback),
      setCurrentDbClient: vi.fn(),
      clearCurrentDbClient: vi.fn(),
      log: makeLog(),
    });

    await expect(manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    })).resolves.toEqual({
      mode: 'inproc-fallback',
      shouldReleaseMainDb: false,
    });
    await expect(manager.ensure('user-1', {
      drizzleDir: 'C:/repo/apps/desktop/drizzle',
    })).resolves.toEqual({
      mode: 'unchanged',
      shouldReleaseMainDb: false,
    });
    expect(createWorkerClient).toHaveBeenCalledTimes(1);
  });
  it('requires explicit recovery for a corrupt client and ignores retired callbacks', async () => {
    const clients = [makeClient('a'), makeClient('retry'), makeClient('b')];
    const callbacks: Array<() => void> = [];
    const report = vi.fn();
    const quarantine = vi.fn();
    let index = 0;
    const manager = createLifecycleDbClientManager({
      quarantineMainDb: quarantine,
      closeMainDb: vi.fn(), getCurrentDbPath: () => 'synthetic.db',
      createWorkerClient: vi.fn(async (options) => {
        callbacks.push(() => options.onCorruption?.(Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' })));
        return clients[index++];
      }),
      createInprocClient: vi.fn(), setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(), log: makeLog(),
    });
    await manager.ensure('owner-a', { onCorruption: report });
    callbacks[0]();
    expect(quarantine).toHaveBeenCalledWith('owner-a', expect.objectContaining({ code: 'SQLITE_CORRUPT' }));
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'SQLITE_CORRUPT' }));
    const currentGenerationReport = vi.fn();
    await manager.ensure('owner-a', { onCorruption: currentGenerationReport });
    report.mockClear();
    callbacks[0]();
    expect(report).not.toHaveBeenCalled();
    expect(currentGenerationReport).toHaveBeenCalledOnce();
    Object.defineProperty(clients[0], 'corruptionError', { value: new Error('corrupt') });
    await expect(manager.ensure('owner-a', {})).rejects.toThrow('corrupt');
    await manager.prepareForEnsure('owner-a', true);
    await manager.ensure('owner-a', {});
    expect(clients[0].dispose).toHaveBeenCalledOnce();
    report.mockClear();
    quarantine.mockClear();
    callbacks[0]();
    expect(quarantine).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    await manager.ensure('owner-b', {});
    callbacks[1]();
    expect(quarantine).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    await manager.dispose('test-end');
  });
  it('preserves quarantine when native closure fails and does not close a new owner during retained work', async () => {
    const worker = makeClient('corrupt');
    const corruption = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    const closeMainDb = vi.fn(() => { throw new Error('native close failed'); });
    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      getCurrentDbPath: () => 'synthetic.db', closeMainDb,
      createWorkerClient: async () => worker, createInprocClient: vi.fn(),
      setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(), log: makeLog(),
    });
    await manager.ensure('owner-a', {});
    Object.defineProperty(worker, 'corruptionError', { value: corruption });
    await expect(manager.prepareForEnsure('owner-a', true)).rejects.toThrow('native close failed');
    await expect(manager.ensure('owner-a', {})).rejects.toBe(corruption);
    const release = retainDbClient(worker);
    const recovering = manager.prepareForEnsure('owner-a', true);
    const outgoing = manager.dispose('owner-switch');
    release();
    await Promise.all([recovering, outgoing]);
    expect(closeMainDb).toHaveBeenCalledOnce();
  });

  it('leaves the quarantined handle untouched when recovery becomes stale while work is retained', async () => {
    const worker = makeClient('corrupt');
    const closeMainDb = vi.fn();
    const manager = createLifecycleDbClientManager({
      quarantineMainDb: vi.fn(),
      getCurrentDbPath: () => 'synthetic.db', closeMainDb,
      createWorkerClient: async () => worker, createInprocClient: vi.fn(),
      setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(), log: makeLog(),
    });
    await manager.ensure('owner-a', {});
    const corruption = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    Object.defineProperty(worker, 'corruptionError', { value: corruption });
    const release = retainDbClient(worker);
    let current = true;
    const recovering = manager.prepareForEnsure('owner-a', true, () => current);
    current = false;
    release();
    await recovering;
    expect(closeMainDb).not.toHaveBeenCalled();
    expect(worker.dispose).not.toHaveBeenCalled();
    await expect(manager.ensure('owner-a', {})).rejects.toBe(corruption);
    await manager.dispose('test-end');
  });

  function createRecoveryFixture() {
    const worker = makeClient('corrupt');
    const replacement = makeClient('replacement');
    const corruption = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    const deps = {
      quarantineMainDb: vi.fn(),
      closeMainDb: vi.fn(),
      getCurrentDbPath: () => 'synthetic.db',
      createWorkerClient: vi.fn().mockResolvedValueOnce(worker).mockResolvedValue(replacement),
      createInprocClient: vi.fn(),
      setCurrentDbClient: vi.fn(),
      clearCurrentDbClient: vi.fn(),
      log: makeLog(),
    };
    const manager = createLifecycleDbClientManager(deps);
    async function start() {
      await manager.ensure('owner-a', {});
      Object.defineProperty(worker, 'corruptionError', { value: corruption });
    }
    return { worker, replacement, corruption, deps, manager, start };
  }

  it('closes and replaces a corrupt client even when its disposal fails', async () => {
    const { worker, replacement, deps, manager, start } = createRecoveryFixture();
    await start();
    worker.dispose.mockRejectedValueOnce(new Error('worker disconnected'));
    await expect(manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(deps.log.warn).toHaveBeenCalledWith(
      '[DbClient] dispose during corruption recovery failed',
      { userId: 'owner-a', error: 'Error (UNKNOWN)' },
    );
    expect(deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');
    expect(deps.clearCurrentDbClient).toHaveBeenCalledExactlyOnceWith(worker);
    await expect(manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
    expect(deps.setCurrentDbClient).toHaveBeenLastCalledWith(replacement, 'owner-a');
  });

  it.each<readonly [string, () => unknown, string]>([
    [
      'outer message and path-valued code',
      () =>
        Object.assign(
          new Error('failed closing /srv/fixture-private/temp.sqlite for owner-a'),
          { code: '/srv/fixture-private/temp.sqlite' },
        ),
      'Error (UNKNOWN)',
    ],
    [
      'windows backslash uppercase path and fake SQLITE prefix in code',
      () =>
        Object.assign(
          new Error('C:\\USERS\\OWNER-A\\APPDATA\\LOCAL\\CINDY\\XDT-MAKER.DB'),
          { code: 'SQLITE_C:\\Users\\owner-a\\xdt-maker.db', name: 'C:/Users/owner-a/xdt-maker.db' },
        ),
      'Error (UNKNOWN)',
    ],
    [
      'long truncated outer text and nested cause with paths and inner EBUSY',
      () => {
        const inner = Object.assign(
          new Error('C:\\Users\\owner-a\\cindy.db and /users/owner-a/cindy.db'),
          { code: 'EBUSY' },
        );
        const middle = Object.assign(
          new Error(`${'x'.repeat(1200)}/srv/fixture-private/temp.sqlite`),
          { code: 'SQLITE_owner-a', cause: inner },
        );
        return new Error(`${'y'.repeat(1200)}C:\\Users\\OWNER-A\\cindy.db`, { cause: middle });
      },
      'Error (EBUSY)',
    ],
    [
      'AggregateError members with paths and deduplicated whitelisted codes',
      () =>
        new AggregateError(
          [
            Object.assign(new Error('/Users/owner-a/cindy.db'), { code: 'EPIPE' }),
            Object.assign(new Error('C:\\Users\\OWNER-A\\cindy.sqlite'), { code: 'SQLITE_BUSY' }),
            Object.assign(new Error('/srv/fixture-private/temp.sqlite'), { code: 'EPIPE' }),
          ],
          'aggregate C:\\Users\\owner-a\\cindy.db',
        ),
      'AggregateError (EPIPE, SQLITE_BUSY)',
    ],
    [
      'AggregateError capped at five unique whitelisted codes',
      () =>
        new AggregateError(
          ['EBUSY', 'EPIPE', 'EIO', 'ENOENT', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'EACCES'].map(
            code => Object.assign(new Error('/srv/fixture-private/temp.sqlite'), { code }),
          ),
          'many codes',
        ),
      'AggregateError (EBUSY, EPIPE, EIO, ENOENT, SQLITE_BUSY)',
    ],
    [
      'raw string path non-Error value',
      () => '/srv/fixture-private/temp.sqlite',
      'non-Error (UNKNOWN)',
    ],
    [
      'plain object non-Error with whitelisted code and path message',
      () => ({ code: 'EBUSY', message: 'C:\\Users\\owner-a\\cindy.db' }),
      'non-Error (EBUSY)',
    ],
  ])(
    'sanitizes recovery disposal error to fixed category and whitelisted codes for %s',
    async (_label, makeError, expectedError) => {
      const { worker, replacement, deps, manager, start } = createRecoveryFixture();
      await start();
      worker.dispose.mockRejectedValueOnce(makeError());
      await expect(manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
      const warnCalls = vi.mocked(deps.log.warn).mock.calls;
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]?.[0]).toBe('[DbClient] dispose during corruption recovery failed');
      const meta = warnCalls[0]?.[1] as { userId: string; error: string };
      expect(Object.keys(meta).sort()).toEqual(['error', 'userId']);
      expect(meta.userId).toBe('owner-a');
      expect(meta.error).toBe(expectedError);
      expect(meta.error.toLowerCase()).not.toContain('owner-a');
      expect(meta.error.toLowerCase()).not.toContain('.sqlite');
      expect(meta.error.toLowerCase()).not.toContain('.db');
      expect(meta.error).not.toMatch(/[\\/]/);
      expect(deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');
      expect(deps.clearCurrentDbClient).toHaveBeenCalledExactlyOnceWith(worker);
      await expect(manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
      expect(deps.setCurrentDbClient).toHaveBeenLastCalledWith(replacement, 'owner-a');
    },
  );

  it('keeps reading readable causes and completes recovery when error getters, cycles, or logger throw', async () => {
    const throwingOuter = new Error('/srv/fixture-private/temp.sqlite');
    Object.defineProperty(throwingOuter, 'name', { get() { throw new Error('name boom'); } });
    Object.defineProperty(throwingOuter, 'code', { get() { throw new Error('code boom'); } });
    Object.defineProperty(throwingOuter, 'errno', { get() { throw new Error('errno boom'); } });
    Object.defineProperty(throwingOuter, 'cause', {
      value: Object.assign(new Error('inner /srv/fixture-private/temp.sqlite'), { code: 'EBUSY' }),
    });

    const fixtureA = createRecoveryFixture();
    await fixtureA.start();
    fixtureA.worker.dispose.mockRejectedValueOnce(throwingOuter);
    await expect(fixtureA.manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(fixtureA.deps.log.warn).toHaveBeenCalledWith(
      '[DbClient] dispose during corruption recovery failed',
      { userId: 'owner-a', error: 'Error (EBUSY)' },
    );
    expect(fixtureA.deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');
    expect(fixtureA.deps.clearCurrentDbClient).toHaveBeenCalledExactlyOnceWith(fixtureA.worker);

    const throwingAggErrors: unknown[] = [];
    Object.defineProperty(throwingAggErrors, 0, {
      enumerable: true,
      get() { throw new Error('item boom'); },
    });
    throwingAggErrors[1] = Object.assign(new Error('member'), { code: 'SQLITE_BUSY' });
    const throwingAgg = new AggregateError([], 'agg');
    Object.defineProperty(throwingAgg, 'cause', { get() { throw new Error('cause boom'); } });
    Object.defineProperty(throwingAgg, 'errors', { value: throwingAggErrors });

    const fixtureB = createRecoveryFixture();
    await fixtureB.start();
    fixtureB.worker.dispose.mockRejectedValueOnce(throwingAgg);
    await expect(fixtureB.manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(fixtureB.deps.log.warn).toHaveBeenCalledWith(
      '[DbClient] dispose during corruption recovery failed',
      { userId: 'owner-a', error: 'AggregateError (SQLITE_BUSY)' },
    );
    expect(fixtureB.deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');

    const cyclicA: Record<string, unknown> = { code: 'EPIPE' };
    const cyclicB: Record<string, unknown> = { cause: cyclicA };
    cyclicA.cause = cyclicB;
    const fixtureC = createRecoveryFixture();
    await fixtureC.start();
    fixtureC.worker.dispose.mockRejectedValueOnce(cyclicA);
    await expect(fixtureC.manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(fixtureC.deps.log.warn).toHaveBeenCalledWith(
      '[DbClient] dispose during corruption recovery failed',
      { userId: 'owner-a', error: 'non-Error (EPIPE)' },
    );

    const fixtureD = createRecoveryFixture();
    await fixtureD.start();
    const hostileProxy = new Proxy(
      {},
      {
        get() { throw new Error('proxy get boom'); },
        getPrototypeOf() { throw new Error('proxy proto boom'); },
      },
    );
    fixtureD.worker.dispose.mockRejectedValueOnce(hostileProxy);
    await expect(fixtureD.manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(fixtureD.deps.log.warn).toHaveBeenCalledWith(
      '[DbClient] dispose during corruption recovery failed',
      { userId: 'owner-a', error: 'Error (UNKNOWN)' },
    );
    expect(fixtureD.deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');

    const fixtureE = createRecoveryFixture();
    await fixtureE.start();
    fixtureE.worker.dispose.mockRejectedValueOnce(new Error('worker disconnected'));
    vi.mocked(fixtureE.deps.log.warn).mockImplementationOnce(() => {
      throw new Error('logger failed');
    });
    await expect(fixtureE.manager.prepareForEnsure('owner-a', true)).resolves.toBeUndefined();
    expect(fixtureE.deps.closeMainDb).toHaveBeenCalledExactlyOnceWith('owner-a');
    expect(fixtureE.deps.clearCurrentDbClient).toHaveBeenCalledExactlyOnceWith(fixtureE.worker);
    await expect(fixtureE.manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
    expect(fixtureE.deps.setCurrentDbClient).toHaveBeenLastCalledWith(
      fixtureE.replacement,
      'owner-a',
    );
  });

  it('still propagates native close failure and retains quarantine when recovery disposal logger throws', async () => {
    const { worker, corruption, deps, manager, start } = createRecoveryFixture();
    await start();
    const closeError = new Error('native close failed');
    worker.dispose.mockRejectedValueOnce(new Error('worker disconnected'));
    vi.mocked(deps.log.warn).mockImplementationOnce(() => {
      throw new Error('logger failed');
    });
    deps.closeMainDb.mockImplementation(() => { throw closeError; });
    await expect(manager.prepareForEnsure('owner-a', true)).rejects.toBe(closeError);
    expect(deps.clearCurrentDbClient).not.toHaveBeenCalled();
    await expect(manager.ensure('owner-a', {})).rejects.toBe(corruption);
  });

  it('throttles repeated recovery disposal warnings per manager for 60s without skipping recovery', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
      const first = makeClient('corrupt-1');
      const second = makeClient('corrupt-2');
      const third = makeClient('corrupt-3');
      const fourth = makeClient('healthy-4');
      const corruption = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
      const deps = {
        quarantineMainDb: vi.fn(),
        closeMainDb: vi.fn(),
        getCurrentDbPath: () => 'synthetic.db',
        createWorkerClient: vi
          .fn()
          .mockResolvedValueOnce(first)
          .mockResolvedValueOnce(second)
          .mockResolvedValueOnce(third)
          .mockResolvedValue(fourth),
        createInprocClient: vi.fn(),
        setCurrentDbClient: vi.fn(),
        clearCurrentDbClient: vi.fn(),
        log: makeLog(),
      };
      const manager = createLifecycleDbClientManager(deps);

      await manager.ensure('owner-a', {});
      Object.defineProperty(first, 'corruptionError', { value: corruption });
      first.dispose.mockRejectedValueOnce(Object.assign(new Error('first'), { code: 'EBUSY' }));
      await manager.prepareForEnsure('owner-a', true);
      expect(deps.log.warn).toHaveBeenCalledTimes(1);
      expect(deps.log.warn).toHaveBeenLastCalledWith(
        '[DbClient] dispose during corruption recovery failed',
        { userId: 'owner-a', error: 'Error (EBUSY)' },
      );

      await manager.ensure('owner-a', {});
      Object.defineProperty(second, 'corruptionError', { value: corruption });
      second.dispose.mockRejectedValueOnce(Object.assign(new Error('second'), { code: 'EPIPE' }));
      vi.advanceTimersByTime(59_999);
      await manager.prepareForEnsure('owner-a', true);
      expect(deps.log.warn).toHaveBeenCalledTimes(1);
      expect(deps.closeMainDb).toHaveBeenCalledTimes(2);
      expect(deps.clearCurrentDbClient).toHaveBeenCalledTimes(2);

      const otherFixture = createRecoveryFixture();
      await otherFixture.start();
      otherFixture.worker.dispose.mockRejectedValueOnce(
        Object.assign(new Error('other'), { code: 'EIO' }),
      );
      await otherFixture.manager.prepareForEnsure('owner-a', true);
      expect(otherFixture.deps.log.warn).toHaveBeenCalledTimes(1);
      expect(otherFixture.deps.log.warn).toHaveBeenLastCalledWith(
        '[DbClient] dispose during corruption recovery failed',
        { userId: 'owner-a', error: 'Error (EIO)' },
      );

      await manager.ensure('owner-a', {});
      Object.defineProperty(third, 'corruptionError', { value: corruption });
      third.dispose.mockRejectedValueOnce(
        Object.assign(new Error('third'), { code: 'SQLITE_BUSY' }),
      );
      vi.advanceTimersByTime(1);
      await manager.prepareForEnsure('owner-a', true);
      expect(deps.log.warn).toHaveBeenCalledTimes(2);
      expect(deps.log.warn).toHaveBeenLastCalledWith(
        '[DbClient] dispose during corruption recovery failed',
        { userId: 'owner-a', error: 'Error (SQLITE_BUSY)' },
      );
      expect(deps.closeMainDb).toHaveBeenCalledTimes(3);
      expect(deps.clearCurrentDbClient).toHaveBeenCalledTimes(3);
      await expect(manager.ensure('owner-a', {})).resolves.toMatchObject({ mode: 'worker' });
      expect(deps.setCurrentDbClient).toHaveBeenLastCalledWith(fourth, 'owner-a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates native close failure and retains quarantine after disposal fails', async () => {
    const { worker, corruption, deps, manager, start } = createRecoveryFixture();
    await start();
    const closeError = new Error('native close failed');
    worker.dispose.mockRejectedValueOnce(new Error('worker disconnected'));
    deps.closeMainDb.mockImplementation(() => { throw closeError; });
    await expect(manager.prepareForEnsure('owner-a', true)).rejects.toBe(closeError);
    expect(deps.clearCurrentDbClient).not.toHaveBeenCalled();
    await expect(manager.ensure('owner-a', {})).rejects.toBe(corruption);
  });

  it.each(['switch', 'dispose', 'stale'])('ignores failed recovery disposal after %s', async action => {
    const { worker, replacement, deps, manager, start } = createRecoveryFixture();
    await start();
    let current = true;
    let rejectDisposal!: (error: Error) => void;
    worker.dispose.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectDisposal = reject; }));
    const recovering = manager.prepareForEnsure('owner-a', true, () => current);
    await vi.waitFor(() => expect(worker.dispose).toHaveBeenCalledOnce());
    if (action === 'switch') await manager.ensure('owner-b', {});
    if (action === 'dispose') await manager.dispose('test');
    if (action === 'stale') current = false;
    const clears = deps.clearCurrentDbClient.mock.calls.length;
    rejectDisposal(new Error('worker disconnected'));
    await expect(recovering).resolves.toBeUndefined();
    expect(deps.closeMainDb).not.toHaveBeenCalled();
    expect(deps.clearCurrentDbClient).toHaveBeenCalledTimes(clears);
    if (action === 'switch') {
      expect(deps.setCurrentDbClient).toHaveBeenLastCalledWith(replacement, 'owner-b');
      await expect(manager.ensure('owner-b', {})).resolves.toMatchObject({ mode: 'unchanged' });
    }
  });

  it('quarantines before reporting corruption and waits for retained work before closing', async () => {
    const { worker, corruption, deps, manager, start } = createRecoveryFixture();
    await start();
    const release = retainDbClient(worker);
    await expect(manager.prepareForEnsure('owner-a', false)).rejects.toBe(corruption);
    expect(deps.quarantineMainDb).toHaveBeenCalledExactlyOnceWith('owner-a', corruption);
    const recovering = manager.prepareForEnsure('owner-a', true);
    await Promise.resolve();
    expect(worker.dispose).not.toHaveBeenCalled();
    expect(deps.closeMainDb).not.toHaveBeenCalled();
    worker.dispose.mockRejectedValueOnce(new Error('worker disconnected'));
    release();
    await recovering;
    expect(worker.dispose).toHaveBeenCalledBefore(deps.closeMainDb);
    expect(deps.closeMainDb).toHaveBeenCalledBefore(deps.clearCurrentDbClient);
  });

  it('never retries a corrupt worker through the inproc fallback', async () => {
    const worker = makeClient('corrupt');
    const corruption = Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' });
    Object.defineProperty(worker, 'corruptionError', { value: corruption });
    worker.query.mockRejectedValue(corruption);
    const fallback = vi.fn();
    const report = vi.fn();
    const manager = createLifecycleDbClientManager({ quarantineMainDb: vi.fn(), closeMainDb: vi.fn(), getCurrentDbPath: () => 'synthetic.db',
      createWorkerClient: vi.fn(async () => worker), createInprocClient: fallback,
      setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(), log: makeLog() });
    await expect(manager.ensure('owner-a', { onCorruption: report })).rejects.toMatchObject({ code: 'SQLITE_CORRUPT' });
    expect(report).toHaveBeenCalledWith(corruption);
    expect(fallback).not.toHaveBeenCalled();
    expect(worker.dispose).not.toHaveBeenCalled();
    await expect(manager.ensure('owner-a', {})).rejects.toMatchObject({ code: 'SQLITE_CORRUPT' });
    await manager.dispose('test-end');
    expect(worker.dispose).toHaveBeenCalledOnce();
  });

});

function makeClient(label: string): DbClient & {
  query: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  return {
    query: vi.fn(async () => [{ label }]),
    queryOne: vi.fn(),
    exec: vi.fn(),
    tx: vi.fn(),
    drizzle: {} as DbClient['drizzle'],
    vecAvailable: false,
    dispose: vi.fn(),
  } as DbClient & {
    query: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
}

function makeLog(): LifecycleDbClientLog {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}
