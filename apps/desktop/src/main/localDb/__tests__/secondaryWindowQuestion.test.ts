import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  root: '', packaged: true, isSoleDesktop: false, reportFatal: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../logger', () => ({ createLogger: () => fixture.log }));
vi.mock('../../userDataPath.js', () => ({ userDataPath: () => fixture.root }));
vi.mock('../../host-client-mode.js', () => ({ isHostClientMode: () => false }));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => false }));
vi.mock('../hostUi.js', () => ({ localDbHostUi: () => ({
  isPackaged: () => fixture.packaged, isSoleDesktop: () => fixture.isSoleDesktop,
  showMessageBoxSync: () => 1, reportFatal: fixture.reportFatal,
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
vi.mock('../schemaStartupPolicy', () => ({ runSchemaStartupPolicy: vi.fn(async () => ({ ready: true, compatibility: null })) }));
vi.mock('../dbSlimmingWorkerClient', () => ({ deferReleaseUntilDbSlimmingWorkerTermination: () => false }));
vi.mock('../modelDefaultsProfile', () => ({ ownerDatabasePath: (root: string, user: string) => path.join(root, `${user}.db`), prepareModelDefaultsProfile: vi.fn() }));
vi.mock('../../devStartupStatus', () => ({ recordDesktopDevLocalDbStartupResult: vi.fn() }));

import * as runtime from '../index';
import { createOwnerEnsureCoordinator } from '../ipc/ownerEnsureCoordinator';
import { createLifecycleDbClientManager } from '../client/lifecycleDbClient';
import { GUEST_ADOPTION_OBSERVE } from '../../../shared/guestAdoption';
import { createDbClient } from '../client/DbClient';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../client/current';

describe('secondary window database readiness', () => {
  const owner = 'synthetic-owner';
  const lifecycle = () => createLifecycleDbClientManager({
    getCurrentDbPath: runtime.getCurrentDbPath,
    closeMainDb: () => runtime.closeDb(),
    quarantineMainDb: vi.fn(),
    createWorkerClient: createDbClient,
    createInprocClient: async () => { throw new Error('unexpected fallback'); },
    setCurrentDbClient, clearCurrentDbClient, log: fixture.log,
  });
  const status = async (id: string) => (await getDbClient().queryOne<{ status: string }>(
    "SELECT json_extract(content,'$.status') AS status FROM messages WHERE json_extract(content,'$.requestId')=?",
    [id],
  ))?.status;

  beforeEach(() => {
    vi.stubEnv('XDT_DB_INPROC', 'false');
    fixture.isSoleDesktop = false;
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-ensure-'));
    const db = new Database(runtime.getDbPathForUser(owner));
    try {
      db.exec('CREATE TABLE messages (role TEXT, content TEXT, agent_meta TEXT, rewind_at INTEGER)');
    } finally {
      db.close();
    }
  });
  afterEach(() => {
    runtime.closeDb();
    vi.unstubAllEnvs();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  function start(releaseMain: boolean) {
    const manager = lifecycle();
    const modes: string[] = [];
    const ensure = createOwnerEnsureCoordinator({
      isOwnerCurrent: id => id === owner,
      beforeEnsureReady: id => manager.prepareForEnsure(id),
      ensureReady: runtime.ensureReady,
      onReady: async id => {
        const result = await manager.ensure(id, { useInlineWorker: true, drizzleDir: fixture.root });
        modes.push(result.mode);
        if (releaseMain && result.shouldReleaseMainDb) {
          runtime.closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
        }
      },
      discardReadyOwner: () => runtime.closeDb(),
    });
    return { ensure, modes, close: () => manager.dispose('test-end') };
  }

  async function ask(id: string, delivery = 'async') {
    await getDbClient().exec("INSERT INTO messages (role,content) VALUES ('ask_user',?)",
      [JSON.stringify({ requestId: id, status: 'pending', delivery })]);
    expect(await status(id)).toBe('pending');
  }

  it.each([true, false])('keeps a live question on another window ensure, release main = %s', async release => {
    const session = start(release);
    try {
      expect(await session.ensure(owner)).toEqual({ ready: true });
      expect(session.modes).toEqual(['worker']);
      expect(runtime.getCurrentDbPath() === null).toBe(release);
      const first = getDbClient();
      await ask('live');
      await ask('blocking', 'sync');
      expect(await session.ensure(owner, undefined, { guestAdoption: GUEST_ADOPTION_OBSERVE })).toEqual({ ready: true });
      expect(session.modes).toEqual(['worker', 'unchanged']);
      expect(getDbClient()).toBe(first);
      expect(await status('blocking')).toBe('pending');
      expect(await status('live')).toBe('pending');
    } finally {
      await session.close();
    }
  });

  it.each(['owner', 'database'])('still cleans up on a different %s', async difference => {
    const seed = new Database(runtime.getDbPathForUser(owner));
    try {
      seed.prepare("INSERT INTO messages (role,content) VALUES ('ask_user',?)").run(JSON.stringify({
        requestId: 'stale', status: 'pending', delivery: 'async',
      }));
    } finally {
      seed.close();
    }
    const other = difference === 'owner' ? 'another-owner' : owner;
    const client = await createDbClient({
      userId: other, useInlineWorker: true, drizzleDir: fixture.root,
      dbPath: difference === 'database' ? path.join(fixture.root, 'another.db') : runtime.getDbPathForUser(owner),
    });
    try {
      await client.query('SELECT 1');
      setCurrentDbClient(client, other);
      expect(await runtime.ensureReady(owner)).toEqual({ ready: true });
      expect(runtime.getRawDb().prepare("SELECT json_extract(content,'$.status') FROM messages").pluck().get())
        .toBe('cancelled');
    } finally {
      clearCurrentDbClient(client);
      await client.dispose();
    }
  });

  it('keeps a running subagent when the same database is reopened while its worker is active, and stops it without one', async () => {
    fixture.isSoleDesktop = true;
    const dbFile = path.join(fs.realpathSync.native(fixture.root), `${owner}.db`);
    const seed = new Database(dbFile);
    try {
      seed.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'active',
          cleared_at INTEGER,
          remote_host_id TEXT,
          agent_device_id TEXT
        );
        CREATE TABLE subagent_runs (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          logical_agent_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          capabilities TEXT NOT NULL DEFAULT '{}',
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          ended_at INTEGER,
          rewind_at INTEGER,
          deleted_at INTEGER
        );
      `);
      seed.prepare("INSERT INTO sessions (id, status) VALUES ('session-1', 'active')").run();
      seed.prepare("INSERT INTO subagent_runs (id, session_id, provider, logical_agent_id, status, capabilities, started_at, updated_at) VALUES ('run-1', 'session-1', 'codex', 'child', 'running', '{}', 1000, 1000)").run();
    } finally {
      seed.close();
    }

    // reset-modules: 模拟同一数据库重新打开时重新加载本地数据库启动模块。
    vi.resetModules();
    const [firstRuntime, firstDbClient, firstCurrent] = await Promise.all([
      import('../index'),
      import('../client/DbClient'),
      import('../client/current'),
    ]);
    const worker = await firstDbClient.createDbClient({
      userId: owner,
      useInlineWorker: true,
      drizzleDir: fixture.root,
      dbPath: dbFile,
    });
    try {
      await worker.query('SELECT 1');
      firstCurrent.setCurrentDbClient(worker, owner);
      expect(await firstRuntime.ensureReady(owner)).toEqual({ ready: true });
      expect((await worker.queryOne<{ status: string }>(
        'SELECT status FROM subagent_runs WHERE id = ?',
        ['run-1'],
      ))?.status).toBe('running');
    } finally {
      firstCurrent.clearCurrentDbClient(worker);
      await worker.dispose();
      firstRuntime.closeDb();
    }

    // reset-modules: 模拟同一数据库重新打开时重新加载本地数据库启动模块。
    vi.resetModules();
    const [secondRuntime] = await Promise.all([import('../index')]);
    try {
      expect(await secondRuntime.ensureReady(owner)).toEqual({ ready: true });
      const reopened = new Database(dbFile);
      try {
        expect(reopened.prepare('SELECT status FROM subagent_runs WHERE id = ?').pluck().get('run-1'))
          .toBe('stopped');
      } finally {
        reopened.close();
      }
    } finally {
      secondRuntime.closeDb();
    }
  });

  it('cancels stale async questions on first open after the previous owner client has stopped', async () => {
    const previous = start(true);
    try {
      expect(await previous.ensure(owner)).toEqual({ ready: true });
      await ask('stale');
      await ask('blocking', 'sync');
    } finally {
      await previous.close();
      runtime.closeDb();
    }
    const next = start(true);
    try {
      expect(await next.ensure(owner)).toEqual({ ready: true });
      expect(next.modes).toEqual(['worker']);
      expect(await status('stale')).toBe('cancelled');
      expect(await status('blocking')).toBe('pending');
    } finally {
      await next.close();
    }
  });
});
