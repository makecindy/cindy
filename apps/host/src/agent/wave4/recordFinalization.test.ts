import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { set as registerWorktree, getForRead } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { readRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { bindHostedSessionProvider, getHostedSessionSignal } from '../../../../desktop/src/main/maker-host/session-provider-store.js';
import { createSessionRuntimeCleanup } from '../../../../desktop/src/main/maker-ipc/sessionRuntimeProjection.js';
import { bindHostSessionRuntimeHooks } from '../runtime-selection.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { startHostSharedTasks } from '../../assembly/shared-tasks-stage5.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { createRecordFinalization, type RecordFinalizationSources } from './recordFinalization.js';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../../desktop/src/main/logger.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { currentSessionCreationSignal, runSessionCreationAttempt } from '../../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { assembleAccountRecordOperations, type RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { createEventHub } from '../../events.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostOrca } from '../orca.js';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { createRecordEffects } from './recordEffects.js';
import { createSessionRecordExecutionRuntime,
  type SessionRecordRuntimePorts } from './sessionRecordExecutionRuntime.js';

const key = 'local-db:sessions:patch-meta';

function unexpected(): never { throw new Error('Unexpected operation'); }

let migrated: Buffer | undefined;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'record-effects-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const ownerId = 'record-owner';
  const state = { held: false, generation: 0, connected: true, afterCommit() {} };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const file = ownerDatabasePath(profile, ownerId);
  if (migrated) fs.writeFileSync(file, migrated);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = opened.db;
  migrated ??= raw.serialize();
  const client = createDbClientForHandle(opened);
  const member = client.withMemberDatabase!;
  client.withMemberDatabase = work => {
    const result = member(work);
    state.afterCommit();
    return result;
  };
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); raw.close(); });
  t.after(bindTaskRestoreRetention());
  const insert = raw.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,?,'desktop','project','cc',?,?)");
  for (const id of ['s', 'plain', 'unused', 'archived']) insert.run(id, id, root, root, id === 'archived' ? 'archived' : 'active', Date.now(), Date.now());
  raw.exec("CREATE TABLE transitions(id TEXT); CREATE TRIGGER count_archives AFTER UPDATE OF status ON sessions WHEN new.status='archived' BEGIN INSERT INTO transitions VALUES(new.id); END;");
  const accountDirectory = ownerScopedUserDataPath();
  fs.mkdirSync(accountDirectory, { recursive: true });
  const original = getCurrentDbClientSnapshot()!;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const current = (): RecordOwner => ({ ownerId, generation, accountDirectory, clientEpoch: original.clientEpoch,
    profile, db: client, lease: gate.admission, holdGeneration: state.generation });
  const hub = createEventHub();
  const events: Record<string, unknown>[] = [];
  t.after(hub.subscribe((event: Record<string, unknown>) => { events.push(event); }));
  const ports: SessionRecordRuntimePorts = { current, busy: () => false, ...createRecordEffects({ publish: event => hub.publish(event) }) };
  const effects: string[] = [];
  Object.assign(ports, {
    titleWritten() { effects.push('title'); },
    linkedCleanup: () => async () => { effects.push('linked'); },
    async recycle() { effects.push('recycle'); },
    async closeShared() { effects.push('shared'); },
    statusChanged() { effects.push('status'); },
    async finish() { effects.push('finish'); },
  });
  const capture = createSessionRecordExecutionRuntime(ports);
  const controller = new AbortController();
  const replies: (() => boolean)[] = [];
  function attach<K extends Parameters<ReturnType<typeof createRecordFinalization>>[0] = typeof key>(
    channel: K = key as K, open: (channel: K, request: Parameters<typeof capture>[1]) => ReturnType<typeof capture> = capture,
  ) {
    const binding = open(channel, {
      document: {}, origin: 'document', signal: controller.signal, sharedTask: false, registerReplyCheck: check => replies.push(check),
      assertAuthorized(actual) { assert.equal(actual, channel); if (!state.connected) throw new Error('disconnected'); },
    });
    const operations = assembleAccountRecordOperations(current, () => ({
      records: { ...binding.records, assertTopicWriter: unexpected, ensureTopic: unexpected, listTopics: unexpected,
        projectAccess: unexpected, updateProfile: unexpected, approveAdditions: unexpected,
        generateDraft: unexpected, generateAvatar: unexpected },
      shares: { prepareUnlock: unexpected, cancel: unexpected, commit: unexpected, observeCommitted: unexpected },
      outbox: { now: Date.now, assertMediaAvailable: unexpected, withMediaLock: unexpected },
    }));
    return operations.attach(binding.caller)[channel];
  }
  function cold<T>(read: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return read(db); } finally { db.close(); }
  }
  return { root, ownerId, hub, ports, profile, accountDirectory, raw, client, state, events, effects, attach, replies, cold, controller, release: gate.release,
    hold() { state.held = true; state.generation++; },
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }),
    reinstall: () => setCurrentDbClient(client, ownerId) };
}

test('a rejected terminal write rolls back the title and leaves the original creation and worktree alone', async t => {
  const f = await fixture(t);
  f.raw.exec("CREATE TRIGGER refuse BEFORE UPDATE OF status ON sessions WHEN NEW.status='archived' BEGIN SELECT RAISE(ABORT,'reject archive'); END;");
  const pending = Promise.withResolvers<void>();
  let original: AbortSignal | undefined;
  const creation = runSessionCreationAttempt('s', () => f.client, () => {
    original = currentSessionCreationSignal('s');
    return pending.promise;
  }).catch(() => {});
  try {
    const patch = f.attach();
    await assert.rejects(patch('s', { title: 'after', status: 'archived' }));
    const read = () => f.cold(db => db.prepare("SELECT title,status FROM sessions WHERE id='s'").get());
    assert.deepEqual({ ...read() }, { title: 's', status: 'active' });
    assert.equal(original?.aborted, false);
    assert.deepEqual(f.effects, []);
    assert.equal(f.events.length, 0);
    f.raw.exec('DROP TRIGGER refuse');
    f.raw.exec("CREATE TRIGGER refuse_title BEFORE UPDATE OF title ON sessions WHEN NEW.title='after' BEGIN SELECT RAISE(ABORT,'reject metadata'); END;");
    await assert.rejects(patch('s', { title: 'after', status: 'archived' }));
    assert.deepEqual({ ...read() }, { title: 's', status: 'active' });
    assert.deepEqual(f.effects, []);
    assert.equal(original?.aborted, false);
    f.raw.exec('DROP TRIGGER refuse_title');
    await patch('s', { title: 'after', status: 'archived' });
    assert.deepEqual({ ...read() }, { title: 'after', status: 'archived' });
    assert.equal(original?.aborted, true);
    assert.equal(f.effects.filter(kind => kind === 'title').length, 1);
    assert.equal(f.effects.filter(kind => kind === 'recycle').length, 1);
  } finally { pending.resolve(); await creation; }
});

