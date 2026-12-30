import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { set as registerWorktree, getForRead } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { physicalWorktreeKey, withRetainedWorktreeLock, withWorktreeResourceLocks } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { newRecycleRecord, readRecycleRecord, recycleJournalRoot, writeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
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
import { AsyncResource } from 'node:async_hooks';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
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
    channel: K = key as K, open: ReturnType<typeof createRecordFinalization> = capture,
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
  return { root, ownerId, hub, ports, profile, accountDirectory, raw, client, state, events, effects, capture, attach, replies, cold, controller, release: gate.release,
    hold() { state.held = true; state.generation++; },
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }),
    reinstall: () => setCurrentDbClient(client, ownerId) };
}

test('a throwing terminal commit callback is logged and does not fail archive or skip delivery', async t => {
  const f = await fixture(t);
  const binding = f.capture(key, {
    document: {}, origin: 'document', signal: f.controller.signal, sharedTask: false,
    registerReplyCheck() {}, assertAuthorized() {},
  });
  let calls = 0;
  const options = {
    routeLockHeld: false,
    beforeWrite() {},
    terminalCommitted() { calls += 1; throw new Error('terminal callback exploded'); },
  };
  await binding.records.patch('s', { status: 'archived', title: 'renamed' }, options);
  assert.equal(calls, 1);
  assert.deepEqual({ ...f.cold(db => db.prepare("SELECT status,title FROM sessions WHERE id='s'").get()) },
    { status: 'archived', title: 'renamed' });
  assert.deepEqual(f.effects.filter(kind => kind === 'status' || kind === 'finish'), ['status', 'finish']);
  f.effects.length = 0;
  await binding.records.patch('plain', { status: 'archived' }, options);
  assert.equal(calls, 2);
  assert.equal(f.cold(db => db.prepare("SELECT status FROM sessions WHERE id='plain'").get()?.status), 'archived');
  assert.deepEqual(f.effects.filter(kind => kind === 'status' || kind === 'finish'), ['status', 'finish']);
});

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

