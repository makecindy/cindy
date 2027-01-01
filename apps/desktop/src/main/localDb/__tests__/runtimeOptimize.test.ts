import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  root: '', packaged: true, reportFatal: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../logger', () => ({ createLogger: () => fixture.log }));
vi.mock('../../userDataPath.js', () => ({ userDataPath: () => fixture.root }));
vi.mock('../../host-client-mode.js', () => ({ isHostClientMode: () => false }));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => false }));
vi.mock('../hostUi.js', () => ({ localDbHostUi: () => ({
  isPackaged: () => fixture.packaged, showMessageBoxSync: () => 1, reportFatal: fixture.reportFatal,
}) }));
vi.mock('../betterSqliteFactory', () => ({ createBetterSqliteDatabase: vi.fn((file: string) => new Database(file)) }));
vi.mock('../registerCjkSeg', () => ({ ensureCjkFtsTempTriggersInstalled: () => undefined }));
vi.mock('../migrate', () => ({ getDrizzleDir: () => fixture.root, prepareBackupDiskSpace: vi.fn(), pruneMigrationBackupsToBudget: vi.fn(), runMigrations: vi.fn() }));
vi.mock('../backup', () => ({ tryRestoreWithFallback: vi.fn(), backupDb: vi.fn(), restrictLegacyBackupPermissions: vi.fn(), estimateDbSizeBytes: () => 0, getFreeDiskBytes: () => null, isoBackupTotalBudgetBytes: () => 0, pruneIsoBackupsToBudget: () => [] }));
vi.mock('../schemaDriftDetector', () => ({ detectSchemaDrift: vi.fn() }));
vi.mock('../schemaDriftRepair', () => ({ repairSchemaDriftWithBackup: vi.fn() }));
vi.mock('../schemaDriftCompatibility', () => ({ reconcileKnownEquivalentMigrationHashes: vi.fn() }));
vi.mock('../orcaStaleIndexCleanup', () => ({ cleanupStaleOrcaLeadIndex: vi.fn(), hasStaleOrcaLeadIndex: vi.fn() }));
vi.mock('../orcaStrandedLeadReconcile', () => ({ reconcileStrandedOrcaLeads: vi.fn() }));
vi.mock('../codexHistoryPromptInit', () => ({ initializeCodexHistoryPromptState: vi.fn() }));
vi.mock('../dialogueWorkspace', () => ({ dialogueWorkspaceRoots: () => [] }));
vi.mock('../managedDialogueWorkspaceRepair', () => ({ repairManagedDialogueWorkspaceSessions: vi.fn() }));
vi.mock('../sqliteVecLoader', () => ({ loadSqliteVec: () => ({ loaded: true }), resetSqliteVecState: vi.fn() }));
vi.mock('../migrationRunner', async importOriginal => ({ ...await importOriginal<typeof import('../migrationRunner')>(), checkMigrationCompatibility: vi.fn(), prepareMigrationRuntimeManifest: vi.fn() }));
vi.mock('../schemaMigrationLease', () => ({
  acquireSchemaStartupLease: vi.fn(async () => ({ acquired: true, kind: 'writer', lease: { release: vi.fn() } })),
  SchemaMigrationReaderLeaseLifecycle: class { release() {} closeConnection() {} },
}));
vi.mock('../schemaStartupPolicy', () => ({ runSchemaStartupPolicy: vi.fn(async () => ({ ready: true, compatibility: null })) }));
vi.mock('../dbSlimmingWorkerClient', () => ({ deferReleaseUntilDbSlimmingWorkerTermination: () => false }));
vi.mock('../modelDefaultsProfile', () => ({ ownerDatabasePath: (root: string, user: string) => path.join(root, `${user}.db`), prepareModelDefaultsProfile: vi.fn() }));
vi.mock('../../devStartupStatus', () => ({ recordDesktopDevLocalDbStartupResult: vi.fn() }));
import { backupDb, tryRestoreWithFallback } from '../backup';
import { prepareModelDefaultsProfile } from '../modelDefaultsProfile';
import { detectSchemaDrift } from '../schemaDriftDetector';
import { reconcileKnownEquivalentMigrationHashes } from '../schemaDriftCompatibility';
import { repairSchemaDriftWithBackup } from '../schemaDriftRepair';
import { configureMigrationRuntime } from '../migrationRuntime';
import * as runtime from '../index';
import { createOwnerEnsureCoordinator } from '../ipc/ownerEnsureCoordinator';
import { replyToEnsureReady } from '../ensureReadyReply';
import { createLifecycleDbClientManager } from '../client/lifecycleDbClient';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { runSchemaStartupPolicy } from '../schemaStartupPolicy';
import { cleanupStaleOrcaLeadIndex } from '../orcaStaleIndexCleanup';
import { acquireSchemaStartupLease } from '../schemaMigrationLease';
import type { CreateDbClientOptions, DbClient } from '../client/DbClient';