test('a committed linked archive survives hold and two fresh windows settle it once', async t => {
  const f = await fixture(t);
  f.raw.exec("UPDATE sessions SET source='side-chat',side_chat_promoted=1,parent_session_id='s',orca_role='lead' WHERE id='plain'");
  const archive = { status: 'archived', archiveSideChatParentId: 's' };
  const state = () => f.cold(db => db.prepare("SELECT status,side_chat_close_pending,orca_role FROM sessions WHERE id='plain'").get());
  f.state.afterCommit = f.hold;
  const result = await f.attach()('plain', archive) as { status: string; orcaRole: string | null };
  assert.equal(result.status, 'archived');
  assert.equal(result.orcaRole, 'lead');
  assert.equal(f.state.held, true);
  assert.equal(f.replies.at(-1)!(), true);
  assert.deepEqual({ ...state() }, { status: 'archived', side_chat_close_pending: 1, orca_role: 'lead' });
  assert.deepEqual(f.effects, []);
  f.state.afterCommit = () => {};
  f.state.held = false;
  await Promise.all([f.attach()('plain', archive), f.attach()('plain', archive)]);
  assert.deepEqual({ ...state() }, { status: 'archived', side_chat_close_pending: 0, orca_role: null });
  assert.deepEqual(f.effects, ['linked']);
  assert.equal(f.cold(db => db.prepare("SELECT count(*) AS n FROM transitions WHERE id='plain'").get()?.n), 1);
});

test('a hold before admission leaves the session unchanged and loss after commit refuses delivery', async t => {
  for (const boundary of ['release', 'switchOwner', 'reinstall', 'retire'] as const) {
    await t.test(boundary, async child => {
      const f = await fixture(child);
      f.hold();
      await assert.rejects(async () => f.attach()('s', { status: 'archived', title: 'after' }));
      assert.equal(f.cold(db => db.prepare("SELECT title FROM sessions WHERE id='s'").get()?.title), 's');
      f.state.held = false;
      f.state.afterCommit = boundary === 'retire' ? () => f.controller.abort() : f[boundary];
      await assert.rejects(async () => f.attach()('s', { status: 'archived', title: 'after' }));
      assert.equal(f.cold(db => db.prepare("SELECT status FROM sessions WHERE id='s'").get()?.status), 'archived');
      assert.equal(f.replies.at(-1)!(), false);
      assert.deepEqual(f.effects, []);
    });
  }
});

test('a linked team keeps the lead until its SQLite settlement succeeds and two retries clear it once', async t => {
  const f = await fixture(t);
  const original = getCurrentDbClientSnapshot();
  const orca = createHostOrca({
    profileDir: f.profile, ownerDir: f.accountDirectory, getMaker: () => undefined,
    current: () => getCurrentDbClientSnapshot() === original,
    input: { assertOrcaDispatchAllowed: () => f.ports.current()!.lease!.assertCurrent(), profileHoldGeneration: () => f.state.generation },
    selection: { pendingSwitches: new Map() }, selfDeviceId: () => 'host', publish: () => {}, t: (key: string) => key,
  } as unknown as Parameters<typeof createHostOrca>[0]);
  try {
    f.ports.linkedCleanup = () => async (id, check) => {
      await check();
      await orca.endTeam(id, () => f.ports.current()!.lease!.assertCurrent());
    };
    f.raw.exec(`UPDATE sessions SET source='side-chat',side_chat_promoted=1,parent_session_id='s',orca_role='lead' WHERE id='plain';
      UPDATE sessions SET orca_role='lead' WHERE id='unused';
      CREATE TABLE role_writes(id TEXT,pending INTEGER);
      CREATE TRIGGER roles AFTER UPDATE OF orca_role ON sessions BEGIN INSERT INTO role_writes VALUES(new.id,new.side_chat_close_pending); END;
      CREATE TRIGGER refuse_finish BEFORE UPDATE OF side_chat_close_pending ON sessions
        WHEN new.id='plain' AND old.side_chat_close_pending=1 AND new.side_chat_close_pending=0
        BEGIN SELECT RAISE(ABORT,'refused settlement'); END`);
    const close = () => f.attach()('plain', { status: 'archived', archiveSideChatParentId: 's' });
    await assert.rejects(close(), /refused settlement/);
    const row = () => f.cold(db => ({ ...db.prepare("SELECT status,side_chat_close_pending,orca_role FROM sessions WHERE id='plain'").get() }));
    assert.deepEqual(row(), { status: 'archived', side_chat_close_pending: 1, orca_role: 'lead' });
    assert.equal(f.raw.prepare('SELECT count(*) FROM role_writes').pluck().get(), 0);
    f.raw.exec('DROP TRIGGER refuse_finish');
    await Promise.all([close(), close()]);
    assert.deepEqual(row(), { status: 'archived', side_chat_close_pending: 0, orca_role: null });
    assert.deepEqual(f.raw.prepare("SELECT pending FROM role_writes WHERE id='plain'").pluck().all(), [0]);
    await orca.endTeam('unused');
    assert.equal(f.raw.prepare("SELECT orca_role FROM sessions WHERE id='unused'").pluck().get(), null);
    assert.equal(f.raw.prepare("SELECT count(*) FROM role_writes WHERE id='unused'").pluck().get(), 1);
  } finally {
    await orca.close();
  }
});

test('a writer held immediately after commit leaves the new provider binding intact', async t => {
  const f = await fixture(t);
  let broadcasts = 0;
  let quietArchiveCancellations = 0;
  const unbind = bindHostSessionRuntimeHooks({
    sessionRuntimeProjector: () => ({}),
    sessionRuntimeCleanup: createSessionRuntimeCleanup({
      cancelDeferredQuietArchive: () => { quietArchiveCancellations++; },
      cancelPendingRemoteStart() {}, discardWorkingDirectoryRecovery() {}, clearDeferredCredentialSelection() {},
      broadcastSessionRuntimeProjection: async () => { broadcasts++; }, log: { debug() {} },
    }),
  });
  let binding: ReturnType<typeof bindHostedSessionProvider> | undefined;
  let signal: AbortSignal | undefined;
  try {
    f.state.afterCommit = () => {
      f.state.afterCommit = () => {};
      f.hold();
      binding = bindHostedSessionProvider('s', 'provider', () => true);
      signal = getHostedSessionSignal('s');
    };
    await f.attach()('s', { title: 'after', status: 'archived' });
    assert.equal(f.cold(db => db.prepare("SELECT status FROM sessions WHERE id='s'").get()?.status), 'archived');
    assert.equal(f.replies.at(-1)!(), true);
    assert.equal(signal?.aborted, false);
    assert.equal(broadcasts, 0);
    assert.equal(quietArchiveCancellations, 0);
  } finally { unbind(); binding?.release(); }
});

