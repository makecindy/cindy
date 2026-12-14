import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  function attach() {
    const binding = capture(key, {
      document: {}, origin: 'document', signal: controller.signal, sharedTask: false, registerReplyCheck: check => replies.push(check),
      assertAuthorized(channel) { assert.equal(channel, key); if (!state.connected) throw new Error('disconnected'); },
    });
    const operations = assembleAccountRecordOperations(current, () => ({
      records: { ...binding.records, assertTopicWriter: unexpected, ensureTopic: unexpected, listTopics: unexpected,
        projectAccess: unexpected, updateProfile: unexpected, approveAdditions: unexpected,
        generateDraft: unexpected, generateAvatar: unexpected },
      shares: { prepareUnlock: unexpected, cancel: unexpected, commit: unexpected, observeCommitted: unexpected },
      outbox: { now: Date.now, assertMediaAvailable: unexpected, withMediaLock: unexpected },
    }));
    return operations.attach(binding.caller)[key];
  }
  function cold<T>(read: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return read(db); } finally { db.close(); }
  }
  return { raw, client, state, events, effects, attach, replies, cold, controller, release: gate.release,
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