test('a linked archive retried after post-commit cleanup failure notifies only once', async t => {
  const f = await fixture(t);
  f.raw.exec("UPDATE sessions SET source='side-chat',side_chat_promoted=1,parent_session_id='s',orca_role='lead' WHERE id='plain'");
  const attempts: string[] = [];
  let failCleanup = true;
  f.ports.linkedCleanup = () => async () => {
    attempts.push('cleanup');
    if (failCleanup) {
      failCleanup = false;
      throw new Error('linked cleanup failed');
    }
  };
  const binding = f.capture(key, {
    document: {}, origin: 'document', signal: f.controller.signal, sharedTask: false,
    registerReplyCheck() {}, assertAuthorized() {},
  });
  let committed = 0;
  const options = {
    routeLockHeld: false,
    beforeWrite() {},
    terminalCommitted() { committed += 1; },
  };
  const archive = { status: 'archived' as const, archiveSideChatParentId: 's' };
  const row = () => f.cold(db => ({ ...db.prepare("SELECT status,side_chat_close_pending,orca_role FROM sessions WHERE id='plain'").get() }));
  await assert.rejects(binding.records.patch('plain', archive, options), /linked cleanup failed/);
  assert.equal(committed, 1);
  assert.deepEqual(row(), { status: 'archived', side_chat_close_pending: 1, orca_role: 'lead' });
  await binding.records.patch('plain', archive, options);
  assert.equal(committed, 1);
  assert.deepEqual(row(), { status: 'archived', side_chat_close_pending: 0, orca_role: null });
  assert.deepEqual(attempts, ['cleanup', 'cleanup']);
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
    const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: f.root, stdio: 'pipe' });
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(f.root, 'base.txt'), 'original');
    git('add', 'base.txt');
    git('commit', '-m', 'fixture');
    async function checkout(id: string, baseRepo = f.root, parent = path.join(baseRepo, '.cindy-worktrees')) {
      const directory = path.join(parent, id);
      git('-C', baseRepo, 'worktree', 'add', '-b', 'cindy/' + id, directory, 'main');
      await registerWorktree(id, { sessionId: id, generation: 'first-' + id, name: id, baseRepo, path: directory,
        sourceBranch: 'main', branch: 'cindy/' + id, createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: f.ownerId } },
      undefined, { syncDb: false });
      f.raw.prepare('UPDATE sessions SET worktree_path=? WHERE id=?').run(directory, id);
      return directory;
    }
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

    const createTask = (id: string) => f.raw.prepare("INSERT INTO sessions(id,title,status,source,created_at,updated_at) VALUES(?,?,'active','desktop',1,1)").run(id, id);
    const createLinkedSide = (id: string, parentId: string) => f.raw.prepare("INSERT INTO sessions(id,title,status,source,created_at,updated_at,parent_session_id,side_chat_promoted) VALUES(?,?,'active','side-chat',1,1,?,1)").run(id, id, parentId);
    const status = (id: string) => f.raw.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id);
    for (const issue of ['EBUSY', 'truncated']) await t.test('offline checkout rejects journal failure: ' + issue, async child => {
      const id = 'journal-' + issue;
      createTask(id);
      const parent = path.join(f.root, id + '-parent');
      const directory = await checkout(id, f.root, parent);
      const meta = getForRead(id);
      assert.ok(meta);
      const record = await newRecycleRecord(meta);
      await writeRecycleRecord(record);
      assert.equal((await readRecycleRecord(directory))?.phase, 'pending');
      const file = path.join(recycleJournalRoot(), record.id + '.json');
      const read = fs.promises.readFile;
      fs.writeFileSync(path.join(directory, 'draft.txt'), 'journal draft');
      fs.renameSync(parent, parent + '-offline');
      try {
        let failures = 0;
        const original = fs.readFileSync(file);
        if (issue === 'truncated') fs.truncateSync(file, 8);
        const fault = issue === 'truncated' ? null : child.mock.method(fs.promises, 'readFile', async (target: unknown, ...options: unknown[]) => {
          if (target === file) {
            failures++;
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          }
          return Reflect.apply(read, fs.promises, [target, ...options]);
        });
        try {
          for (const next of ['archived', 'deleted'] as const) {
            await assert.rejects(patch()(id, { status: next }), /Worktree recycle journal unavailable/);
            assert.equal(status(id), 'active');
          }
          if (fault) assert.ok(failures >= 2);
        } finally {
          fault?.mock.restore();
          if (issue === 'truncated') fs.writeFileSync(file, original);
        }
        for (const next of ['archived', 'deleted'] as const) {
          await patch()(id, { status: next });
          assert.equal(status(id), next);
          assert.equal(getForRead(id)?.generation, record.generation);
          const stored = await readRecycleRecord(directory);
          assert.equal(stored?.retryPolicy?.state, 'kept');
          assert.equal(stored?.reason, 'user-kept');
        }
      } finally { fs.renameSync(parent + '-offline', parent); }
      assert.equal(fs.readFileSync(path.join(directory, 'base.txt'), 'utf8'), 'original');
      assert.equal(fs.readFileSync(path.join(directory, 'draft.txt'), 'utf8'), 'journal draft');
    });
    await t.test('deleting after reconnect protects the uncommitted draft', async () => {
      createTask('reconnect');
      const directory = await checkout('reconnect');
      const parent = path.dirname(directory);
      const draft = path.join(directory, 'draft.txt');
      fs.writeFileSync(draft, 'uncommitted');
      fs.renameSync(parent, parent + '-offline');
      try {
        await patch()('reconnect', { status: 'archived' });
        assert.equal(status('reconnect'), 'archived');
        assert.equal(getForRead('reconnect')?.generation, 'first-reconnect');
      } finally { fs.renameSync(parent + '-offline', parent); }
      assert.equal(git('-C', directory, 'branch', '--show-current').toString().trim(), 'cindy/reconnect');
      assert.equal(fs.readFileSync(draft, 'utf8'), 'uncommitted');
      await patch()('reconnect', { status: 'deleted' });
      assert.equal(status('reconnect'), 'deleted');
      const record = await readRecycleRecord(directory);
      if (record?.phase === 'removed') {
        assert.ok(record.snapshot);
        assert.equal(git('show', record.snapshot.commit + ':draft.txt').toString(), 'uncommitted');
      } else assert.equal(fs.readFileSync(draft, 'utf8'), 'uncommitted');
    });
    await t.test('a missing base leaves the separate checkout and its registration intact', async () => {
      createTask('external');
      const base = path.join(f.root, 'separate');
      git('clone', '--local', f.root, base);
      const directory = await checkout('external', base, path.join(f.root, '.cindy-worktrees'));
      const draft = path.join(directory, 'draft.txt');
      fs.writeFileSync(draft, 'external draft');
      fs.renameSync(base, base + '-offline');
      try {
        for (const next of ['archived', 'deleted'] as const) {
          await patch()('external', { status: next });
          assert.equal(status('external'), next);
          assert.equal(getForRead('external')?.generation, 'first-external');
          assert.equal(fs.readFileSync(draft, 'utf8'), 'external draft');
        }
      } finally { fs.renameSync(base + '-offline', base); }
    });
    await t.test('a missing parent does not block concurrent cleanup in the same repository', async () => {
      createTask('offline');
      createTask('online');
      const parent = path.join(f.root, 'detached');
      const offline = await checkout('offline', f.root, parent);
      const online = await checkout('online');
      fs.renameSync(parent, parent + '-offline');
      try {
        await Promise.all(['offline', 'online'].map(id => patch()(id, { status: 'archived' })));
        assert.equal(status('offline'), 'archived');
        assert.equal(status('online'), 'archived');
        assert.equal(getForRead('offline')?.path, offline);
        assert.equal(getForRead('online'), null);
        assert.equal(fs.existsSync(online), false);
        assert.equal((await readRecycleRecord(online))?.phase, 'removed');
      } finally { fs.renameSync(parent + '-offline', parent); }
      await patch()('offline', { status: 'active' });
      assert.equal(status('offline'), 'active');
      assert.equal(fs.readFileSync(path.join(offline, 'base.txt'), 'utf8'), 'original');
    });
    await t.test('an inaccessible checkout keeps the original branch and changes through reactivation', async child => {
      createTask('denied');
      const directory = await checkout('denied');
      const draft = path.join(directory, 'base.txt');
      fs.writeFileSync(draft, 'edited while offline');
      const realpath = fs.realpathSync.native;
      const fault = child.mock.method(fs.realpathSync, 'native', (file: fs.PathLike, ...options: unknown[]) => {
        if (file === directory) throw Object.assign(new Error('access denied'), { code: 'EPERM' });
        return Reflect.apply(realpath, fs.realpathSync, [file, ...options]);
      });
      try {
        await patch()('denied', { status: 'archived' });
        assert.equal(status('denied'), 'archived');
      } finally { fault.mock.restore(); }
      assert.equal(await readRecycleRecord(directory), null);
      await patch()('denied', { status: 'active' });
      assert.equal(status('denied'), 'active');
      assert.equal(getForRead('denied')?.path, directory);
      assert.equal(git('-C', directory, 'branch', '--show-current').toString().trim(), 'cindy/denied');
      assert.equal(fs.readFileSync(draft, 'utf8'), 'edited while offline');
    });
    await t.test('linked follow-ups keep their own unreachable checkout on EACCES and EPERM', async child => {
      const originalCloseRuntime = sources.closeRuntime;
      const originalOrca = sources.orca;
      const linkedCleanup: string[] = [];
      sources.closeRuntime = async id => { linkedCleanup.push('runtime:' + id); };
      sources.orca = { endTeam: async (id, check) => { await check?.(); linkedCleanup.push('team:' + id); return { ok: true }; } };
      try {
        createTask('linked-parent');
        const parentDirectory = await checkout('linked-parent');
        fs.writeFileSync(path.join(parentDirectory, 'parent-draft.txt'), 'parent draft');
        for (const [id, code] of [['linked-eacces', 'EACCES'], ['linked-eperm', 'EPERM']] as const) {
          createLinkedSide(id, 'linked-parent');
          const directory = await checkout(id);
          fs.writeFileSync(path.join(directory, 'draft.txt'), 'side draft');
          const realpath = fs.realpathSync.native;
          const asyncRealpath = fs.promises.realpath;
          const deny = (file: fs.PathLike): void => {
            if (String(file) === directory) throw Object.assign(new Error('access denied'), { code, syscall: 'realpath' });
          };
          const syncFault = child.mock.method(fs.realpathSync, 'native', (file: fs.PathLike, ...options: unknown[]) => {
            deny(file);
            return Reflect.apply(realpath, fs.realpathSync, [file, ...options]);
          });
          const asyncFault = child.mock.method(fs.promises, 'realpath', async (file: fs.PathLike, ...options: unknown[]) => {
            deny(file);
            return Reflect.apply(asyncRealpath, fs.promises, [file, ...options]);
          });
          try {
            await patch()(id, { status: 'archived', archiveSideChatParentId: 'linked-parent' });
          } finally {
            asyncFault.mock.restore();
            syncFault.mock.restore();
          }
          assert.equal(status(id), 'archived');
          assert.equal(status('linked-parent'), 'active');
          const sideRow = f.cold(db => ({ ...db.prepare('SELECT side_chat_close_pending,orca_role FROM sessions WHERE id=?').get(id) }));
          assert.deepEqual(sideRow, { side_chat_close_pending: 0, orca_role: null });
          assert.equal(getForRead(id)?.path, directory);
          assert.equal(fs.readFileSync(path.join(directory, 'draft.txt'), 'utf8'), 'side draft');
          assert.equal(getForRead('linked-parent')?.path, parentDirectory);
          assert.equal(fs.readFileSync(path.join(parentDirectory, 'parent-draft.txt'), 'utf8'), 'parent draft');
        }
        assert.deepEqual(linkedCleanup, [
          'runtime:linked-eacces', 'team:linked-eacces',
          'runtime:linked-eperm', 'team:linked-eperm',
        ]);
      } finally {
        sources.closeRuntime = originalCloseRuntime;
        sources.orca = originalOrca;
      }
    });
    await t.test('an accessible linked follow-up keeps normal cleanup when its parent checkout is unreachable', async () => {
      const originalCloseRuntime = sources.closeRuntime;
      const originalOrca = sources.orca;
      const linkedCleanup: string[] = [];
      sources.closeRuntime = async id => { linkedCleanup.push(id); };
      sources.orca = { endTeam: async (id, check) => { await check?.(); linkedCleanup.push(id); return { ok: true }; } };
      try {
        createTask('unreachable-parent');
        const parentDirectory = await checkout('unreachable-parent');
        const parentOffline = parentDirectory + '-offline';
        fs.writeFileSync(path.join(parentDirectory, 'parent-draft.txt'), 'parent draft');
        createLinkedSide('reachable-side', 'unreachable-parent');
        const sideDirectory = await checkout('reachable-side');
        fs.renameSync(parentDirectory, parentOffline);
        try {
          await patch()('reachable-side', { status: 'archived', archiveSideChatParentId: 'unreachable-parent' });
        } finally {
          fs.renameSync(parentOffline, parentDirectory);
        }
        assert.equal(status('reachable-side'), 'archived');
        assert.equal(status('unreachable-parent'), 'active');
        assert.equal(getForRead('reachable-side'), null);
        assert.equal(fs.existsSync(sideDirectory), false);
        assert.deepEqual(linkedCleanup, ['reachable-side', 'reachable-side']);
        assert.equal(getForRead('unreachable-parent')?.path, parentDirectory);
        assert.equal(fs.readFileSync(path.join(parentDirectory, 'parent-draft.txt'), 'utf8'), 'parent draft');
      } finally {
        sources.closeRuntime = originalCloseRuntime;
        sources.orca = originalOrca;
      }
    });
    await t.test('a linked close rejects a retained follow-up registration replaced before its lock', async child => {
      createTask('stale-parent');
      await checkout('stale-parent');
      for (const mode of ['generation', 'path'] as const) {
        const id = 'stale-side-' + mode;
        createLinkedSide(id, 'stale-parent');
        const directory = await checkout(id);
        const original = getForRead(id);
        assert.ok(original);
        const replacementPath = mode === 'path' ? directory + '-replacement' : directory;
        const realpath = fs.realpathSync.native;
        const asyncRealpath = fs.promises.realpath;
        let lockAttempted = 0;
        const deny = (file: fs.PathLike): void => {
          if (String(file) === directory) throw Object.assign(new Error('access denied'), { code: 'EACCES', syscall: 'realpath' });
        };
        const syncFault = child.mock.method(fs.realpathSync, 'native', (file: fs.PathLike, ...options: unknown[]) => {
          deny(file);
          return Reflect.apply(realpath, fs.realpathSync, [file, ...options]);
        });
        const asyncFault = child.mock.method(fs.promises, 'realpath', async (file: fs.PathLike, ...options: unknown[]) => {
          if (String(file) === directory) lockAttempted++;
          deny(file);
          return Reflect.apply(asyncRealpath, fs.promises, [file, ...options]);
        });
        try {
          const runner = new AsyncResource('linked-close-lock-test');
          let outcome: Promise<unknown> | undefined;
          await withRetainedWorktreeLock(directory, async () => {
            lockAttempted = 0;
            const pending = runner.runInAsyncScope(() => patch()(id, { status: 'archived', archiveSideChatParentId: 'stale-parent' }));
            outcome = pending.then(() => null, (error: unknown) => error);
            const deadline = Date.now() + 5_000;
            // real-wait: waiting for the archive flow to reach its worktree lock so the registration can be replaced before the lock is taken
            while (lockAttempted === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
            assert.ok(lockAttempted > 0, 'linked close did not reach its worktree lock');
            await registerWorktree(id, {
              ...original,
              generation: mode === 'generation' ? original.generation + '-replacement' : original.generation,
              path: replacementPath,
            }, undefined, { syncDb: false });
            if (mode === 'path') f.raw.prepare('UPDATE sessions SET worktree_path=? WHERE id=?').run(replacementPath, id);
          });
          assert.match(String(await outcome), /Worktree registration changed/);
        } finally {
          asyncFault.mock.restore();
          syncFault.mock.restore();
        }
        assert.equal(status(id), 'active');
        assert.deepEqual(getForRead(id), {
          ...original,
          generation: mode === 'generation' ? original.generation + '-replacement' : original.generation,
          path: replacementPath,
        });
      }
    });
    await t.test('legacy keep-sentinel records allow archive and delete while explicit active policies stay blocked', async () => {
      createTask('legacy-keep');
      const keepDirectory = await checkout('legacy-keep');
      const keepAway = keepDirectory + '-away';
      fs.writeFileSync(path.join(keepDirectory, 'draft.txt'), 'keep draft');
      const keepMeta = getForRead('legacy-keep');
      assert.ok(keepMeta);
      const keepRecord = await newRecycleRecord(keepMeta);
      const legacy = { ...keepRecord, reason: 'keep-sentinel' };
      delete legacy.retryPolicy;
      await writeRecycleRecord(legacy);
      fs.renameSync(keepDirectory, keepAway);
      try {
        for (const next of ['archived', 'deleted'] as const) {
          await patch()('legacy-keep', { status: next });
          assert.equal(status('legacy-keep'), next);
          const record = await readRecycleRecord(keepDirectory);
          assert.equal(record?.reason, 'keep-sentinel');
          assert.equal(record?.retryPolicy, undefined);
          assert.equal(record?.phase, 'pending');
          assert.equal(getForRead('legacy-keep')?.path, keepDirectory);
          assert.equal(fs.readFileSync(path.join(keepAway, 'draft.txt'), 'utf8'), 'keep draft');
        }
      } finally {
        fs.renameSync(keepAway, keepDirectory);
      }
      for (const state of ['waiting', 'retrying', 'paused'] as const) {
        const id = 'legacy-' + state;
        createTask(id);
        const directory = await checkout(id);
        const away = directory + '-away';
        fs.writeFileSync(path.join(directory, 'draft.txt'), 'draft ' + state);
        const meta = getForRead(id);
        assert.ok(meta);
        const record = await newRecycleRecord(meta);
        const policy = { state, failures: 0, failedWorkMs: 0 };
        await writeRecycleRecord({ ...record, reason: 'keep-sentinel', retryPolicy: policy });
        fs.renameSync(directory, away);
        try {
          for (const next of ['archived', 'deleted'] as const) {
            await patch()(id, { status: next });
            assert.equal(status(id), next);
            assert.equal(getForRead(id)?.path, directory);
            const stored = await readRecycleRecord(directory);
            assert.deepEqual(stored?.retryPolicy, { state: 'kept', failures: 0, failedWorkMs: 0 });
            assert.equal(stored?.reason, 'user-kept');
            assert.equal(stored?.attempts, 0);
            assert.equal(stored?.nextAttemptAt, 0);
            assert.equal(stored?.discardRecovery, undefined);
            assert.equal(stored?.discardUnmerged, undefined);
            assert.equal(fs.readFileSync(path.join(away, 'draft.txt'), 'utf8'), 'draft ' + state);
          }
        } finally {
          fs.renameSync(away, directory);
        }
      }
      for (const phase of ['removing', 'restoring'] as const) {
        const id = 'legacy-phase-' + phase;
        createTask(id);
        const directory = await checkout(id);
        const away = directory + '-away';
        const meta = getForRead(id);
        assert.ok(meta);
        const record = await newRecycleRecord(meta);
        await writeRecycleRecord({ ...record, phase });
        fs.renameSync(directory, away);
        try {
          for (const next of ['archived', 'deleted'] as const) {
            await assert.rejects(patch()(id, { status: next }), /Worktree registration changed/);
            assert.equal(status(id), 'active');
            assert.equal(getForRead(id)?.path, directory);
          }
        } finally {
          fs.renameSync(away, directory);
        }
      }
    });
    if (process.platform === 'win32') await t.test('a disconnected drive leaves its registration untouched', async () => {
      const root = Array.from('ZYXWVUTSRQPONMLKJIHGFEDCBA', letter => letter + ':/').find(value => !fs.existsSync(value));
      assert.ok(root);
      createTask('unmounted');
      const baseRepo = path.join(root, path.basename(f.root));
      const directory = path.join(baseRepo, '.cindy-worktrees', 'unmounted');
      await assert.rejects(physicalWorktreeKey(directory), { code: 'ENOENT' });
      await withRetainedWorktreeLock(directory, async () => {
        await withWorktreeResourceLocks([], async held => assert.equal(held(directory.toLowerCase()), true));
        await withRetainedWorktreeLock(directory.toLowerCase(), async () => {
          await withWorktreeResourceLocks([], async held => assert.equal(held(directory.toLowerCase()), true));
        });
      });
      await registerWorktree('unmounted', { sessionId: 'unmounted', generation: 'first-unmounted', name: 'unmounted',
        baseRepo, path: directory, sourceBranch: 'main', branch: 'cindy/unmounted', createdAt: new Date().toISOString(),
        ownerStamp: { dataOwnerId: f.ownerId } }, undefined, { syncDb: false });
      f.raw.prepare('UPDATE sessions SET worktree_path=? WHERE id=?').run(directory, 'unmounted');
      for (const next of ['archived', 'deleted'] as const) {
        await patch()('unmounted', { status: next });
        assert.equal(status('unmounted'), next);
        assert.equal(getForRead('unmounted')?.path, directory);
      }
    });
  } finally { await shared.stop(); }
});