function repository(f: Pick<Awaited<ReturnType<typeof fixture>>, 'root' | 'raw' | 'ownerId'>) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: f.root, stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(f.root, 'base.txt'), 'original');
  git('add', 'base.txt');
  git('commit', '-m', 'fixture');
  return async function checkout(id: string) {
    const directory = path.join(f.root, '.cindy-worktrees', id);
    git('worktree', 'add', '-b', 'cindy/' + id, directory, 'main');
    await registerWorktree(id, { sessionId: id, generation: 'first-' + id, name: id, baseRepo: f.root, path: directory,
      sourceBranch: 'main', branch: 'cindy/' + id, createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: f.ownerId } },
    undefined, { syncDb: false });
    f.raw.prepare('UPDATE sessions SET worktree_path=? WHERE id=?').run(directory, id);
    return directory;
  };
}

test('committed task finalization reconciles shared access, checkouts, tool results and deleted children', async t => {
  const f = await fixture(t);
  const owner = f.ports.current()!;
  const snapshots = [{ sharedTaskId: 'share', sessionId: 's', ownerAccountId: f.ownerId, hostDeviceId: 'device',
    status: 'active', revision: 1, title: 'Shared', guests: [] }];
  const closed: string[] = [];
  const callback: string[] = [];
  const shared = await startHostSharedTasks({
    profile: f.profile, owner: f.ownerId, deviceId: 'device', admission: owner.lease!, db: f.client,
    assertOwner() { assert.equal(getCurrentDbClientSnapshot()?.client, f.client); },
    settings: createDeviceLinkSettingsStore({ getUserDataDir: () => f.profile, preserveUnreadable: true, withAvailabilityPolicyMutation: async (_scope, run) => run() }),
    credentials: { encrypt: unexpected, decrypt: unexpected },
    network: { realm: 'global', serverRoot: 'https://fixture.invalid', member: () => null, service: () => null,
      allowLegacy: () => true, encryptedActive: () => false, app: 'cindy', displayName: () => 'Test',
      identityCard: unexpected, createWebSocket: unexpected, fetch: unexpected, async legacyRequest(url) {
        if (url.endsWith('/shared-tasks')) return { sharedTasks: snapshots };
        if (url.endsWith('/share')) return snapshots[0];
        if (url.endsWith('/share/close')) return { sharedTaskId: 'share', status: 'closed' };
        return unexpected();
      } },
    async connect(check) {
      check(f.ownerId, 'device', 'global');
      return { owner: f.ownerId, realm: 'global', generation: () => 1, deviceId: () => 'device', hasCapability: () => true,
        close: async () => {}, scoped: { open: unexpected, session: unexpected, close: unexpected } };
    },
    queue: () => undefined, interaction: () => undefined, revoke: id => closed.push(id), changed() {}, refreshFailed: unexpected,
  });
  try {
    fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
      version: 1, phase: 'stable', ownerId: f.ownerId, transitionId: 'record-test', updatedAt: Date.now(),
    }));
    const worktrees = createHostWorktreeLifecycle(f.profile);
    const sources: RecordFinalizationSources = {
      busy: () => false, current: f.ports.current, worktrees, shared,
      orca: { endTeam: unexpected }, closeRuntime: unexpected, publish: f.hub.publish,
      markManuallyRenamed: id => callback.push('title:' + id), pinned: id => callback.push('pinned:' + id),
      async drainHistories() {}, async clearAttention(id) { callback.push('attention:' + id); },
      async softDelete(id, check) { check(); callback.push('deleted:' + id); },
    };
    const open = createRecordFinalization(sources);
    const patch = () => f.attach(key, open);
    const archive = () => f.attach('local-db:sessions:project-archive', open);
    const discard = () => f.attach('local-db:sessions:discard-unused', open);
    const checkout = repository(f);
    const kept = await checkout('plain');
    const action = { directory: f.root, operation: 'apply', action: 'archiveOnRemoval', sessionId: 'plain' } as const;
    sources.busy = id => id === 'plain';
    assert.equal(await archive()(action), 'running');
    sources.busy = () => false;
    assert.equal(await archive()(action), 'updated');
    assert.equal((await readRecycleRecord(kept))?.retryPolicy?.state, 'kept');
    assert.equal(fs.readFileSync(path.join(kept, 'base.txt'), 'utf8'), 'original');
    const replaced = await checkout('archived');
    f.raw.exec("UPDATE sessions SET status='active' WHERE id='archived'");
    f.state.afterCommit = () => {
      f.state.afterCommit = () => {};
      fs.renameSync(replaced, replaced + '-original');
      fs.mkdirSync(replaced);
      fs.writeFileSync(path.join(replaced, 'successor.txt'), 'successor');
    };
    await patch()('archived', { title: 'renamed', status: 'archived' });
    assert.equal(f.cold(db => db.prepare("SELECT status FROM sessions WHERE id='archived'").get()?.status), 'archived');
    assert.equal(f.events.filter(e => e.sessionId === 'archived' && e.status === 'archived').length, 1);
    assert.equal(getForRead('archived')?.generation, 'first-archived');
    assert.equal(fs.readFileSync(path.join(replaced + '-original', 'base.txt'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(replaced, 'successor.txt'), 'utf8'), 'successor');
    assert.equal(await readRecycleRecord(replaced), null);
    const gone = await checkout('unused');
    await discard()('unused');
    assert.equal(fs.existsSync(gone), false, JSON.stringify(await readRecycleRecord(gone)));
    assert.equal(getForRead('unused'), null);
    await patch()('s', { title: 'new title', pinnedAt: new Date().toISOString() });
    assert.ok(callback.includes('title:s') && callback.includes('pinned:s'));
    f.raw.exec("INSERT INTO sessions(id,title,status,source,parent_session_id,created_at,updated_at) VALUES('child','child','active','side-chat','s',1,1)");
    f.raw.exec("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES('tool','tool','s','tool_result','tool-output',1)");
    await assert.rejects(discard()('s'));
    await patch()('s', { status: 'archived' });
    assert.equal(f.cold(db => db.prepare("SELECT json_extract(content,'$.type') AS kind FROM messages WHERE client_id='tool'").get()?.kind), 'tool_result_compacted');
    await patch()('s', { status: 'deleted' });
    assert.deepEqual(callback.filter(x => x.startsWith('attention:')), ['attention:unused', 'attention:s', 'attention:child']);
    assert.deepEqual(callback.filter(x => x.startsWith('deleted:')), ['deleted:unused', 'deleted:s', 'deleted:child']);
    assert.equal(f.events.filter(e => e.sessionId === 'child' && e.status === 'deleted').length, 1);
    assert.equal(f.cold(db => db.prepare("SELECT terminal FROM shared_task_events WHERE shared_task_id='share' AND kind='local-close'").get()?.terminal), 1);
    assert.ok(closed.includes('share'));
  } finally { await shared.stop(); }
});