describe('main native connection startup and quarantine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.packaged = true;
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-optimize-quarantine-'));
    vi.useFakeTimers();
  });
  afterEach(() => {
    runtime.closeDb();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  function failFirstOpen(code: string) {
    const started = Promise.withResolvers<void>();
    vi.mocked(createBetterSqliteDatabase).mockImplementationOnce(() => {
      started.resolve();
      throw Object.assign(new Error('disk I/O error'), { code });
    });
    return started.promise;
  }

  it('retries only opening and closes a partially initialized connection before the next attempt', async () => {
    const started = failFirstOpen('SQLITE_IOERR_READ');
    const partial = new Database(':memory:');
    vi.spyOn(partial, 'pragma').mockImplementationOnce(() => {
      throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_TRUNCATE' });
    });
    vi.mocked(createBetterSqliteDatabase).mockReturnValueOnce(partial);
    const pending = runtime.ensureReady('synthetic-owner');
    await started;
    await vi.advanceTimersByTimeAsync(249);
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(partial.open).toBe(false);
    await vi.advanceTimersByTimeAsync(749);
    expect(createBetterSqliteDatabase).toHaveBeenCalledTimes(2);
    expect(runSchemaStartupPolicy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ready: true });
    expect(createBetterSqliteDatabase).toHaveBeenCalledTimes(3);
    expect(prepareModelDefaultsProfile).toHaveBeenCalledOnce();
    expect(acquireSchemaStartupLease).toHaveBeenCalledOnce();
    expect(runSchemaStartupPolicy).toHaveBeenCalledOnce();
    expect(fixture.reportFatal).not.toHaveBeenCalled();
    expect(tryRestoreWithFallback).not.toHaveBeenCalled();
    expect(fixture.log.warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { event: 'localDb.open.retry', attempt: 1, sqliteCode: 'SQLITE_IOERR_READ', retryDelayMs: 250 },
      { event: 'localDb.open.retry', attempt: 2, sqliteCode: 'SQLITE_IOERR_TRUNCATE', retryDelayMs: 750 },
    ]);
    expect(fixture.log.info).toHaveBeenCalledWith(expect.stringContaining('localDb.open.recovered'));
  });

  it('reports the final SQLite failure once and releases the lease after two retries', async () => {
    const release = vi.fn();
    vi.mocked(acquireSchemaStartupLease).mockResolvedValueOnce({
      acquired: true, kind: 'writer', newlyAcquired: true, lease: { kind: 'writer', release },
    });
    const started = failFirstOpen('SQLITE_IOERR_SHMOPEN');
    const fail = () => { throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_SHMMAP' }); };
    vi.mocked(createBetterSqliteDatabase).mockImplementationOnce(fail).mockImplementationOnce(fail);
    const pending = runtime.ensureReady('synthetic-owner');
    await started;
    await vi.advanceTimersByTimeAsync(999);
    expect(fixture.reportFatal).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ready: false, error: { code: 'DB_INIT_FAILED', message: 'disk I/O error' } });
    expect(createBetterSqliteDatabase).toHaveBeenCalledTimes(3);
    expect(fixture.reportFatal).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(runSchemaStartupPolicy).not.toHaveBeenCalled();
    expect(tryRestoreWithFallback).not.toHaveBeenCalled();
    expect(fixture.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.failed', attempt: 3, sqliteCode: 'SQLITE_IOERR_SHMMAP',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['SQLITE_FULL', 'SQLITE_READONLY', 'SQLITE_BUSY', 'SQLITE_IOERR', 'SQLITE_IOERR_WRITE',
    'SQLITE_IOERR_CORRUPTFS', 'SQLITE_IOERR_READ_PRIVATE'])('does not retry %s based on message text', async code => {
    failFirstOpen(code);
    await expect(runtime.ensureReady('synthetic-owner')).resolves.toMatchObject({
      ready: false, error: { code: 'DB_INIT_FAILED' },
    });
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    expect(fixture.log.error).toHaveBeenCalledWith(JSON.stringify({
      event: 'localDb.open.failed', attempt: 1, sqliteCode: code.endsWith('_PRIVATE') ? 'UNKNOWN' : code,
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying and uses the existing recovery path if the next open detects corruption', async () => {
    const started = failFirstOpen('SQLITE_IOERR_READ');
    vi.mocked(createBetterSqliteDatabase).mockImplementationOnce(() => {
      throw Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    });
    const pending = runtime.ensureReady('synthetic-owner');
    await started;
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toMatchObject({ ready: false, error: { code: 'DB_CORRUPT_NO_BACKUP' } });
    expect(tryRestoreWithFallback).toHaveBeenCalledOnce();
    expect(createBetterSqliteDatabase).toHaveBeenCalledTimes(2);
  });

  it('rejects a different birth time before reopening a replacement with the same device and inode', async () => {
    const dbPath = path.join(fixture.root, 'synthetic-owner.db');
    new Database(dbPath).close();
    const stat = fs.statSync;
    const original = stat(dbPath, { bigint: true });
    let replaced = false;
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => open(file, flags === 0x200000 ? 'r' : flags, mode));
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
    const pending = runtime.ensureReady('synthetic-owner');
    await started;
    fs.unlinkSync(dbPath);
    const replacement = new Database(dbPath);
    replacement.exec('CREATE TABLE replacement (id INTEGER)');
    replacement.close();
    replaced = true;
    await vi.advanceTimersByTimeAsync(250);

    await expect(pending).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    expect(runSchemaStartupPolicy).not.toHaveBeenCalled();
    expect(fixture.log.error).toHaveBeenCalledWith(expect.stringContaining('localDb.open.targetChanged'));
    const observer = new Database(dbPath, { readonly: true });
    try {
      expect(observer.pragma('journal_mode', { simple: true })).toBe('delete');
    } finally {
      observer.close();
    }
  });

  it('does not reopen or restore a database quarantined during backoff', async () => {
    const owner = 'synthetic-owner';
    const started = failFirstOpen('SQLITE_IOERR_LOCK');
    const pending = runtime.ensureReady(owner);
    await started;
    const failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    runtime.markRuntimeDbCorrupt(owner, failure);
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(250);
    await rejected;
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    expect(tryRestoreWithFallback).not.toHaveBeenCalled();
    expect(fixture.reportFatal).not.toHaveBeenCalled();
    runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: owner });
  });

  it.each(['close', 'owner-change'])('cancels pending retries on %s without a fatal dialog', async reason => {
    const started = failFirstOpen('SQLITE_IOERR_RDLOCK');
    let current = true;
    const run = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => current, ensureReady: runtime.ensureReady, discardReadyOwner: vi.fn(),
    });
    const pending = run('synthetic-owner');
    await started;
    if (reason === 'close') runtime.closeDb();
    else current = false;
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    expect(fixture.reportFatal).not.toHaveBeenCalled();
    expect(runSchemaStartupPolicy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not create a blank database if the original disappears during backoff', async () => {
    const owner = 'synthetic-owner';
    const file = runtime.getDbPathForUser(owner);
    new Database(file).close();
    const started = failFirstOpen('SQLITE_IOERR_READ');
    const pending = runtime.ensureReady(owner);
    await started;
    fs.renameSync(file, file + '.moved');
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    expect(createBetterSqliteDatabase).toHaveBeenCalledOnce();
    expect(fs.existsSync(file)).toBe(false);
    expect(fixture.reportFatal).toHaveBeenCalledOnce();
    expect(tryRestoreWithFallback).not.toHaveBeenCalled();
  });
  it.each([false, true])('stops maintenance SQL after quarantine, preserving healthy optimize (corrupt=%s)', async corrupt => {
    await expect(runtime.ensureReady('synthetic-owner')).resolves.toEqual({ ready: true });
    const db = runtime.getRawDb();
    const pragma = vi.spyOn(db, 'pragma');
    if (corrupt) {
      runtime.markRuntimeDbCorrupt();
    }
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    runtime.closeDb();
    expect(pragma).toHaveBeenCalledTimes(corrupt ? 0 : 2);
    expect(db.open).toBe(false);
  });
  it.each(['SQLITE_CORRUPT', 'SQLITE_BUSY'])('handles %s from optimize during explicit reopen', async code => {
    const owner = 'synthetic-owner';
    await runtime.ensureReady(owner);
    runtime.markRuntimeDbCorrupt(owner);
    const recover = () => runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: owner });
    const onReady = vi.fn();
    const run = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => true, ensureReady: runtime.ensureReady, onReady, discardReadyOwner: vi.fn(),
    });
    const reply = () => replyToEnsureReady(owner, { run, record: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    let db!: Database.Database;
    vi.mocked(runSchemaStartupPolicy).mockImplementationOnce(async () => {
      db = runtime.getRawDb();
      vi.spyOn(db, 'pragma').mockImplementationOnce(statement => {
        expect(statement).toBe('optimize=65538');
        throw Object.assign(new Error('synthetic optimize failure'), { code });
      });
      return { ready: true, compatibility: null };
    });
    recover();
    if (code === 'SQLITE_CORRUPT') {
      const failure = { ready: false, error: { code: 'DB_RUNTIME_CORRUPT', message: 'synthetic optimize failure' } };
      await expect(reply()).resolves.toEqual(failure);
      expect(db.open).toBe(false);
      await expect(reply()).resolves.toEqual(failure);
      expect(onReady).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      recover();
    }
    await expect(reply()).resolves.toEqual({ ready: true });
    expect(onReady).toHaveBeenCalledOnce();
  });
  it('blocks passive startup SQL after worker corruption with no main handle', async () => {
    const owner = 'synthetic-owner';
    await runtime.ensureReady(owner);
    let failure: Error | null = null;
    let onCorruption: CreateDbClientOptions['onCorruption'];
    const client = {
      query: vi.fn(async () => []), dispose: vi.fn(async () => undefined),
      get corruptionError() { return failure; },
    } as unknown as DbClient;
    const manager = createLifecycleDbClientManager({
      getCurrentDbPath: runtime.getCurrentDbPath,
      closeMainDb: (userId) => runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: userId }),
      quarantineMainDb: (userId, error) => runtime.markRuntimeDbCorrupt(userId, error),
      createWorkerClient: async (options) => { onCorruption = options.onCorruption; return client; },
      createInprocClient: async () => client,
      setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    try {
      await manager.ensure(owner, {});
      runtime.closeDb({ preserveSchemaMigrationLease: true });
      await manager.prepareForEnsure(owner);
      failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
      onCorruption!(failure);
      vi.mocked(createBetterSqliteDatabase).mockClear();
      await expect(runtime.ensureReady(owner)).rejects.toBe(failure);
      expect(createBetterSqliteDatabase).not.toHaveBeenCalled();
      await expect(runtime.ensureReady('healthy-owner')).resolves.toEqual({ ready: true });
      const healthyDb = runtime.getRawDb();
      await manager.dispose('owner-switch');
      await expect(runtime.ensureReady(owner)).rejects.toBe(failure);
      await manager.prepareForEnsure(owner, true);
      expect(healthyDb.open).toBe(true);
      await expect(runtime.ensureReady(owner)).resolves.toEqual({ ready: true });
      expect(runtime.getRawDb().open).toBe(true);
    } finally {
      await manager.dispose('test-end');
    }
  });

  it('rejects a pending lease admission before native open when corruption arrives', async () => {
    const owner = 'synthetic-owner';
    let releaseLease!: (value: Awaited<ReturnType<typeof acquireSchemaStartupLease>>) => void;
    const released = vi.fn();
    vi.mocked(acquireSchemaStartupLease).mockImplementationOnce(() => new Promise(resolve => { releaseLease = resolve; }));
    vi.mocked(createBetterSqliteDatabase).mockClear();
    const pending = runtime.ensureReady(owner);
    const failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    runtime.markRuntimeDbCorrupt(owner, failure);
    const rejected = expect(pending).rejects.toBe(failure);
    releaseLease({ acquired: true, kind: 'writer', newlyAcquired: true, lease: { kind: 'writer', release: released } });
    await rejected;
    expect(createBetterSqliteDatabase).not.toHaveBeenCalled();
    expect(released).toHaveBeenCalledOnce();
    runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: owner });
  });
  it('stops remaining startup SQL if corruption arrives during an awaited schema phase', async () => {
    const owner = 'synthetic-owner';
    const failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    let db!: Database.Database;
    let pragma!: ReturnType<typeof vi.spyOn>;
    vi.mocked(cleanupStaleOrcaLeadIndex).mockClear();
    vi.mocked(runSchemaStartupPolicy).mockImplementationOnce(async options => {
      db = runtime.getRawDb();
      runtime.markRuntimeDbCorrupt(owner, failure);
      pragma = vi.spyOn(db, 'pragma');
      options.cleanupSchemaDdl();
      return { ready: true, compatibility: null };
    });
    await expect(runtime.ensureReady(owner)).rejects.toBe(failure);
    expect(cleanupStaleOrcaLeadIndex).not.toHaveBeenCalled();
    expect(pragma).not.toHaveBeenCalled();
    expect(db.open).toBe(false);
    await expect(runtime.ensureReady(owner)).rejects.toBe(failure);
    runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: owner });
  });

  it.each([false, true])('guards actual drift apply after backup (corrupt=%s)', async corrupt => {
    fixture.packaged = false;
    const owner = 'synthetic-owner';
    const failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
    const actual = await vi.importActual<typeof import('../schemaDriftRepair')>('../schemaDriftRepair');
    vi.mocked(repairSchemaDriftWithBackup).mockImplementationOnce(actual.repairSchemaDriftWithBackup);
    vi.mocked(detectSchemaDrift).mockReturnValue({ status: 'clean', entries: [] });
    vi.mocked(reconcileKnownEquivalentMigrationHashes).mockImplementation((_db, report) => ({ report, reconciled: [], failures: [] }));
    let finishBackup!: (value: string) => void;
    let enteredBackup!: () => void;
    const entered = new Promise<void>(resolve => { enteredBackup = resolve; });
    vi.mocked(backupDb).mockImplementationOnce(() => { enteredBackup(); return new Promise(resolve => { finishBackup = resolve; }); });
    vi.mocked(runSchemaStartupPolicy).mockImplementationOnce(async options => {
      await options.handleSchemaDrift();
      return { ready: true, compatibility: null };
    });
    const pending = runtime.ensureReady(owner);
    await entered;
    const db = runtime.getRawDb();
    const exec = vi.spyOn(db, 'exec');
    if (corrupt) runtime.markRuntimeDbCorrupt(owner, failure);
    const result = corrupt ? expect(pending).rejects.toBe(failure) : expect(pending).resolves.toEqual({ ready: true });
    finishBackup('synthetic-backup');
    await result;
    if (corrupt) expect(exec).not.toHaveBeenCalled();
    if (!corrupt) expect(exec.mock.calls.length).toBeGreaterThan(0);
    runtime.closeDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: owner });
  });

  it.each(['SQLITE_BUSY', 'SQLITE_IOERR'])('keeps the migration failure reply and skips maintenance on close (%s)', async code => {
    const owner = 'synthetic-owner';
    const failure = Object.assign(new Error('migration failed'), { code });
    const statements: string[] = [];
    vi.mocked(runSchemaStartupPolicy).mockImplementationOnce(async () => {
      const spy = vi.spyOn(runtime.getRawDb(), 'pragma');
      spy.mockImplementation(statement => { statements.push(statement); });
      throw failure;
    });
    expect(await runtime.ensureReady(owner)).toEqual({
      ready: false, error: { code: 'MIGRATE_FAILED', message: 'migration failed' },
    });
    expect(statements).toEqual([]);
    expect(await runtime.ensureReady(owner)).toEqual({ ready: true });
  });

  it.each([false, true])('guards actual migration replay after backup (corrupt=%s)', async corrupt => {
    const actual = await vi.importActual<typeof import('../migrate')>('../migrate');
    const drizzleDir = path.join(fixture.root, 'drizzle');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0111_fixture.sql'),
      'CREATE TABLE synthetic_guard(id INTEGER); INSERT INTO synthetic_guard VALUES (1);',
    );
    configureMigrationRuntime({ drizzleDir, isPackaged: true });
    const file = path.join(fixture.root, 'migration.db');
    const db = new Database(file);
    try {
      db.exec("CREATE TABLE migration_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO migration_meta VALUES('schema_version','110'); CREATE TABLE migration_history(seq INTEGER PRIMARY KEY,file_name TEXT,content_hash TEXT,applied_at INTEGER);");
      let finishBackup!: (value: string) => void;
      vi.mocked(backupDb).mockImplementationOnce(() => new Promise(resolve => { finishBackup = resolve; }));
      let failure: Error | null = null;
      const pending = actual.runMigrations(db, file, () => { if (failure) throw failure; });
      if (corrupt) failure = Object.assign(new Error('bad page'), { code: 'SQLITE_CORRUPT' });
      const result = corrupt ? expect(pending).rejects.toBe(failure) : expect(pending).resolves.toBeUndefined();
      finishBackup('NO_DB_TO_BACKUP');
      await result;
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='synthetic_guard'").get()).toEqual(corrupt ? undefined : { name: 'synthetic_guard' });
      expect(db.open).toBe(true);
    } finally { db.close(); }
  });

  it('reconciles stale async ask_user rows before releasing the writer lease', async () => {
    const owner = 'synthetic-owner';
    const file = path.join(fixture.root, `${owner}.db`);
    const insertRow = (target: Database.Database, id: string, requestId: string, createdAt: number) => {
      target.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        id,
        's1',
        'ask_user',
        JSON.stringify({ requestId, delivery: 'async', status: 'pending', answers: null }),
        createdAt,
      );
    };
    const seed = new Database(file);
    try {
      seed.exec(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          tool_use_id TEXT,
          agent_meta TEXT,
          agent_kind TEXT,
          created_at INTEGER NOT NULL,
          rewind_at INTEGER
        );
      `);
      insertRow(seed, 'stale-before-open', 'async-stale-1', 1000);
    } finally {
      seed.close();
    }

    const release = vi.fn(() => {
      const peer = new Database(file);
      try {
        insertRow(peer, 'live-after-release', 'async-live-1', 2000);
      } finally {
        peer.close();
      }
    });
    vi.mocked(acquireSchemaStartupLease).mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: { kind: 'writer', release },
    });

    await expect(runtime.ensureReady(owner)).resolves.toEqual({ ready: true });
    expect(release).toHaveBeenCalledOnce();
    const db = runtime.getRawDb();
    const statusOf = (id: string) =>
      (JSON.parse((db.prepare('SELECT content FROM messages WHERE id = ?').get(id) as { content: string }).content) as { status: string }).status;
    expect(statusOf('stale-before-open')).toBe('cancelled');
    expect(statusOf('live-after-release')).toBe('pending');
  });

  it('has already cancelled stale cards once the worker takes over and the main connection closes', async () => {
    const owner = 'synthetic-owner';
    const file = path.join(fixture.root, `${owner}.db`);
    const seed = new Database(file);
    try {
      seed.exec(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
          content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
          created_at INTEGER NOT NULL, rewind_at INTEGER
        );
        CREATE INDEX idx_messages_session_visible ON messages(session_id, created_at)
          WHERE role IN ('user', 'assistant') AND rewind_at IS NULL;
        CREATE INDEX idx_messages_session_authority ON messages(session_id, created_at)
          WHERE role IN ('user', 'ask_user', 'plan_review') AND rewind_at IS NULL;
      `);
      const insert = seed.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 's1', ?, ?, 1000)",
      );
      insert.run('question', 'question', 'user', '{}');
      insert.run('stale', 'stale', 'ask_user', JSON.stringify({ requestId: 'async-question:1', status: 'pending', answers: null }));
    } finally {
      seed.close();
    }

    let worker: Database.Database | null = null;
    const manager = createLifecycleDbClientManager({
      getCurrentDbPath: runtime.getCurrentDbPath,
      closeMainDb: vi.fn(), quarantineMainDb: vi.fn(),
      createWorkerClient: async ({ dbPath }) => {
        const connection = worker = new Database(dbPath!);
        return {
          query: async (sql: string, params: unknown[] = []) => connection.prepare(sql).all(...params),
          dispose: async () => { connection.close(); },
        } as unknown as DbClient;
      },
      createInprocClient: async () => { throw new Error('unexpected fallback'); },
      setCurrentDbClient: vi.fn(), clearCurrentDbClient: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    try {
      await expect(runtime.ensureReady(owner)).resolves.toEqual({ ready: true });
      const main = runtime.getRawDb();
      await expect(manager.ensure(owner, {})).resolves.toEqual({ mode: 'worker', shouldReleaseMainDb: true });
      runtime.closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
      expect(main.open).toBe(false);
      expect(worker!.prepare("SELECT json_extract(content, '$.status') FROM messages WHERE id = 'stale'").pluck().get()).toBe('cancelled');
    } finally {
      await manager.dispose('test-end');
    }
  });

});
