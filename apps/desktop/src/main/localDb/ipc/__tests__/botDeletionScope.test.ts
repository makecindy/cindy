import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { getTableColumns } from 'drizzle-orm';
import { createUserSession } from '../createUserSession.js';
import { setSessionOpeningModelAdmission } from '../../sessionOpening.js';
import { getSessionRowSnapshotStrict } from '../../sessionDispatchSnapshot.js';
import { queueSessionWorktreeRecycle } from '../../../worktree/recycleQueue.js';
import * as worktree from '../../../worktree/sessionRemovalRecycle.js';
import * as cache from '../../../imageCacheStore.desktop.js';
import { imAttachmentsRoot } from '../../../im/shared/inboundFileStaging.js';
import { teammateWorkspaceDir } from '../../../maker-ipc/botProjectMemory.js';
import { setSessionStatusPatchedListener } from '../sessions.js';
import { setSessionArchiveSyncRequester } from '../../sessionArchiveSync.js';
import { subscribeBotProfilesChanged } from '../../../maker-ipc/botProfilesChangedSignal.js';
import { waitForTurnChangeSetPersistence } from '../../../turn-change-set/store.js';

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
import { clearCurrentDbClient, getCurrentDbClientSnapshot, getDbClient, setCurrentDbClient } from '../../client/current.js';
import { createLifecycleDbClientManager } from '../../client/lifecycleDbClient.js';
import * as schema from '../../schema.js';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock.js';

const probe = vi.hoisted(() => ({
  close: vi.fn<(route: string) => Promise<unknown>>(),
  notice: vi.fn(),
}));
vi.mock('../../../serverApiClient.desktop.js', () => ({ serverApiFetch: probe.close }));
vi.mock('../../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://synthetic.invalid' }));
vi.mock('../../../device-link/agentNetRuntime.js', () => ({}));
vi.mock('../../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ handleSessionStatusChanged: (id: string, status: string) => probe.notice('island', id, status) }),
}));
vi.mock('../../../git-snapshot/projectGitBootstrap.js', () => ({ ensureProjectGitInitialized: async () => {} }));

