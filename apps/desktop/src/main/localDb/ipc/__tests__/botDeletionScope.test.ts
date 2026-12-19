import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { setEnvironmentData } from 'node:worker_threads';
import { createDbClient } from '../../client/DbClient.js';
import { commitBotProfileDeletion } from '../../botProfileDeletionStore.js';
import { withCrossProcessLock } from '../../../device-link/crossProcessLock.js';
import path from 'node:path';
import type { Maker } from '@cindy/maker-core';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureUserDataDir } from '../../../userDataPath.js';
import { beginAppSessionBoundary, commitActiveAppSession, getActiveAppSession, ownerScopedUserDataPath } from '../../../appSessionState.js';
import { withGhostSkillProjectionOwnerCommit } from '../../../authBoundaryQuarantine.js';
import { closeSharedTasksBeforeAccountHandover } from '../../../device-link/sharedTaskAccountBoundary.js';
import * as sharedTasks from '../../../device-link/sharedTaskRuntime.js';
import { createBotLifecycleService } from '../../../maker-ipc/botLifecycleService.js';
import { acquireSendToSessionLock, sendToSessionLocks, withSendToSessionLock } from '../../../maker-ipc/sendToSessionLock.js';
import { defaultBotWasOffered } from '../../../maker-ipc/botDefaultProvisioning.js';
import { createDbClientForHandle } from '../../client/createDbClientForHandle.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../client/current.js';
import { createLifecycleDbClientManager } from '../../client/lifecycleDbClient.js';
import * as schema from '../../schema.js';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock.js';

