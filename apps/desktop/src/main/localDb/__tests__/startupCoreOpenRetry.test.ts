import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  acquireLease: vi.fn(),
  runPolicy: vi.fn(async () => ({ ready: true, compatibility: null })),
  loadVec: vi.fn(() => ({ loaded: false, error: 'disabled' })),
  createDb: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../logger', () => ({ createLogger: () => h.log }));
vi.mock('../../logger.js', () => ({ createLogger: () => h.log }));
vi.mock('../betterSqliteFactory', () => ({ createBetterSqliteDatabase: h.createDb }));
vi.mock('../schemaMigrationLease', () => ({
  acquireSchemaStartupLease: h.acquireLease,
}));
vi.mock('../schemaStartupPolicy', () => ({
  runSchemaStartupPolicy: h.runPolicy,
}));
vi.mock('../sqliteVecLoader', () => ({
  configureSqliteVecExtPath: vi.fn(),
  loadSqliteVec: h.loadVec,
  resetSqliteVecState: vi.fn(),
}));
vi.mock('../modelDefaultsProfile', () => ({
  ownerDatabasePath: (userDataDir: string, ownerId: string) => path.join(userDataDir, `${ownerId}.db`),
  prepareModelDefaultsProfile: vi.fn(),
}));
vi.mock('../registerCjkSeg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registerCjkSeg')>()),
  ensureCjkFtsTempTriggersInstalled: vi.fn(),
}));
vi.mock('../staleAsyncAskUserReconcile', () => ({
  reconcileStaleAsyncAskUserRowsAtStartup: vi.fn(),
}));
vi.mock('../../workspace-migration/service.js', () => ({
  recoverWorkspaceMovesAtStartup: vi.fn(async () => undefined),
}));
vi.mock('../../session-import/titleRepair.js', () => ({
  repairImportedSessionTitlesAtStartup: vi.fn(),
}));

import { openOwnerDatabase, OwnerDatabaseError } from '../startupCore';

describe('startupCore transient open retry', () => {
  let tmpDir: string;
  let drizzleDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    h.createDb.mockReset();
    h.acquireLease.mockReset();
    vi.useFakeTimers();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-core-retry-'));
    drizzleDir = path.join(tmpDir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    h.createDb.mockImplementation((file: string) => new Database(file));
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function failFirstOpen(code: string) {
    const started = Promise.withResolvers<void>();
    h.createDb.mockImplementationOnce(() => {
      started.resolve();
      throw Object.assign(new Error('disk I/O error'), { code });
    });
    return started.promise;
  }

  it('retries a transient SQLITE_IOERR_READ while opening and succeeds without rerunning startup policy', async () => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const started = failFirstOpen('SQLITE_IOERR_READ');
    const pending = openOwnerDatabase({ userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir });
    const outcome = pending.then(
      opened => ({ opened, error: null }),
      (error: unknown) => ({ opened: null, error }),
    );
    await started;
    await vi.advanceTimersByTimeAsync(249);
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(h.runPolicy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = await outcome;
    expect(result.error).toBeNull();
    expect(h.createDb).toHaveBeenCalledTimes(2);
    expect(h.runPolicy).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(h.log.warn).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.retry', attempt: 1, sqliteCode: 'SQLITE_IOERR_READ', retryDelayMs: 250,
    }));
    expect(h.log.info).toHaveBeenCalledWith(JSON.stringify({ event: 'localDb.open.recovered', attempt: 2 }));
    expect(result.opened?.db.open).toBe(true);
    result.opened?.db.close();
  });

  it('stops after two retries and reports the final SQLite failure', async () => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const started = failFirstOpen('SQLITE_IOERR_SHMOPEN');
    const fail = () => {
      throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_SHMMAP' });
    };
    h.createDb.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const pending = openOwnerDatabase({ userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir });
    const outcome = pending.then(
      opened => ({ opened, error: null }),
      (error: unknown) => ({ opened: null, error }),
    );
    await started;
    await vi.advanceTimersByTimeAsync(999);
    expect(h.createDb).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = await outcome;
    expect(result.error).toBeInstanceOf(OwnerDatabaseError);
    expect((result.error as OwnerDatabaseError).code).toBe('MIGRATE_FAILED');
    expect((result.error as Error).message).toBe('disk I/O error');
    expect(h.createDb).toHaveBeenCalledTimes(3);
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.failed', attempt: 3, sqliteCode: 'SQLITE_IOERR_SHMMAP',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry a non-transient SQLITE_BUSY failure', async () => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const started = failFirstOpen('SQLITE_BUSY');
    await expect(openOwnerDatabase({
      userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir,
    })).rejects.toMatchObject({ code: 'MIGRATE_FAILED', message: 'disk I/O error' });
    await started;
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.failed', attempt: 1, sqliteCode: 'SQLITE_BUSY',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the retry if admission stops being current during backoff', async () => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const assertCurrent = vi.fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('HANDOVER_UNVERIFIED');
      });
    const started = failFirstOpen('SQLITE_IOERR_RDLOCK');
    const pending = openOwnerDatabase({
      userDataDir: tmpDir,
      ownerId: 'owner-1',
      isPackaged: false,
      drizzleDir,
      admission: { profile: fs.realpathSync(tmpDir), assertCurrent, release: vi.fn() },
    });
    const outcome = pending.then(
      opened => ({ opened, error: null }),
      (error: unknown) => ({ opened: null, error }),
    );
    await started;
    await vi.advanceTimersByTimeAsync(250);
    const result = await outcome;
    expect((result.error as OwnerDatabaseError).code).toBe('MIGRATE_FAILED');
    expect((result.error as Error).message).toBe('HANDOVER_UNVERIFIED');
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    expect(h.log.info).toHaveBeenCalledWith(JSON.stringify({ event: 'localDb.open.cancelled', attempt: 1 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['removed', 'replaced'])('stops if the database is %s during the first open', async change => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const dbPath = path.join(tmpDir, 'owner-1.db');
    new Database(dbPath).close();
    h.createDb.mockImplementationOnce(() => {
      fs.renameSync(dbPath, dbPath + '.moved');
      if (change === 'replaced') new Database(dbPath).close();
      throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_READ' });
    });
    const outcome = openOwnerDatabase({
      userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir,
    }).then(opened => opened.db.close(), (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(250);
    expect(await outcome).toMatchObject({ code: 'MIGRATE_FAILED', message: 'disk I/O error' });
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(change === 'replaced');
    expect(release).toHaveBeenCalled();
  });

  it('does not create a blank database if the original disappears during backoff', async () => {
    const release = vi.fn();
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });
    const dbPath = path.join(tmpDir, 'owner-1.db');
    new Database(dbPath).close();
    const started = failFirstOpen('SQLITE_IOERR_READ');
    const pending = openOwnerDatabase({ userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir });
    const outcome = pending.then(
      opened => ({ opened, error: null }),
      (error: unknown) => ({ opened: null, error }),
    );
    await started;
    fs.renameSync(dbPath, `${dbPath}.moved`);
    await vi.advanceTimersByTimeAsync(250);
    const result = await outcome;
    expect((result.error as OwnerDatabaseError).code).toBe('MIGRATE_FAILED');
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(release).toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.targetChanged', attempt: 1, sqliteCode: 'SQLITE_IOERR_READ',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });
});
