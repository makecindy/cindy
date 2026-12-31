import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  acquireLease: vi.fn(),
  runPolicy: vi.fn<typeof import('../schemaStartupPolicy').runSchemaStartupPolicy>(
    async () => ({ ready: true, compatibility: null }),
  ),
  loadVec: vi.fn<typeof import('../sqliteVecLoader').loadSqliteVec>(() => ({ loaded: false, error: 'disabled' })),
  createDb: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../logger', () => ({ createLogger: () => h.log }));
vi.mock('../../logger.js', () => ({ createLogger: () => h.log }));
vi.mock('../betterSqliteFactory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../betterSqliteFactory')>()),
  createBetterSqliteDatabase: h.createDb,
}));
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
import { readSchemaVersion } from '../migrationRunner';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  function allowOpen() {
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release: vi.fn() },
    });
    return { userDataDir: tmpDir, ownerId: 'owner-1', isPackaged: false, drizzleDir };
  }

  function failFirstPragma() {
    h.createDb.mockImplementationOnce((file: string) => {
      const db = new Database(file);
      vi.spyOn(db, 'pragma').mockImplementationOnce(() => {
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_LOCK' });
      });
      return db;
    });
  }

  it('retries a first WAL pragma failure on the database just created', async () => {
    failFirstPragma();
    const outcome = openOwnerDatabase(allowOpen()).then(
      opened => { opened.db.close(); return opened.dbPath; },
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(await outcome).toBe(path.join(tmpDir, 'owner-1.db'));
    expect(h.createDb).toHaveBeenCalledTimes(2);
    expect(h.runPolicy).toHaveBeenCalledOnce();
    expect(h.log.info).toHaveBeenCalledWith(JSON.stringify({ event: 'localDb.open.recovered', attempt: 2 }));
  });

  it('rejects an external file created after the missing sample before opening SQLite', async () => {
    const options = allowOpen();
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const stat = fs.statSync;
    let injected = false;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const target = stat(file, options);
      if (file === dbPath && options?.bigint && !injected) {
        injected = true;
        expect(target).toBeUndefined();
        new Database(dbPath).close();
      }
      return target;
    });

    await expect(openOwnerDatabase(options).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED',
    });
    expect(h.createDb).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(h.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
  });

  it('resamples after the first stat fails before creating the database', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const stat = fs.statSync;
    let samples = 0;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (file === dbPath && options?.bigint && ++samples === 1) {
        throw Object.assign(new Error('stat I/O error'), { code: 'EIO' });
      }
      return stat(file, options);
    });
    const open = vi.spyOn(fs, 'openSync');
    const outcome = openOwnerDatabase(allowOpen()).then(
      opened => { opened.db.close(); return opened.dbPath; },
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(249);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe(dbPath);
    const createFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    expect(open.mock.calls.filter(([file, flags]) => file === dbPath && flags === createFlags)).toHaveLength(1);
    expect(h.createDb).toHaveBeenCalledExactlyOnceWith(dbPath, { fileMustExist: true });
    expect(h.runPolicy).toHaveBeenCalledOnce();
  });

  it.each([['EACCES', 1], ['EIO', 3]])('fails closed when startup stat reports %s', async (code, attempts) => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const stat = fs.statSync;
    let samples = 0;
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (file === dbPath && options?.bigint) {
        samples++;
        throw Object.assign(new Error('stat failed'), { code });
      }
      return stat(file, options);
    });
    const outcome = openOwnerDatabase(allowOpen()).then(
      opened => opened.db.close(),
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toMatchObject({ code: 'MIGRATE_FAILED' });
    expect(samples).toBe(attempts);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('pins the original file through backoff and rejects a different birth time', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    new Database(dbPath).close();
    const stat = fs.statSync;
    const original = stat(dbPath, { bigint: true });
    let replaced = false;
    let pinnedFd: number | undefined;
    const nativeLinux = process.platform === 'linux';
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file !== dbPath || flags !== 0x200000) return open(file, flags, mode);
      pinnedFd = open(file, nativeLinux ? flags : 'r', mode);
      return pinnedFd;
    });
    const close = vi.spyOn(fs, 'closeSync');
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const result = stat(file, options);
      if (file === dbPath && result && 'birthtimeNs' in result) {
        result.ctimeNs = 300n;
        result.dev = original.dev;
        result.ino = original.ino;
        if (replaced) result.birthtimeNs = original.birthtimeNs + 1n;
      }
      return result;
    });
    const started = failFirstOpen('SQLITE_IOERR_LOCK');
    const outcome = openOwnerDatabase(allowOpen()).then(opened => opened.db.close(), (error: unknown) => error);
    await started;
    expect(pinnedFd).toBeTypeOf('number');
    fs.unlinkSync(dbPath);
    expect(fs.fstatSync(pinnedFd!, { bigint: true }).ino).toBe(original.ino);
    const replacement = new Database(dbPath);
    replacement.exec('CREATE TABLE replacement (id INTEGER)');
    replacement.close();
    expect(stat(dbPath, { bigint: true }).ino).not.toBe(original.ino);
    replaced = true;
    await vi.advanceTimersByTimeAsync(250);

    expect(await outcome).toMatchObject({ code: 'MIGRATE_FAILED' });
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
    const observer = new Database(dbPath, { readonly: true });
    try {
      expect(observer.pragma('journal_mode', { simple: true })).toBe('delete');
    } finally {
      observer.close();
    }
    expect(close.mock.calls.filter(([fd]) => fd === pinnedFd)).toHaveLength(1);
  });

  it('retries a transient exclusive creation error before opening SQLite', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const open = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('exclusive create failed'), { code: 'EIO' });
    });
    const outcome = openOwnerDatabase(allowOpen()).then(
      opened => { opened.db.close(); return opened.dbPath; },
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(249);
    expect(open).toHaveBeenCalledTimes(1);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe(dbPath);
    const createFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    expect(open.mock.calls.filter(([file, flags]) => file === dbPath && flags === createFlags)).toHaveLength(2);
    expect(h.createDb).toHaveBeenCalledExactlyOnceWith(dbPath, { fileMustExist: true });
    expect(h.runPolicy).toHaveBeenCalledOnce();
    expect(h.log.info).toHaveBeenCalledWith(JSON.stringify({ event: 'localDb.open.recovered', attempt: 2 }));
  });

  it('rejects an external creation during exclusive creation backoff', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const open = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('exclusive create failed'), { code: 'EIO' });
    });
    const outcome = openOwnerDatabase(allowOpen()).then(opened => opened.db.close(), (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(249);
    new Database(dbPath).close();
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({
      code: 'MIGRATE_FAILED', message: 'Database target changed during startup',
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
  });

  it('keeps the original permission error when exclusive creation is denied', async () => {
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    });

    await expect(openOwnerDatabase(allowOpen()).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED', message: 'access denied',
    });
    expect(h.createDb).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.failed', attempt: 1, fsCode: 'EACCES',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['new', 'existing', 'replacement'])('checks %s files on Linux with legacy stat birth times', async kind => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    if (kind !== 'new') new Database(dbPath).close();
    const { createBetterSqliteDatabase } = await vi.importActual<typeof import('../betterSqliteFactory')>('../betterSqliteFactory');
    const realStat = fs.statSync;
    const realFstat = fs.fstatSync;
    const realOpen = fs.openSync;
    const realChmod = fs.chmodSync;
    let ctime = 101n;
    let mode = 0o644;
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      const stat = realStat(file, options);
      if (file === dbPath && stat) {
        if ('birthtimeNs' in stat) {
          stat.ctimeNs = ctime;
          stat.birthtimeNs = stat.ctimeNs;
        } else {
          stat.mode = 0o100000 | mode;
        }
      }
      return stat;
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => realOpen(file, flags === 0x200000 ? 'r' : flags, mode));
    vi.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
      const stat = realFstat(fd, options);
      if ('birthtimeNs' in stat) {
        stat.ctimeNs = ctime;
        stat.birthtimeNs = stat.ctimeNs;
      }
      return stat;
    });
    const chmod = vi.spyOn(fs, 'chmodSync').mockImplementation((file, nextMode) => {
      if (file === dbPath) {
        mode = Number(nextMode);
        ctime++;
      } else {
        realChmod(file, nextMode);
      }
    });

    h.createDb.mockImplementationOnce((file: string, options: Database.Options) => {
      if (kind === 'replacement') {
        fs.renameSync(file, file + '.moved');
        new Database(file).close();
      }
      return createBetterSqliteDatabase(file, options);
    });
    const outcome = openOwnerDatabase(allowOpen()).then(opened => {
      opened.db.close();
      return opened.dbPath;
    }, (error: unknown) => error);

    if (kind === 'replacement') {
      expect(await outcome).toMatchObject({ code: 'MIGRATE_FAILED', message: 'Database target changed during startup' });
      expect(realStat(dbPath, { bigint: true }).ino).not.toBe(realStat(dbPath + '.moved', { bigint: true }).ino);
      expect(h.runPolicy).not.toHaveBeenCalled();
    } else {
      expect(await outcome).toBe(dbPath);
      expect(h.runPolicy).toHaveBeenCalledOnce();
    }
    expect(chmod.mock.calls.filter(([file]) => file === dbPath)).toEqual([[dbPath, 0o600]]);
  });

  it('leaves an unverified creation alone and does not open it', async () => {
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('cannot read file identity'), { code: 'EIO' });
    });

    await expect(openOwnerDatabase(allowOpen()).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED',
    });
    expect(fs.statSync(path.join(tmpDir, 'owner-1.db')).size).toBe(0);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.unverifiedTarget', attempt: 1, sqliteCode: 'UNKNOWN',
    }));
  });

  it('rejects a replacement before the factory can checkpoint its WAL', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const staging = path.join(tmpDir, 'replacement.db');
    const suffixes = ['', '-wal', '-shm'];
    const seed = new Database(path.join(tmpDir, 'source.db'));
    try {
      seed.exec('CREATE TABLE replacement (value TEXT)');
      seed.pragma('journal_mode = WAL');
      seed.pragma('wal_autocheckpoint = 0');
      seed.exec("INSERT INTO replacement VALUES ('committed in WAL')");
      expect(fs.statSync(seed.name + '-wal').size).toBeGreaterThan(32);
      for (const suffix of suffixes) fs.copyFileSync(seed.name + suffix, staging + suffix);
    } finally {
      seed.close();
    }
    const [main, wal, shm] = suffixes.map(suffix => fs.readFileSync(staging + suffix));
    const mainHash = createHash('sha256').update(main).digest('hex');

    const { createBetterSqliteDatabase } = await vi.importActual<typeof import('../betterSqliteFactory')>('../betterSqliteFactory');
    h.createDb.mockImplementationOnce(createBetterSqliteDatabase);

    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const createFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    let startupFd: number | undefined;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = realOpen(file, flags, mode);
      if (file === dbPath && flags === createFlags) startupFd = fd;
      return fd;
    });
    vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
      realClose(fd);
      if (fd !== startupFd) return;
      startupFd = undefined;
      fs.renameSync(dbPath, dbPath + '.moved');
      for (const suffix of suffixes) fs.renameSync(staging + suffix, dbPath + suffix);
    });

    await expect(openOwnerDatabase(allowOpen()).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED', message: 'Database target changed during startup',
    });
    expect(createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex')).toBe(mainHash);
    expect(fs.readFileSync(dbPath + '-wal')).toEqual(wal);
    expect(fs.readFileSync(dbPath + '-shm')).toEqual(shm);
    expect(h.createDb).not.toHaveBeenCalled();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
  });

  it('closes a replacement returned by the factory before changing its journal mode', async () => {
    const options = allowOpen();
    const dbPath = path.join(tmpDir, 'owner-1.db');
    let openedReplacement: Database.Database | undefined;
    h.createDb.mockImplementationOnce((file: string) => {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.moved`);
      openedReplacement = new Database(file);
      openedReplacement.exec('CREATE TABLE replacement (id INTEGER)');
      return openedReplacement;
    });

    await expect(openOwnerDatabase(options).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED',
    });
    expect(openedReplacement?.open).toBe(false);
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(h.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
    const replacement = new Database(dbPath, { readonly: true });
    try {
      expect(replacement.pragma('journal_mode', { simple: true })).toBe('delete');
    } finally {
      replacement.close();
    }
  });

  it.each(['removed', 'replaced'])('stops if the new database is %s during backoff', async change => {
    failFirstPragma();
    const dbPath = path.join(tmpDir, 'owner-1.db');
    const outcome = openOwnerDatabase(allowOpen()).then(opened => opened.db.close(), (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(249);
    fs.renameSync(dbPath, `${dbPath}.moved`);
    if (change === 'replaced') new Database(dbPath).close();
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({ code: 'MIGRATE_FAILED', message: 'disk I/O error' });
    expect(h.createDb).toHaveBeenCalledOnce();
    expect(h.runPolicy).not.toHaveBeenCalled();
    expect(fs.existsSync(dbPath)).toBe(change === 'replaced');
    expect(h.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.targetChanged', attempt: 1, sqliteCode: 'SQLITE_IOERR_LOCK',
    }));
  });

  it.skipIf(!supportsBundledSqliteVec)('migrates the retained empty file on the next startup', async () => {
    const dbPath = path.join(tmpDir, 'owner-1.db');
    void failFirstOpen('SQLITE_BUSY');
    await expect(openOwnerDatabase(allowOpen()).then(opened => opened.db.close())).rejects.toMatchObject({
      code: 'MIGRATE_FAILED', message: 'disk I/O error',
    });
    expect(fs.statSync(dbPath).size).toBe(0);

    vi.useRealTimers();
    const { runSchemaStartupPolicy } = await vi.importActual<typeof import('../schemaStartupPolicy')>('../schemaStartupPolicy');
    const { createBetterSqliteDatabase } = await vi.importActual<typeof import('../betterSqliteFactory')>('../betterSqliteFactory');
    h.createDb.mockImplementationOnce(createBetterSqliteDatabase);
    h.loadVec.mockImplementationOnce(db => {
      loadSqliteVec(db);
      return { loaded: true };
    });
    h.runPolicy.mockImplementationOnce(runSchemaStartupPolicy);
    const reopened = await openOwnerDatabase({ ...allowOpen(), drizzleDir: path.resolve('drizzle') });
    try {
      expect(readSchemaVersion(reopened.db)).toBeGreaterThan(0);
    } finally {
      reopened.db.close();
    }
  });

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