const env = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => env.root, setBadgeCount: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../device-link/sharedTaskApi.js', () => ({ captureSharedTaskBoundaryClose: () => null }));
vi.mock('../../../device-link/agentNetSharing.js', () => ({}));
vi.mock('../../../authManager.js', () => ({ getCurrentUserId: () => null }));
vi.mock('../../../maker-ipc/register.js', () => ({}));
vi.mock('../../../maker-host/index.js', () => ({ getMakerIfReady: () => null }));
vi.mock('../../../cindy-brain/index.js', () => ({ notifyGhostSessionEvent: vi.fn() }));
vi.mock('../../../appearance-settings-ipc.js', () => ({ broadcastCompanionWallpapers: vi.fn() }));
vi.mock('../../../custom-wallpaper.js', () => ({ deleteCompanionWallpaper: vi.fn() }));
vi.mock('../../../maker-ipc/botRemoteResourceInvalidation.js', () => ({ broadcastBotRemoteResourceChanged: vi.fn() }));
vi.mock('../../../scheduler-host/index.desktop.js', () => ({ getScheduleStorageIfInitialized: () => null }));
vi.mock('../../../sessionTaskSummary.js', () => ({}));
vi.mock('../../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

function seed(db: Database.Database, owner: string) {
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, updated_at INTEGER,
      user_send_at INTEGER, working_dir TEXT, project_dir TEXT, remote_host_id TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, display_name TEXT, description TEXT, avatar TEXT,
      avatar_color TEXT, status TEXT, hidden_at INTEGER, pinned_at INTEGER, attention_reason TEXT,
      attention_at INTEGER, current_version INTEGER, canonical_session_id TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE bot_session_links (bot_id TEXT REFERENCES bot_profiles(id) ON DELETE CASCADE, session_id TEXT, role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE mcp_app_view_states (message_id TEXT, session_id TEXT);
    CREATE TABLE bot_delegations (id TEXT, target_bot_id TEXT);
    CREATE TABLE media_refs (id TEXT, ref_kind TEXT, ref_id TEXT);
    INSERT INTO sessions VALUES ('task','bot','archived',1,1,NULL,NULL,NULL);
    INSERT INTO mcp_app_view_states VALUES ('view','task');
    INSERT INTO bot_delegations VALUES ('inbound','bot');
    INSERT INTO media_refs VALUES ('avatar','bot-avatar','bot');
  `);
  db.exec(readFileSync(path.resolve('drizzle/0114_shared_task_events.sql'), 'utf8'));
  db.prepare("INSERT INTO bot_profiles(id, display_name, status, canonical_session_id) VALUES ('bot', ?, 'archived', 'task')").run(owner);
  db.exec(`INSERT INTO bot_session_links VALUES ('bot','task','canonical');
    INSERT INTO shared_task_events(shared_task_id,session_id,revision,kind,terminal,recorded_at)
      VALUES ('share','task',1,'snapshot',0,1), ('prior','task',0,'local-close',0,2);`);
}

let manager: ReturnType<typeof createLifecycleDbClientManager>;
let file: string;
let handle: Database.Database;
function rows(dbPath = file) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return Object.fromEntries(['bot_profiles', 'sessions', 'bot_session_links', 'mcp_app_view_states',
      'bot_delegations', 'media_refs', 'shared_task_events'].map(name => [name, db.prepare<[], Record<string, unknown>>(`SELECT * FROM ${name}`).all()]));
  } finally { db.close(); }
}

async function switchOwner(owner: string) {
  const previousOwnerId = getActiveAppSession().dataOwnerId;
  let releaseBoundary = () => {};
  try {
    await withGhostSkillProjectionOwnerCommit({
      previousOwnerId, nextOwnerId: owner,
      async prepareTransition({ ownerChanged }) {
        releaseBoundary = beginAppSessionBoundary();
        if (!ownerChanged) return;
        await closeSharedTasksBeforeAccountHandover({
          closeSharedTasks: sharedTasks.closeSharedTasksBeforeLogout, releaseOwnership: async () => {},
          onClosureFailure: vi.fn(), onReleaseFailure: vi.fn(),
        });
        await manager.dispose('runtime-replacement-account-switch');
      },
      commit() { commitActiveAppSession('cloud', owner, previousOwnerId === owner); },
    });
  } finally {
    releaseBoundary();
  }
  file = ownerScopedUserDataPath('profile.sqlite');
  mkdirSync(path.dirname(file), { recursive: true });
  await manager.ensure(owner, {});
  expect(getDbClient()).toBeDefined();
}

beforeEach(async () => {
  env.root = mkdtempSync(path.join(os.tmpdir(), 'bot-delete-scope-'));
  configureUserDataDir(env.root);
  setSessionRouteLockImplementation(withSendToSessionLock);
  manager = createLifecycleDbClientManager({
    getCurrentDbPath: () => file, closeMainDb: vi.fn(), quarantineMainDb: vi.fn(),
    clearCurrentDbClient, setCurrentDbClient, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    async createWorkerClient(options) {
      if (!options.workerScriptPath) throw new Error('Use the desktop handle fallback');
      return createDbClient(options);
    },
    async createInprocClient() {
      const initialize = !existsSync(file);
      const db = new Database(file);
      handle = db;
      if (initialize) seed(db, getActiveAppSession().dataOwnerId!);
      return createDbClientForHandle({ db, drizzle: drizzle(db, { schema }), dispose: async () => { db.close(); } });
    },
  });
  await switchOwner('owner-a');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setEnvironmentData(env.root, undefined);
  setSessionRouteLockImplementation(null);
  await manager.dispose('test');
  commitActiveAppSession('signed-out');
  rmSync(env.root, { recursive: true, force: true });
});

function remove() {
  const service = createBotLifecycleService({
    maker: { closeSession: async () => {} } as unknown as Maker,
    withTaskInputSuspended: async (_, work) => work(),
  });
  return service.run({ botId: 'bot', action: 'delete', keepTaskHistory: true });
}

async function queuedDeletion() {
  const unlock = await acquireSendToSessionLock('task');
  const held = sendToSessionLocks.get('task');
  const result = remove().then(() => 'committed', error => error.code);
  try {
    await Promise.race([
      vi.waitFor(() => expect(sendToSessionLocks.get('task')).not.toBe(held)),
      result.then(value => { throw new Error(`Deletion ended before the route lock: ${value}`); }),
    ]);
    expect(rows().shared_task_events).toHaveLength(3);
    return { result, unlock };
  } catch (error) {
    unlock();
    throw error;
  }
}

it.each(['owner-b', 'owner-a'])('rejects an obsolete deletion queued on the route lock, next %s', async owner => {
  const before = rows();
  const original = file;
  const first = getActiveAppSession();
  const client = getDbClient();
  const tx = vi.spyOn(client, 'tx');
  const { result, unlock } = await queuedDeletion();
  try {
    await switchOwner(owner);
    expect(getActiveAppSession().generation).toBeGreaterThan(first.generation);
    expect(getDbClient() === client).toBe(owner === 'owner-a');
  } finally { unlock(); }
  const outcome = await result;
  expect(tx.mock.calls.map(([name]) => name)).toEqual(['bots.prepareProfileDeletion']);
  expect(rows()).toEqual({ ...before, bot_profiles: [{ ...before.bot_profiles[0], display_name: owner }] });
  expect(rows(original)).toEqual(before);
  expect(await defaultBotWasOffered(path.dirname(original))).toBe(false);
  expect(await defaultBotWasOffered(ownerScopedUserDataPath())).toBe(false);
  expect(outcome).toBe('PRECONDITION_FAILED');
});

it('rejects a generation change before the shared task preparation returns and rolls back only its marker', async () => {
  const before = rows();
  const prepare = sharedTasks.prepareSharedTaskClosureForTask;
  vi.spyOn(sharedTasks, 'prepareSharedTaskClosureForTask').mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    expect(rows().shared_task_events).toHaveLength(3);
    await switchOwner('owner-a');
    return prepared;
  });
  await expect(remove()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(rows()).toEqual(before);
  expect(await defaultBotWasOffered(ownerScopedUserDataPath())).toBe(false);
});

it('keeps the old client available to compensate a preparation that returns during disposal', async () => {
  const original = file;
  const before = rows();
  const prepare = sharedTasks.prepareSharedTaskClosureForTask;
  const cleared = Promise.withResolvers<void>();
  const dispose = manager.dispose.bind(manager);
  vi.spyOn(manager, 'dispose').mockImplementation(reason => {
    const pending = dispose(reason);
    cleared.resolve();
    return pending;
  });
  let switching: Promise<void> | undefined;
  vi.spyOn(sharedTasks, 'prepareSharedTaskClosureForTask').mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    expect(rows().shared_task_events).toHaveLength(3);
    switching = switchOwner('owner-b');
    await cleared.promise;
    return prepared;
  });
  await expect(remove()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await switching;
  expect(getActiveAppSession().dataOwnerId).toBe('owner-b');
  expect(rows(original)).toEqual(before);
  expect(rows()).toEqual({ ...before, bot_profiles: [{ ...before.bot_profiles[0], display_name: 'owner-b' }] });
});

it('blocks new calls at the boundary before preparing any shared tasks', async () => {
  const prepare = vi.spyOn(sharedTasks, 'prepareSharedTaskClosureForTask');
  const before = rows();
  const release = beginAppSessionBoundary();
  try {
    await expect(remove()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  } finally { release(); }
  expect(prepare).not.toHaveBeenCalled();
  expect(rows()).toEqual(before);
});

it('commits once with a stable owner and finalizes shared tasks', async () => {
  const tx = vi.spyOn(getDbClient(), 'tx');
  await expect(remove()).resolves.toMatchObject({ status: 'deleted' });
  const deletes = tx.mock.calls.filter(([name]) => name === 'bots.deleteProfile');
  expect(deletes).toHaveLength(1);
  expect(deletes[0][3]).toBeTypeOf('function');
  const state = rows();
  expect(state.bot_profiles).toEqual([]);
  expect(state.sessions).toMatchObject([{ source: 'desktop', status: 'archived' }]);
  expect(state.bot_session_links).toEqual([]);
  expect(state.media_refs).toEqual([]);
  expect(state.bot_delegations).toEqual([{ id: 'inbound', target_bot_id: null }]);
  expect(state.shared_task_events).toContainEqual(expect.objectContaining({ shared_task_id: 'share', kind: 'local-close', terminal: 1 }));
  expect(await defaultBotWasOffered(ownerScopedUserDataPath())).toBe(true);
});

it('rolls back synchronous related writes if deletion authority expires during the transaction', async () => {
  const before = rows();
  const phases: string[] = [];
  await expect(commitBotProfileDeletion({
    botId: 'bot', sessionIds: ['task'], keepTaskHistory: true,
    assertCurrent() {
      if (!handle.inTransaction) return;
      const updated = handle.prepare("SELECT 1 FROM sessions WHERE source='desktop'").get();
      phases.push(updated ? 'commit' : 'admission');
      if (updated) throw new Error('revoked before commit');
    },
  })).rejects.toThrow('revoked before commit');
  expect(phases).toEqual(['admission', 'commit']);
  expect(rows()).toEqual(before);
});

type Stop = 'posted' | 'transaction' | 'reply';

async function openWorker(stop: Stop) {
  await manager.dispose('reopen-in-worker');
  const gate = new Int32Array(new SharedArrayBuffer(16));
  const workerScriptPath = path.join(env.root, 'worker.cjs');
  const drizzleDir = path.join(env.root, 'drizzle');
  mkdirSync(drizzleDir);
  const table = 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);';
  writeFileSync(path.join(drizzleDir, '0000_init.sql'), table);
  const setup = new Database(file);
  setup.exec(table + `INSERT INTO migration_meta VALUES ('schema_version', '0');
    CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);`);
  setup.close();
  writeFileSync(workerScriptPath, `
    const { getEnvironmentData, parentPort, workerData } = require('node:worker_threads');
    require(${JSON.stringify(require.resolve('tsx/cjs'))});
    const gate = getEnvironmentData(${JSON.stringify(env.root)});
    const stop = ${JSON.stringify(stop)};
    let id;
    function pause() {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      if (Atomics.wait(gate, 1, 0, 15000) === 'timed-out') throw new Error('Barrier timed out');
    }
    parentPort.on('message', req => {
      if (req.args?.name !== 'bots.deleteProfile') return;
      if (req.memberFence) throw new Error('Unexpected member identity');
      id = req.id;
      Atomics.add(gate, 2, 1);
      if (stop === 'posted') pause();
    });
    if (stop === 'transaction') {
      const prototype = require(workerData.betterSqliteModulePath).prototype;
      const transaction = prototype.transaction;
      prototype.transaction = function (fn) {
        const db = this;
        return transaction.call(db, function (...args) {
          const result = fn.apply(this, args);
          if (id && result?.sessionStates && db.inTransaction && !Atomics.load(gate, 0)) {
            if (db.prepare("SELECT 1 FROM bot_profiles WHERE id='bot'").get()) throw new Error('Expected uncommitted deletion');
            pause();
          }
          return result;
        });
      };
    }
    const post = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (msg, ...args) => {
      if (id && msg.memberAdmission === id) Atomics.add(gate, 3, 1);
      if (id && msg.id === id && msg.ok && stop === 'reply') {
        pause();
        process.exit(1);
      }
      return post(msg, ...args);
    };
    require(${JSON.stringify(path.resolve(__dirname, '../../worker/dbWorker.ts'))});
  `);
  setEnvironmentData(env.root, gate);
  vi.stubEnv('XDT_DB_INPROC', 'false');
  const started = await manager.ensure('owner-a', {
    transport: 'worker-thread', drizzleDir, workerScriptPath, betterSqliteModulePath: require.resolve('better-sqlite3'),
  });
  expect(started.mode).toBe('worker');
  return {
    gate,
    resume() { Atomics.store(gate, 1, 1); Atomics.notify(gate, 1); },
    async reached(result: Promise<string>) {
      await Promise.race([result.then(value => { throw new Error(value); }), Atomics.waitAsync(gate, 0, 0, 10000).value]);
      expect(Atomics.load(gate, 0)).toBe(1);
    },
  };
}

it.each(['posted', 'transaction'] as const)('rejects an obsolete worker deletion at %s', async stop => {
  const worker = await openWorker(stop);
  const before = rows();
  const result = remove().then(value => value.status, error => error.code);
  try {
    await worker.reached(result);
    expect(rows().bot_profiles).toEqual(before.bot_profiles);
    const generation = getActiveAppSession().generation;
    await switchOwner('owner-a');
    expect(getActiveAppSession().generation).toBeGreaterThan(generation);
  } finally { worker.resume(); }
  expect(await result).toBe('PRECONDITION_FAILED');
  expect(rows()).toEqual(before);
  expect(worker.gate[2]).toBe(1);
  expect(worker.gate[3]).toBe(stop === 'posted' ? 1 : 2);
}, 20000);

it('retains the old worker until a posted deletion is refused and compensated during account handover', async () => {
  const worker = await openWorker('posted');
  const original = file;
  const before = rows();
  const clearing = Promise.withResolvers<void>();
  const dispose = manager.dispose.bind(manager);
  vi.spyOn(manager, 'dispose').mockImplementationOnce(reason => {
    const pending = dispose(reason);
    clearing.resolve();
    return pending;
  });
  const result = remove().then(value => value.status, error => error.code);
  let switching: Promise<void>;
  try {
    await worker.reached(result);
    switching = switchOwner('owner-b');
    await clearing.promise;
    expect(() => getDbClient()).toThrow('DbClient not ready');
    expect(rows(original).shared_task_events).toHaveLength(3);
    expect(await withCrossProcessLock(path.join(path.dirname(original), 'bots', '.initial-companion.lock'),
      { label: 'competing-delete', waitMs: 0 }, async lock => lock.held)).toBe(false);
  } finally { worker.resume(); }
  await switching;
  expect(await result).toBe('PRECONDITION_FAILED');
  expect(rows(original)).toEqual(before);
  expect(rows()).toEqual({ ...before, bot_profiles: [{ ...before.bot_profiles[0], display_name: 'owner-b' }] });
  expect(await defaultBotWasOffered(ownerScopedUserDataPath())).toBe(false);
  expect(worker.gate[3]).toBe(1);
}, 20000);

it('preserves the shared preparation and reports an unknown outcome when a committed worker exits before replying', async () => {
  const worker = await openWorker('reply');
  const rollback = vi.spyOn(sharedTasks, 'rollbackPreparedSharedTaskClosure');
  const finalize = vi.spyOn(sharedTasks, 'finalizePreparedSharedTaskClosure');
  const result = remove().then(value => value.status, error => error.code);
  let durable: ReturnType<typeof rows>;
  try {
    await worker.reached(result);
    durable = rows();
    expect(durable.bot_profiles).toEqual([]);
    expect(durable.shared_task_events).toContainEqual(expect.objectContaining({ shared_task_id: 'share', kind: 'local-close', terminal: 0 }));
  } finally { worker.resume(); }
  expect(await result).toBe('DB_TRANSPORT_OUTCOME_UNKNOWN');
  expect(rollback).not.toHaveBeenCalled();
  expect(finalize).not.toHaveBeenCalled();
  expect(rows()).toEqual(durable);
  expect(worker.gate[2]).toBe(1);
}, 20000);

it('admits a stable worker deletion twice, dispatches once and finalizes its shared preparation', async () => {
  const worker = await openWorker('posted');
  worker.resume();
  await expect(remove()).resolves.toMatchObject({ status: 'deleted' });
  expect(rows().bot_profiles).toEqual([]);
  expect(rows().shared_task_events).toContainEqual(expect.objectContaining({ shared_task_id: 'share', kind: 'local-close', terminal: 1 }));
  expect(worker.gate[2]).toBe(1);
  expect(worker.gate[3]).toBe(2);
}, 20000);