test('tasks removed with their companion are finished one by one, and one failure never stops the rest', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: f.ownerId, transitionId: 'record-test', updatedAt: Date.now(),
  }));
  const done: string[] = [];
  let broken = '';
  const shared = { async withSessionDeletion(_scope: unknown, id: string, run: (check: () => void) => Promise<void>) {
    if (id === broken) throw new Error('shared service offline');
    await run(() => {});
    done.push('shared:' + id);
  } } as unknown as RecordFinalizationSources['shared'];
  const open = createRecordFinalization({
    busy: () => false, current: f.ports.current, worktrees: createHostWorktreeLifecycle(f.profile), shared,
    orca: { endTeam: unexpected }, closeRuntime: unexpected, publish: f.hub.publish, markManuallyRenamed: unexpected, pinned: unexpected,
    async drainHistories() {}, async clearAttention(id) { done.push('attention:' + id); }, async softDelete(id) { done.push('files:' + id); },
  });
  const finish = async (tasks: Array<{ id: string; status: string }>, recycleWorktrees: boolean, guard = () => {}) => {
    let removed!: ReturnType<typeof open>['finishRemoved'];
    f.attach(key, (channel, request) => { const binding = open(channel, request); removed = binding.finishRemoved; return binding; });
    done.length = 0;
    await removed(tasks, recycleWorktrees, guard);
    return [...done];
  };
  const checkout = repository(f);
  const recycled = await checkout('plain'), kept = await checkout('unused'), archived = await checkout('archived');
  f.raw.exec("UPDATE sessions SET status='deleted' WHERE id IN ('plain','unused')");

  broken = 'unused';
  assert.deepEqual(await finish([{ id: 'unused', status: 'deleted' }, { id: 'plain', status: 'deleted' },
    { id: 'archived', status: 'archived' }, { id: 's', status: 'active' }], true),
  ['shared:plain', 'attention:plain', 'files:plain', 'shared:archived']);
  assert.equal(fs.existsSync(recycled), false);
  assert.equal(getForRead('plain'), null);
  assert.ok(fs.existsSync(archived), 'an archived task keeps its worktree');

  broken = '';
  assert.deepEqual(await finish([{ id: 'unused', status: 'deleted' }], false), ['shared:unused', 'attention:unused', 'files:unused']);
  assert.equal(fs.readFileSync(path.join(kept, 'base.txt'), 'utf8'), 'original');
  assert.equal((await readRecycleRecord(kept))?.retryPolicy?.state, 'kept');

  await assert.rejects(finish([{ id: 'unused', status: 'deleted' }], true, () => { throw new Error('account changed'); }), /account changed/);
  assert.deepEqual(done, []);
  assert.ok(fs.existsSync(kept));
});

async function worktreeFixture(t: TestContext) {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: f.ownerId, transitionId: 'record-test', updatedAt: Date.now(),
  }));
  const running = new Set<string>();
  const sources: RecordFinalizationSources = {
    busy: id => running.has(id), current: f.ports.current, worktrees: createHostWorktreeLifecycle(f.profile),
    shared: { withSessionDeletion: (_caller, _id, remove) => remove(() => {}) },
    orca: { endTeam: async () => ({ ok: true, endedWorkers: 0 }) as never },
    async closeRuntime(id) { running.delete(id); },
    publish: f.hub.publish, markManuallyRenamed() {}, pinned() {}, async drainHistories() {},
    async clearAttention() {}, async softDelete(_id, check) { check(); },
  };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: f.root, stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(f.root, 'base.txt'), 'original');
  git('add', 'base.txt');
  git('commit', '-m', 'fixture');
  async function checkout(id: string, register = true) {
    const directory = path.join(f.root, '.cindy-worktrees', id);
    git('worktree', 'add', '-b', 'cindy/' + id, directory, 'main');
    fs.writeFileSync(path.join(directory, 'base.txt'), 'edited in ' + id);
    f.raw.prepare('UPDATE sessions SET working_dir=?, worktree_path=? WHERE id=?').run(directory, directory, id);
    if (register) await registerWorktree(id, { sessionId: id, generation: 'first-' + id, name: id, baseRepo: f.root, path: directory,
      sourceBranch: 'main', branch: 'cindy/' + id, createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: f.ownerId } },
    undefined, { syncDb: false });
    return directory;
  }
  const open = createRecordFinalization(sources);
  return { ...f, running, sources, git, checkout, registry: path.join(f.profile, 'worktrees.json'),
    patch: (id: string, changes: Record<string, unknown>) => f.attach(key, open)(id, changes),
    archiveProject: (action: 'archive' | 'archiveOnRemoval', sessionId: string) =>
      f.attach('local-db:sessions:project-archive', open)({ directory: f.root, operation: 'apply', action, sessionId }),
    sideChat(directory: string, promoted: 0 | 1) {
      f.raw.prepare("UPDATE sessions SET source='side-chat',side_chat_promoted=?,parent_session_id='s',working_dir=? WHERE id='plain'").run(promoted, directory);
    },
    task: (id: string) => ({ ...f.cold(db => db.prepare('SELECT status, side_chat_close_pending AS pending FROM sessions WHERE id=?').get(id)) }),
    file: (directory: string) => fs.readFileSync(path.join(directory, 'base.txt'), 'utf8') };
}

const closeSideChat = { status: 'archived', archiveSideChatParentId: 's' };

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-finalization-log-'));
after(() => fs.rmSync(logDir, { recursive: true, force: true }));