const env = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => env.root, setBadgeCount: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../../device-link/agentNetSharing.js', () => ({ captureAgentNetSharingBoundaryClose: () => () => null }));
vi.mock('../../../authManager.js', () => ({
  getCurrentUserId: () => probe.close.getMockImplementation() ? getActiveAppSession().dataOwnerId : null,
  getAccessToken: () => 'synthetic',
  getActiveAuthRealm: () => 'global',
}));
vi.mock('../../../maker-ipc/register.js', () => ({}));
vi.mock('../../../maker-host/index.js', () => ({ getMakerIfReady: () => null }));
vi.mock('../../../cindy-brain/index.js', () => ({ notifyGhostSessionEvent: () => probe.notice('ghost') }));
vi.mock('../../../appearance-settings-ipc.js', () => ({ broadcastCompanionWallpapers: vi.fn() }));
vi.mock('../../../custom-wallpaper.js', () => ({ deleteCompanionWallpaper: vi.fn() }));
vi.mock('../../../maker-ipc/botRemoteResourceInvalidation.js', () => ({ broadcastBotRemoteResourceChanged: vi.fn() }));
vi.mock('../../../scheduler-host/index.desktop.js', () => ({ getScheduleStorageIfInitialized: () => null }));
vi.mock('../../../sessionTaskSummary.js', () => ({}));
vi.mock('../../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

function seed(db: Database.Database, owner: string) {
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, updated_at INTEGER,
      user_send_at INTEGER, working_dir TEXT, project_dir TEXT, worktree_path TEXT, remote_host_id TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, display_name TEXT, description TEXT, avatar TEXT,
      avatar_color TEXT, status TEXT, hidden_at INTEGER, pinned_at INTEGER, attention_reason TEXT,
      attention_at INTEGER, current_version INTEGER, canonical_session_id TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE bot_session_links (bot_id TEXT REFERENCES bot_profiles(id) ON DELETE CASCADE, session_id TEXT, role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE mcp_app_view_states (message_id TEXT, session_id TEXT);
    CREATE TABLE bot_delegations (id TEXT, target_bot_id TEXT);
    CREATE TABLE media_refs (id TEXT, ref_kind TEXT, ref_id TEXT);
    INSERT INTO sessions VALUES ('task','bot','archived',1,1,NULL,NULL,NULL,NULL);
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
  probe.close.mockReset();
  probe.notice.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setEnvironmentData(env.root, undefined);
  setSessionRouteLockImplementation(null);
  await manager.dispose('test');
  commitActiveAppSession('signed-out');
  rmSync(env.root, { recursive: true, force: true });
});

function remove(keepTaskHistory = true) {
  const service = createBotLifecycleService({
    maker: { closeSession: async () => {} } as unknown as Maker,
    withTaskInputSuspended: async (_, work) => work(),
  });
  return service.run({ botId: 'bot', action: 'delete', keepTaskHistory });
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

type Stop = 'posted' | 'transaction' | 'reply' | 'deliver';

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
      if (id && msg.id === id && msg.ok && (stop === 'reply' || stop === 'deliver')) {
        pause();
        if (stop === 'reply') process.exit(1);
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

function completeFixture(db: Database.Database) {
  const columns = db.pragma('table_info(sessions)') as { name: string }[];
  for (const col of Object.values(getTableColumns(schema.sessions))) {
    if (!columns.some(item => item.name === col.name)) db.exec('ALTER TABLE sessions ADD COLUMN "' + col.name + '"');
  }
  db.exec(`ALTER TABLE bot_session_links ADD COLUMN route_key TEXT;
    ALTER TABLE media_refs ADD COLUMN origin_session_id TEXT;
    INSERT INTO media_refs VALUES ('file', 'session-attachment', 'task', 'task');
    CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY,last_used_at INTEGER);`);
}

function put(where: string) {
  if (!where.startsWith(env.root + path.sep)) throw Error('Unexpected root');
  mkdirSync(path.dirname(where), { recursive: true });
  writeFileSync(where, 'synthetic');
  return where;
}

async function artifacts(id: string, tag: string) {
  const image = await cache.writeBuffer({ sessionId: id, buffer: Buffer.from(tag), mimeType: 'image/png' });
  return {
    image: path.join(cache.getSessionDir(id), image.filename),
    hook: put(path.join(env.root, 'hook-attachments', id, tag)),
    turn: put(path.join(env.root, 'turn-change-sets', id, tag + '.json')),
    im: put(path.join(imAttachmentsRoot(), 'plugin', 'sessions', id, tag)),
    workspace: put(path.join(teammateWorkspaceDir(ownerScopedUserDataPath(), 'bot'), tag)),
  };
}

function remains(files: Record<string, string>) {
  return Object.fromEntries(Object.entries(files).map(([name, f]) => [name, existsSync(f)]));
}

async function activeTask(id: string) {
  completeFixture(handle);
  handle.exec("DELETE FROM bot_session_links; DELETE FROM sessions; UPDATE bot_profiles SET status='active',canonical_session_id=NULL");
  handle.prepare("UPDATE media_refs SET ref_id=?, origin_session_id=? WHERE id='file'").run(id, id);
  const wd = ownerScopedUserDataPath('dialogue', id);
  put(path.join(wd, 'data'));
  setSessionOpeningModelAdmission(async body => body);
  try {
    const created = await createUserSession({ id, model: 'synthetic', workspaceKind: 'dialogue', workingDir: wd }, {
      senderId: 1, userDataDir: env.root, notifyPluginSessionCreated: vi.fn(),
    });
    expect(created.id).toBe(id);
    expect(await getSessionRowSnapshotStrict(id)).toMatchObject({ status: 'active' });
  } finally {
    setSessionOpeningModelAdmission(async () => { throw new Error('任务模型服务尚未就绪，请稍后重试'); });
  }
}

function observeCleanup() {
  const events: string[] = [];
  const record = (name: string) => { events.push(name); };
  probe.notice.mockImplementation(record);
  const unsubscribe = subscribeBotProfilesChanged(() => record('profile'));
  setSessionArchiveSyncRequester(() => record('archive'));
  setSessionStatusPatchedListener(() => record('patch'));
  const check = worktree.isSessionStillRemovable;
  vi.spyOn(worktree, 'isSessionStillRemovable').mockImplementation((...args) => {
    record('recycle-check');
    return check(...args);
  });
  vi.spyOn(worktree, 'hasRegisteredWorktreeForSession').mockReturnValue(false);
  vi.spyOn(worktree, 'recycleWorktreeForRemovedSession').mockImplementation(async () => { record('recycle'); });
  const rm = vi.spyOn(cache, 'removeSession');
  return {
    events,
    async drain() {
      await queueSessionWorktreeRecycle(async () => {});
      await withSendToSessionLock('task', async () => {});
      await waitForTurnChangeSetPersistence();
      await Promise.allSettled(rm.mock.results.map(r => r.value));
      await vi.dynamicImportSettled();
    },
    stop() {
      setSessionStatusPatchedListener(null);
      setSessionArchiveSyncRequester(null);
      unsubscribe();
    },
  };
}

it.each([
  ['switch', 'task', false],
  ['other', 'different', false],
  ['renew', 'task', false],
  ['stable', 'task', false],
  ['keep', 'task', true],
  ['stable', 'task', true],
] as const)('postcommit %s to %s with history=%s during shared closure', async (mode, id, keepTaskHistory) => {
  const changed = mode !== 'renew' && mode !== 'stable';
  if (changed) {
    await switchOwner('owner-b');
    await activeTask(id);
    await switchOwner('owner-a');
  }
  const entry = file;
  completeFixture(handle);
  const a = await artifacts('task', 'a');
  const close = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  probe.close.mockImplementation(async route => {
    close.resolve();
    await delayed.promise;
    return { status: 'closed', sharedTaskId: route.split('/').at(-2) };
  });
  const observer = observeCleanup();
  const work = remove(keepTaskHistory);
  try {
    await Promise.race([close.promise, work.then(() => { throw Error('Missing shared close request'); })]);
    const state = rows(entry);
    expect(state.bot_profiles).toHaveLength(0);
    expect(probe.close.mock.calls.some(([route]) => route.endsWith('/share/close'))).toBe(true);
    expect(state.sessions[0].status).toBe(keepTaskHistory ? 'archived' : 'deleted');
    expect(state.shared_task_events).toContainEqual(expect.objectContaining({ shared_task_id: 'share', kind: 'local-close', terminal: 1 }));
    const generation = getActiveAppSession().generation;
    if (mode !== 'stable') {
      await switchOwner(changed ? 'owner-b' : 'owner-a');
      expect(getActiveAppSession().generation).toBeGreaterThan(generation);
    }
    if (changed) expect(await getSessionRowSnapshotStrict(id)).toMatchObject({ status: 'active' });
    const b = changed ? await artifacts(id, 'b') : null;
    const before = rows();
    if (b) {
      expect(existsSync(b.image)).toBe(true);
      expect(path.dirname(a.image) === path.dirname(b.image)).toBe(id === 'task');
      expect(path.dirname(a.im)).not.toBe(path.dirname(b.im));
    }
    delayed.resolve();
    await expect(work).resolves.toMatchObject({ status: 'deleted' });
    await observer.drain();
    if (mode === 'stable') {
      await vi.waitFor(() => expect(remains(a)).toEqual({
        image: keepTaskHistory, hook: keepTaskHistory, turn: keepTaskHistory, workspace: false, im: keepTaskHistory,
      }));
      expect(observer.events).toEqual(expect.arrayContaining(['patch', 'profile', 'island', keepTaskHistory ? 'ghost' : 'recycle']));
      expect(rows().media_refs).toHaveLength(keepTaskHistory ? 1 : 0);
    } else {
      if (b) {
        expect(remains(b)).toEqual({ image: true, hook: true, turn: true, workspace: true, im: true });
        expect(rows()).toEqual(before);
      }
      expect(remains(a)).toEqual({ image: true, hook: true, turn: true, workspace: true, im: true });
      expect(rows(entry)).toEqual(state);
      expect(observer.events).toEqual([]);
    }
  } finally {
    delayed.resolve();
    await work.catch(() => {});
    observer.stop();
  }
});

it('postcommit retains the original worker through confirmation and skips stale notifications', async () => {
  const original = file;
  completeFixture(handle);
  const worker = await openWorker('deliver');
  const observer = observeCleanup();
  const work = remove(false);
  let switching: Promise<void> | undefined;
  try {
    await worker.reached(work.then(value => value.status));
    expect(rows(original).bot_profiles).toEqual([]);
    switching = switchOwner('owner-b');
    await vi.waitFor(() => expect(getCurrentDbClientSnapshot()).toBeNull());
    expect(getActiveAppSession().dataOwnerId).toBe('owner-a');
    worker.resume();
    await switching;
    await expect(work).resolves.toMatchObject({ status: 'deleted' });
    await observer.drain();
    expect(rows(original).shared_task_events).toContainEqual(expect.objectContaining({ shared_task_id: 'share', kind: 'local-close', terminal: 1 }));
    expect(worker.gate[2]).toBe(1);
    expect(observer.events).toEqual([]);
  } finally {
    worker.resume();
    await Promise.allSettled([work, switching]);
    observer.stop();
  }
}, 20000);

it('postcommit stops an image deletion already waiting for filesystem metadata across handover', async () => {
  await switchOwner('owner-b');
  await activeTask('task');
  await switchOwner('owner-a');
  completeFixture(handle);
  const original = file;
  await artifacts('task', 'a');
  const directory = statSync(cache.getSessionDir('task'), { bigint: true });
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const lstat = fs.lstat;
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    if (args[1]?.bigint !== true) return lstat(...args);
    const info = await lstat(args[0], { bigint: true });
    if (info?.ino === directory.ino && info.dev === directory.dev) {
      read.resolve();
      await resume.promise;
    }
    return info;
  });
  const observer = observeCleanup();
  const work = remove(false);
  try {
    await read.promise;
    expect(rows(original).bot_profiles).toEqual([]);
    await switchOwner('owner-b');
    expect(await getSessionRowSnapshotStrict('task')).toMatchObject({ status: 'active' });
    const b = await cache.writeBuffer({ sessionId: 'task', buffer: Buffer.from('b'), mimeType: 'image/png' });
    resume.resolve();
    await work;
    await observer.drain();
    expect(readFileSync(path.join(cache.getSessionDir('task'), b.filename), 'utf8')).toBe('b');
  } finally {
    resume.resolve();
    await work.catch(() => {});
    observer.stop();
  }
}, 15000);

it('postcommit drains an already dispatched recursive hook removal before installing the next account', async () => {
  completeFixture(handle);
  const a = await artifacts('task', 'a');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rm = fs.rm;
  vi.spyOn(fs, 'rm').mockImplementation(async (where, options) => {
    if (where === path.dirname(a.hook)) {
      entered.resolve();
      await resume.promise;
    }
    return rm(where, options);
  });
  const observer = observeCleanup();
  const work = remove(false);
  let switching: Promise<void> | undefined;
  try {
    await entered.promise;
    expect(rows().bot_profiles).toEqual([]);
    switching = switchOwner('owner-b');
    await vi.waitFor(() => expect(getCurrentDbClientSnapshot()).toBeNull());
    expect(getActiveAppSession().dataOwnerId).toBe('owner-a');
    resume.resolve();
    await switching;
    await work;
    expect(existsSync(a.hook)).toBe(false);
    await activeTask('task');
    const b = put(path.join(path.dirname(a.hook), 'b'));
    await observer.drain();
    expect(readFileSync(b, 'utf8')).toBe('synthetic');
  } finally {
    resume.resolve();
    await Promise.allSettled([work, switching]);
    observer.stop();
  }
}, 15000);