test('archiving a project skips recycling for tasks without a worktree registration', async t => {
  initLogger({ isDev: false, level: 'warn', logDir });
  flushMainLogSync({ enterSyncMode: true });
  const leftBehind = () => fs.readFileSync(getCurrentMainLogPath(), 'utf8').split('unregistered task worktree left in place').length - 1;
  for (const action of ['archive', 'archiveOnRemoval'] as const) for (const remains of [false, true]) {
    await t.test(`${action}, directory ${remains ? 'left behind' : 'removed'}`, async child => {
      const f = await worktreeFixture(child);
      const directory = await f.checkout('plain', false);
      if (!remains) f.git('worktree', 'remove', '--force', directory);
      const logged = leftBehind();
      assert.equal(await f.archiveProject(action, 'plain'), 'updated');
      assert.deepEqual(f.task('plain'), { status: 'archived', pending: 0 });
      assert.equal(fs.existsSync(directory), remains);
      if (remains) assert.equal(f.file(directory), 'edited in plain');
      assert.equal(await readRecycleRecord(directory), null);
      assert.equal(leftBehind() - logged, remains ? 1 : 0);
    });
  }
});

test('closing a promoted side chat leaves the worktree registered to its parent alone', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('s');
  f.sideChat(directory, 1);
  f.running.add('plain');
  const registry = fs.readFileSync(f.registry, 'utf8');
  await f.patch('plain', closeSideChat);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'archived', pending: 0 });
  assert.deepEqual(f.task('s'), { status: 'active', pending: 0 });
  assert.equal(f.file(directory), 'edited in s');
  assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
  assert.equal(await readRecycleRecord(directory), null);
});

test('deleting a task also deletes a side chat that shares its worktree', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('s');
  f.sideChat(directory, 0);
  await f.patch('s', { status: 'deleted' });
  assert.equal(f.task('s').status, 'deleted');
  assert.equal(f.task('plain').status, 'deleted');
  assert.equal(getForRead('s'), null);
});

test('failed worktree reads log only controlled registry diagnostics', async t => {
  initLogger({ isDev: false, level: 'warn', logDir });
  flushMainLogSync({ enterSyncMode: true });
  const f = await worktreeFixture(t);
  const log = () => fs.readFileSync(getCurrentMainLogPath(), 'utf8');
  for (const [stage, code, content] of [
    ['type', 'NOT_FILE', null], ['parse', 'INVALID_JSON', 'private-fixture-text'], ['validate', 'INVALID_REGISTRY', '{}'],
  ] as const) {
    if (content === null) fs.mkdirSync(f.registry);
    else fs.writeFileSync(f.registry, content);
    const before = log().length;
    await assert.rejects(f.patch('plain', { status: 'archived' }), /PRECONDITION_FAILED.*Worktree registrations are unavailable/);
    flushMainLogSync({ enterSyncMode: true });
    const lines = log().slice(before).split('\n').filter(line => line.includes('worktree registry read failed'));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(stage) && lines[0].includes(code));
    assert.doesNotMatch(lines[0], /record-effects-|worktrees.json|private-fixture-text|SyntaxError|Unexpected token|invalid worktree registry/i);
    if (content === null) fs.rmdirSync(f.registry);
    else fs.unlinkSync(f.registry);
    assert.equal(f.task('plain').status, 'active');
  }
});

test('distinguishes missing registrations from damaged or transferring registrations', async t => {
  const states: Record<string, (file: string, entry: Record<string, unknown>) => void> = {
    missing() {},
    'valid empty table': file => fs.writeFileSync(file, '{"worktrees":{}}'),
    'missing table': file => fs.writeFileSync(file, '{}'),
    'misspelled table': (file, entry) => fs.writeFileSync(file, JSON.stringify({ worktree: { plain: entry } })),
    'invalid backup alone': file => fs.writeFileSync(file + '.bak', '{}'),
    'valid backup during transfer': (file, entry) => fs.writeFileSync(file + '.bak', JSON.stringify({
      worktrees: { plain: { ...entry, pendingSessionTransfer: { sessionId: 'other', delegationId: 'd', requestingBotId: 'b' } } },
    })),
    unreadable: file => fs.mkdirSync(file),
    truncated: (file, entry) => fs.writeFileSync(file, JSON.stringify({ worktrees: { plain: entry } }).slice(0, 60)),
    empty: file => fs.writeFileSync(file, ''),
    'not a registry': file => fs.writeFileSync(file, JSON.stringify({ worktrees: [] })),
    'null entry': file => fs.writeFileSync(file, JSON.stringify({ worktrees: { plain: null } })),
    'entry without a path': file => fs.writeFileSync(file, JSON.stringify({ worktrees: { plain: { sessionId: 'plain' } } })),
    'entry under another key': (file, entry) => fs.writeFileSync(file, JSON.stringify({ worktrees: { other: entry } })),
    'transfer to this task': (file, entry) => fs.writeFileSync(file, JSON.stringify({ worktrees: { other: { ...entry, sessionId: 'other',
      pendingSessionTransfer: { sessionId: 'plain', delegationId: 'd', requestingBotId: 'b' } } } })),
    'damaged transfer to this task': (file, entry) => fs.writeFileSync(file, JSON.stringify({ worktrees: { plain: entry,
      other: { pendingSessionTransfer: { sessionId: 'plain' } } } })),
  };
  for (const [name, damage] of Object.entries(states)) await t.test(name, async child => {
    const f = await worktreeFixture(child);
    const directory = await f.checkout('plain');
    const entry = getForRead('plain')!;
    fs.rmSync(f.registry);
    damage(f.registry, { ...entry });
    const absent = name === 'missing' || name === 'valid empty table';
    if (absent) await f.patch('plain', { status: 'archived' });
    else await assert.rejects(f.archiveProject('archive', 'plain'), /PRECONDITION_FAILED.*Worktree registration/);
    assert.deepEqual(f.task('plain'), { status: absent ? 'archived' : 'active', pending: 0 });
    if (name.includes('backup')) assert.equal(fs.existsSync(f.registry), false);
    assert.equal(f.file(directory), 'edited in plain');
    assert.equal(await readRecycleRecord(directory), null);
  });
});

test('closing a running side chat stops it before archiving and then recycles its own worktree', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  f.sideChat(directory, 1);
  f.running.add('plain');
  const stops: unknown[] = [];
  f.sources.closeRuntime = async id => {
    if (f.running.delete(id)) stops.push({ ...f.task(id), file: f.file(directory), journal: await readRecycleRecord(directory) });
  };
  await f.patch('plain', closeSideChat);
  assert.deepEqual(stops, [{ status: 'active', pending: 0, file: 'edited in plain', journal: null }]);
  assert.deepEqual(f.task('plain'), { status: 'archived', pending: 0 });
  assert.equal(fs.existsSync(directory), false);
  assert.equal(getForRead('plain'), null);
  assert.equal((await readRecycleRecord(directory))?.phase, 'removed');
});

test('a side chat that cannot be stopped stays active and can be closed again', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  f.sideChat(directory, 1);
  f.running.add('plain');
  const stops: string[] = [];
  const close = f.sources.closeRuntime;
  const untouched = async () => {
    assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
    assert.equal(f.file(directory), 'edited in plain');
    assert.equal(getForRead('plain')?.generation, 'first-plain');
    assert.equal(await readRecycleRecord(directory), null);
  };
  f.sources.closeRuntime = async id => { stops.push(id); throw new Error('stop failed'); };
  await assert.rejects(f.patch('plain', closeSideChat), /stop failed/);
  await untouched();
  f.sources.closeRuntime = async id => { stops.push(id); };
  await assert.rejects(f.patch('plain', closeSideChat), /Session is busy/);
  await untouched();
  assert.equal(stops.length, 2);
  for (const changes of [{ status: 'archived' }, { status: 'deleted', deleteTarget: 'task' },
    { status: 'archived', archiveSideChatParentId: 'unused' }, { ...closeSideChat, title: 'renamed' }]) {
    await assert.rejects(f.patch('plain', changes), /Session is busy/);
    await untouched();
  }
  assert.equal(stops.length, 2);
  f.sources.closeRuntime = close;
  await f.patch('plain', closeSideChat);
  assert.deepEqual(f.task('plain'), { status: 'archived', pending: 0 });
  assert.equal(fs.existsSync(directory), false);
});

test('a running side chat is not stopped when its registration cannot be verified', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain')!;
  const other = { ...entry, sessionId: 'other' };
  const transfer = { sessionId: 'plain', delegationId: 'd', requestingBotId: 'b' };
  f.sideChat(directory, 1);
  f.running.add('plain');
  const stops: string[] = [];
  f.sources.closeRuntime = async id => { stops.push(id); f.running.delete(id); };
  for (const [name, worktrees] of Object.entries({
    'missing table': undefined,
    'wrong key': { plain: other },
    'wrong owner': { plain: { ...entry, ownerStamp: { dataOwnerId: 'other' } } },
    'wrong path': { plain: { ...entry, path: directory + '-other' } },
    'missing generation': { plain: { ...entry, generation: undefined } },
    'another registration': { plain: entry, other },
    'transferring away': { plain: { ...entry, pendingSessionTransfer: { ...transfer, sessionId: 'other' } } },
    'receiving a transfer': { other: { ...other, pendingSessionTransfer: transfer } },
    'receiving with an existing registration': { plain: entry, other: { ...other, path: directory + '-other', pendingSessionTransfer: transfer } },
  })) {
    const original = JSON.stringify({ worktrees });
    fs.writeFileSync(f.registry, original);
    await assert.rejects(f.patch('plain', closeSideChat), /PRECONDITION_FAILED/, name);
    assert.deepEqual(stops, [], name);
    assert.equal(f.running.has('plain'), true);
    assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
    assert.equal(fs.readFileSync(f.registry, 'utf8'), original);
    assert.equal(f.file(directory), 'edited in plain');
    assert.equal(await readRecycleRecord(directory), null);
  }
});

test('a transfer started during stop blocks the subsequent side chat archive', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain')!;
  f.sideChat(directory, 1);
  f.running.add('plain');
  f.sources.closeRuntime = async id => {
    f.running.delete(id);
    fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: { ...entry,
      pendingSessionTransfer: { sessionId: 'other', delegationId: 'd', requestingBotId: 'b' } } } }));
  };
  await assert.rejects(f.patch('plain', closeSideChat), /Worktree registration is changing/);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(f.file(directory), 'edited in plain');
  assert.equal(await readRecycleRecord(directory), null);
});

test('a side chat whose generation is replaced during stop is not archived or recycled', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain')!;
  f.sideChat(directory, 1);
  f.running.add('plain');
  const replaced = JSON.stringify({ worktrees: { plain: { ...entry, generation: 'second-plain' } } });
  f.sources.closeRuntime = async id => {
    f.running.delete(id);
    fs.writeFileSync(f.registry, replaced);
    fs.writeFileSync(path.join(directory, 'base.txt'), 'edited in second generation');
  };
  await assert.rejects(f.patch('plain', closeSideChat), /PRECONDITION_FAILED.*Worktree registration changed/);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(fs.readFileSync(f.registry, 'utf8'), replaced);
  assert.equal(f.file(directory), 'edited in second generation');
  assert.equal(await readRecycleRecord(directory), null);
});

test('a side chat whose directory is replaced during stop is not archived or recycled', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const original = fs.readFileSync(f.registry, 'utf8');
  f.sideChat(directory, 1);
  f.running.add('plain');
  const moved = directory + '-retired';
  f.sources.closeRuntime = async id => {
    if (!f.running.delete(id)) return;
    fs.renameSync(directory, moved);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'base.txt'), 'replacement directory');
  };
  await assert.rejects(f.patch('plain', closeSideChat), /PRECONDITION_FAILED.*Worktree directory changed/);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(fs.readFileSync(f.registry, 'utf8'), original);
  assert.equal(f.file(directory), 'replacement directory');
  assert.equal(await readRecycleRecord(directory), null);
});

test('a side chat registered during stop is not archived or recycled', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain', false);
  f.sideChat(directory, 1);
  f.running.add('plain');
  const registered = JSON.stringify({
    worktrees: {
      plain: {
        sessionId: 'plain',
        generation: 'new-plain',
        name: 'plain',
        baseRepo: f.root,
        path: directory,
        sourceBranch: 'main',
        branch: 'cindy/plain',
        createdAt: new Date().toISOString(),
        ownerStamp: { dataOwnerId: f.ownerId },
      },
    },
  });
  f.sources.closeRuntime = async id => {
    f.running.delete(id);
    fs.writeFileSync(f.registry, registered);
  };
  await assert.rejects(f.patch('plain', closeSideChat), /PRECONDITION_FAILED.*Worktree registration changed/);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(fs.readFileSync(f.registry, 'utf8'), registered);
  assert.equal(f.file(directory), 'edited in plain');
  assert.equal(await readRecycleRecord(directory), null);
});

test('a side chat deferred by an overlapping registration before stop cannot upgrade during stop', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain')!;
  f.sideChat(directory, 1);
  f.running.add('plain');
  fs.writeFileSync(f.registry, JSON.stringify({
    worktrees: { plain: entry, elsewhere: { ...damagedElsewhere(f.root), path: path.join(directory, 'nested') } },
  }));
  const cleared = JSON.stringify({ worktrees: { plain: entry } });
  f.sources.closeRuntime = async id => {
    f.running.delete(id);
    fs.writeFileSync(f.registry, cleared);
  };
  await assert.rejects(f.patch('plain', closeSideChat), /PRECONDITION_FAILED.*Worktree registration changed/);
  assert.equal(f.running.has('plain'), false);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(fs.readFileSync(f.registry, 'utf8'), cleared);
  assert.equal(f.file(directory), 'edited in plain');
  assert.equal(await readRecycleRecord(directory), null);
});

test('a task without a local checkout cannot archive while receiving a transfer', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('s');
  const entry = getForRead('s')!;
  const original = JSON.stringify({ worktrees: { s: { ...entry,
    pendingSessionTransfer: { sessionId: 'plain', delegationId: 'd', requestingBotId: 'b' } } } });
  fs.writeFileSync(f.registry, original);
  await assert.rejects(f.patch('plain', { status: 'archived' }), /Worktree registration is changing/);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(fs.readFileSync(f.registry, 'utf8'), original);
  assert.equal(f.file(directory), 'edited in s');
  assert.equal(await readRecycleRecord(directory), null);
});

test('ordinary archive, project archive and deletion do not stop a busy task', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  f.running.add('plain');
  const stops: string[] = [];
  f.sources.closeRuntime = async id => { stops.push(id); };
  for (const status of ['archived', 'deleted']) {
    await assert.rejects(f.patch('plain', { status }), /Session is busy/);
  }
  assert.equal(await f.archiveProject('archive', 'plain'), 'running');
  assert.deepEqual(stops, []);
  assert.equal(f.running.has('plain'), true);
  assert.deepEqual(f.task('plain'), { status: 'active', pending: 0 });
  assert.equal(f.file(directory), 'edited in plain');
  assert.equal(await readRecycleRecord(directory), null);
});

const damagedElsewhere = (root: string) => ({ sessionId: 'elsewhere', name: 'elsewhere', baseRepo: root,
  path: path.join(root, '.cindy-worktrees', 'elsewhere'), branch: 'cindy/elsewhere', sourceBranch: 'main' });

test("another task's damaged registration does not stop a task from being archived or deleted", async t => {
  for (const status of ['archived', 'deleted']) await t.test(status, async child => {
    const f = await worktreeFixture(child);
    const directory = await f.checkout('plain');
    const elsewhere = damagedElsewhere(f.root);
    fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: getForRead('plain'), elsewhere } }));
    await f.patch('plain', { status });
    assert.equal(f.task('plain').status, status);
    assert.equal(fs.existsSync(directory), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.registry, 'utf8')).worktrees, { elsewhere });
    await f.patch('s', { status });
    assert.equal(f.task('s').status, status);
  });
});

test('a damaged registration that may share the directory keeps the checkout', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain');
  const alias = path.join(f.root, 'alias');
  fs.symlinkSync(directory, alias, 'junction');
  const dangling = path.join(f.root, 'dangling');
  fs.symlinkSync(path.join(f.root, 'gone'), dangling, 'junction');
  for (const [name, shared] of Object.entries({ same: directory, above: path.dirname(directory),
    below: path.join(directory, 'nested'), 'other case': directory.toUpperCase(), relative: 'relative', unknown: undefined,
    'missing below an alias': path.join(alias, 'missing'), 'missing levels below an alias': path.join(alias, 'a', 'b'),
    'dangling link': dangling, 'below a dangling link': path.join(dangling, 'child'),
    ...(process.platform === 'win32' ? { 'long path prefix': path.toNamespacedPath(path.join(directory, 'missing')) } : {}) })) {
    f.raw.prepare("UPDATE sessions SET status='active' WHERE id='plain'").run();
    const registry = JSON.stringify({ worktrees: { plain: entry, elsewhere: { ...damagedElsewhere(f.root), path: shared } } });
    fs.writeFileSync(f.registry, registry);
    await f.patch('plain', { status: 'archived' });
    assert.equal(f.task('plain').status, 'archived', name);
    assert.equal(f.file(directory), 'edited in plain', name);
    assert.equal(fs.readFileSync(f.registry, 'utf8'), registry, name);
    assert.equal(await readRecycleRecord(directory), null, name);
  }
});

test('a damaged registration below a link to an unrelated directory does not keep the checkout', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const unrelated = path.join(f.root, 'unrelated');
  fs.mkdirSync(unrelated);
  const alias = path.join(f.root, 'alias');
  fs.symlinkSync(unrelated, alias, 'junction');
  const elsewhere = { ...damagedElsewhere(f.root), path: path.join(alias, 'a', 'b') };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: getForRead('plain'), elsewhere } }));
  await f.patch('plain', { status: 'archived' });
  assert.equal(f.task('plain').status, 'archived');
  assert.equal(fs.existsSync(directory), false);
});

test('a Windows network alias in another registration keeps the checkout', { skip: process.platform !== 'win32' }, async t => {
  const { root } = path.parse(path.resolve(os.tmpdir()));
  if (!/^[a-z]:\\$/i.test(root)) return t.skip('A drive-letter fixture is required');
  const share = `\\\\localhost\\${root[0]}$`;
  try {
    fs.accessSync(path.join(share, path.relative(root, os.tmpdir())));
  } catch {
    return t.skip('The localhost administrative share is unavailable');
  }
  for (const field of ['path', 'quarantinePath']) {
    for (const suffix of [[], ['missing', 'child']]) {
      await t.test(`${field}, ${suffix.length ? 'missing descendants' : 'existing alias'}`, async child => {
        const f = await worktreeFixture(child);
        const directory = await f.checkout('plain');
        const entry = getForRead('plain')!;
        const alias = path.join(share, path.relative(root, directory));
        assert.equal(f.file(alias), 'edited in plain');
        const aliasPath = path.join(alias, ...suffix);
        const elsewhere = field === 'path'
          ? { ...damagedElsewhere(f.root), path: aliasPath }
          : { ...damagedElsewhere(f.root), createdAt: entry.createdAt, quarantinePath: aliasPath };
        const registry = JSON.stringify({ worktrees: { plain: entry, elsewhere } });
        fs.writeFileSync(f.registry, registry);
        await f.patch('plain', { status: 'archived' });
        assert.equal(f.task('plain').status, 'archived');
        assert.equal(f.file(directory), 'edited in plain');
        assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
        assert.equal(await readRecycleRecord(directory), null);
      });
    }
  }
});

test('Windows registrations on different local volumes can recycle the checkout', { skip: process.platform !== 'win32' }, async t => {
  const systemDrive = process.env.SystemDrive;
  if (!systemDrive || !/^[a-z]:$/i.test(systemDrive)) return t.skip('No system drive is available');
  const otherRoot = systemDrive + '\\';
  if (path.parse(path.resolve(os.tmpdir())).root.toLowerCase() === otherRoot.toLowerCase() ||
    fs.statSync(otherRoot, { bigint: true }).dev === fs.statSync(os.tmpdir(), { bigint: true }).dev) {
    return t.skip('A second local volume is required');
  }
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const elsewhere = { ...damagedElsewhere(f.root), path: otherRoot };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: getForRead('plain'), elsewhere } }));
  await f.patch('plain', { status: 'archived' });
  assert.equal(f.task('plain').status, 'archived');
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry, 'utf8')).worktrees, { elsewhere });
});

test('a quarantine path elsewhere that may share the directory keeps the checkout', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const entry = getForRead('plain')!;
  const other = { ...entry, sessionId: 'elsewhere', path: path.join(f.root, '.cindy-worktrees', 'elsewhere') };
  const archive = async (quarantinePath: unknown) => {
    f.raw.prepare("UPDATE sessions SET status='active' WHERE id='plain'").run();
    const registry = JSON.stringify({ worktrees: { plain: entry, elsewhere: { ...other, quarantinePath } } });
    fs.writeFileSync(f.registry, registry);
    await f.patch('plain', { status: 'archived' });
    assert.equal(f.task('plain').status, 'archived');
    return registry;
  };
  for (const [name, quarantinePath] of Object.entries({ same: directory, above: path.dirname(directory),
    below: path.join(directory, 'nested'), 'not a string': 42, relative: 'relative' })) {
    const registry = await archive(quarantinePath);
    assert.equal(f.file(directory), 'edited in plain', name);
    assert.equal(fs.readFileSync(f.registry, 'utf8'), registry, name);
    assert.equal(await readRecycleRecord(directory), null, name);
  }
  await archive(path.join(f.root, 'unrelated'));
  assert.equal(fs.existsSync(directory), false);
});

test('a registration with a numeric generation and nested path keeps the checkout on archive and delete', async t => {
  for (const status of ['archived', 'deleted'] as const) {
    await t.test(status, async child => {
      const f = await worktreeFixture(child);
      const directory = await f.checkout('plain');
      const entry = getForRead('plain')!;
      const nested = path.join(directory, 'nested');
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, 'work.txt'), 'nested dirty');
      const elsewhere = { ...entry, sessionId: 'elsewhere', path: nested, generation: 0 };
      const registry = JSON.stringify({ worktrees: { plain: entry, elsewhere } });
      fs.writeFileSync(f.registry, registry);
      await f.patch('plain', { status });
      assert.equal(f.task('plain').status, status);
      assert.equal(f.file(directory), 'edited in plain');
      assert.equal(fs.readFileSync(path.join(nested, 'work.txt'), 'utf8'), 'nested dirty');
      assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
      assert.equal(await readRecycleRecord(directory), null);
    });
  }
  await t.test('legacy omitted generation on an unrelated registration still recycles', async child => {
    const f = await worktreeFixture(child);
    const directory = await f.checkout('plain');
    const entry = getForRead('plain')!;
    const legacy = { ...entry, sessionId: 'legacy', path: path.join(f.root, '.cindy-worktrees', 'legacy') };
    delete legacy.generation;
    fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: entry, legacy } }));
    await f.patch('plain', { status: 'archived' });
    assert.equal(f.task('plain').status, 'archived');
    assert.equal(fs.existsSync(directory), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.registry, 'utf8')).worktrees, { legacy });
  });
});

test('a half recycled checkout of the task itself is still handed to recycling', async t => {
  const f = await worktreeFixture(t);
  const directory = await f.checkout('plain');
  const quarantinePath = directory + '.xdt-removing-fixture';
  f.git('worktree', 'move', directory, quarantinePath);
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { plain: { ...getForRead('plain'), quarantinePath } } }));
  await f.patch('plain', { status: 'archived' });
  assert.equal(f.task('plain').status, 'archived');
  assert.equal((await readRecycleRecord(directory))?.reason, 'legacy-quarantine-needs-review');
  assert.equal(f.file(quarantinePath), 'edited in plain');
});

test('legacy quarantine values on the task itself allow archive and defer recycling', async t => {
  for (const [name, quarantinePath] of Object.entries({ 'relative path': 'relative', 'not a string': 42 })) {
    await t.test(name, async child => {
      const f = await worktreeFixture(child);
      const directory = await f.checkout('plain');
      const registry = JSON.stringify({ worktrees: { plain: { ...getForRead('plain'), quarantinePath } } });
      fs.writeFileSync(f.registry, registry);
      await f.archiveProject('archive', 'plain');
      assert.equal(f.task('plain').status, 'archived');
      assert.equal(f.file(directory), 'edited in plain');
      assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
      const receipt = await readRecycleRecord(directory);
      assert.equal(receipt?.phase, 'pending');
      assert.equal(receipt?.reason, 'legacy-quarantine-needs-review');
    });
  }
});

test('a linked registry is read only when it points to a regular file', async t => {
  for (const target of ['file', 'missing', 'directory', 'pipe'] as const) {
    await t.test(target, { skip: target === 'pipe' && process.platform === 'win32' }, async child => {
      const f = await worktreeFixture(child);
      const directory = await f.checkout('plain');
      const linked = path.join(f.profile, 'registry-target');
      if (target === 'file') fs.copyFileSync(f.registry, linked);
      if (target === 'directory') fs.mkdirSync(linked);
      if (target === 'pipe') execFileSync('mkfifo', [linked]);
      fs.rmSync(f.registry);
      try { fs.symlinkSync(linked, f.registry, target === 'directory' ? 'junction' : 'file'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        return child.skip('symbolic links are unavailable');
      }
      if (target === 'file') await f.patch('plain', { status: 'archived' });
      else await assert.rejects(f.patch('plain', { status: 'archived' }), /Worktree registrations are unavailable/);
      assert.equal(f.task('plain').status, target === 'file' ? 'archived' : 'active');
      if (target === 'file') assert.equal(fs.existsSync(directory), false);
      else assert.equal(f.file(directory), 'edited in plain');
    });
  }
});
