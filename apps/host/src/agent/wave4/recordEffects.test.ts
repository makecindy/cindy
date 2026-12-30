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
import { extractMessagePreview } from '../../../../desktop/src/main/localDb/mapper.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { setSessionArchiveSyncRequester } from '../../../../desktop/src/main/localDb/sessionArchiveSync.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { acquireSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { assembleAccountRecordOperations, type RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { createEventHub } from '../../events.mjs';
import { hostBlobStore } from '../../media-store.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { createRecordEffects } from './recordEffects.js';
import { createSessionRecordExecutionRuntime, readySessionRecordChannels, sessionRecordChannelReady,
  type SessionRecordRuntimePorts } from './sessionRecordExecutionRuntime.js';

const edit = 'local-db:messages:updateContent';
const restore = 'local-db:sessions:restore-if-archived';
const lifecycleKeys = ['local-db:sessions:discard-unused', 'local-db:sessions:patch-meta', 'local-db:sessions:project-archive'] as const;
type Key = typeof edit | typeof restore | typeof lifecycleKeys[number];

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
  const message = raw.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,agent_kind,created_at) VALUES(?,?,'m','user',?,?,'cc',?)");
  message.run('message-s', 's', JSON.stringify('original'), JSON.stringify({ parentUuid: 'parent-1' }), Date.now());
  message.run('message-plain', 'plain', JSON.stringify('original'), null, Date.now());
  raw.exec("CREATE TABLE test_writes(id TEXT, status TEXT); CREATE TRIGGER test_sessions_writes AFTER UPDATE ON sessions BEGIN INSERT INTO test_writes VALUES(NEW.id, NEW.status); END;");
  const accountDirectory = ownerScopedUserDataPath();
  fs.mkdirSync(accountDirectory, { recursive: true });
  const original = getCurrentDbClientSnapshot()!;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const current = (): RecordOwner => ({ ownerId, generation, accountDirectory, clientEpoch: original.clientEpoch,
    profile, db: client, lease: gate.admission, holdGeneration: state.generation });
  const hub = createEventHub();
  const events: Record<string, unknown>[] = [];
  t.after(hub.subscribe((event: Record<string, unknown>) => { events.push(event); }));
  let syncs = 0;
  setSessionArchiveSyncRequester(() => { syncs++; });
  t.after(() => setSessionArchiveSyncRequester(null));
  const ports: SessionRecordRuntimePorts = { current, busy: () => false, ...createRecordEffects({ publish: event => hub.publish(event) }) };
  const capture = createSessionRecordExecutionRuntime(ports);
  const controller = new AbortController();
  const replies: (() => boolean)[] = [];
  function attach<K extends Key>(key: K) {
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
  const content = (id = 's') => cold(db => db.prepare('SELECT content FROM messages WHERE session_id=?').get(id)?.content);
  const status = (id: string) => cold(db => db.prepare('SELECT status FROM sessions WHERE id=?').get(id)?.status);
  const writes = (id: string) => cold(db => db.prepare('SELECT status FROM test_writes WHERE id=?').all(id).map(row => row.status));
  const kinds = (type: string) => events.filter(event => event.type === type);
  return { ports, state, raw, events, kinds, replies, controller, attach, content, status, writes, cold, syncs: () => syncs,
    hold() { state.held = true; state.generation++; }, release: gate.release,
    reinstall: () => setCurrentDbClient(client, ownerId),
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }) };
}

const expected = (f: Awaited<ReturnType<typeof fixture>>) => ({
  workspaceKind: 'project' as const, workingDir: f.cold(db => db.prepare("SELECT working_dir FROM sessions WHERE id='archived'").get()?.working_dir as string),
  remoteHostId: null,
});

test('only the record keys whose reachable effects exist are dispatched', async t => {
  const f = await fixture(t);
  assert.deepEqual(readySessionRecordChannels(f.ports).sort(), ['local-db:history:query', edit, restore].sort());
  for (const key of lifecycleKeys) assert.equal(sessionRecordChannelReady(f.ports, key), false, key);
  const before = { events: f.events.length, replies: f.replies.length, writes: f.writes('unused').length };
  for (const key of lifecycleKeys) {
    assert.throws(() => f.attach(key), (error: Error) => /UNSUPPORTED_CAPABILITY/.test(error.message) && error.message.includes(key), key);
  }
  assert.deepEqual({ events: f.events.length, replies: f.replies.length, writes: f.writes('unused').length }, before);
  assert.equal(f.status('unused'), 'active');
  const { activated, ...withoutRestore } = f.ports;
  assert.ok(activated);
  assert.equal(sessionRecordChannelReady(withoutRestore, restore), false);
  const { invalidateSubagents, ...withoutInvalidation } = f.ports;
  assert.ok(invalidateSubagents);
  assert.equal(sessionRecordChannelReady(withoutInvalidation, edit), false);
});

test('an edit cold-reads the same message and preview and invalidates the subagent list exactly once', async t => {
  const f = await fixture(t);
  const row = await f.attach(edit)('s', 'm', 'edited');
  assert.equal(f.content(), 'edited');
  assert.ok(row && typeof row === 'object' && 'content' in row && row.content === 'edited');
  assert.deepEqual(f.kinds('subagent_runs_changed').map(({ seq: _seq, ...event }) => event),
    [{ type: 'subagent_runs_changed', sessionId: 's', runId: null, created: false, firstForSession: false }]);
  const previews = f.kinds('session_changed');
  assert.deepEqual(previews.map(event => event.patch), [{ preview: extractMessagePreview(f.content() as string, 'user') }]);
  assert.equal(previews[0]!.action, 'update');
  await f.attach(edit)('plain', 'm', 'edited');
  assert.equal(f.content('plain'), 'edited');
  assert.equal(f.kinds('subagent_runs_changed').length, 1);
  assert.equal(f.replies.at(-1)!(), true);
});

test('an edited media reference commits with the message and cold-reads after a hold-only change', async t => {
  const f = await fixture(t);
  const blob = await hostBlobStore.writeBlob({ buffer: Buffer.from('image'), mimeType: 'image/png' });
  f.raw.prepare('INSERT INTO media_blobs(hash,ext,mime_type,bytes,is_cache,created_at,last_access_at) VALUES(?,?,?,?,1,1,1)')
    .run(blob.hash, blob.ext, blob.mimeType, blob.bytes);
  f.state.afterCommit = f.hold;
  await f.attach(edit)('s', 'm', blob.url);
  assert.equal(f.content(), blob.url);
  assert.equal(f.cold(db => db.prepare("SELECT count(*) AS n FROM media_refs WHERE ref_kind='session-attachment' AND ref_id='s'").get()?.n), 1);
  assert.equal(f.replies.at(-1)!(), true);
  assert.equal(f.kinds('subagent_runs_changed').length, 1);
  await assert.rejects(f.attach(edit)('s', 'm', 'refused'));
  assert.equal(f.content(), blob.url);
});

test('a restore announces the cleared silent turn policy', async t => {
  const f = await fixture(t);
  f.raw.prepare("UPDATE sessions SET last_turn_inbox_policy = 'silent' WHERE id = 'archived'").run();
  const row = await f.attach(restore)('archived', expected(f));
  assert.ok(row);
  assert.equal(f.cold(db => db.prepare("SELECT last_turn_inbox_policy AS policy FROM sessions WHERE id = 'archived'").get()?.policy), null);
  assert.deepEqual(f.kinds('session_changed').filter(event => event.sessionId === 'archived').map(event => event.patch),
    [{ status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null }]);
});

test('two windows racing to restore commit a single status change and only the winner projects it', async t => {
  const f = await fixture(t);
  const identity = expected(f);
  const release = await acquireSendToSessionLock('archived');
  const first = f.attach(restore)('archived', identity);
  const second = f.attach(restore)('archived', identity);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results.filter(result => result === null).length, 1);
  assert.equal(f.status('archived'), 'active');
  assert.deepEqual(f.writes('archived'), ['active']);
  const patches = f.kinds('session_changed').filter(event => event.sessionId === 'archived');
  assert.deepEqual(patches.map(event => [event.status, event.patch]),
    [['active', { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null }]]);
  assert.equal(f.syncs(), 1);
});

test('a stale restore identity and an authority lost while queued both write nothing', async t => {
  const f = await fixture(t);
  assert.equal(await f.attach(restore)('archived', { ...expected(f), workingDir: '/elsewhere' }), null);
  for (const lose of [() => { f.hold(); f.state.held = false; }, () => f.switchOwner()]) {
    const release = await acquireSendToSessionLock('archived');
    const pending = f.attach(restore)('archived', expected(f));
    lose();
    release();
    await assert.rejects(pending);
    assert.equal(f.status('archived'), 'archived');
  }
  assert.deepEqual(f.writes('archived'), []);
  assert.equal(f.kinds('session_changed').length, 0);
  assert.equal(f.syncs(), 0);
});

test('a hold before the restore writes nothing and a hold after the commit still delivers without a second write', async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.attach(restore)('archived', expected(f)));
  assert.deepEqual(f.writes('archived'), []);
  f.state.held = false;
  f.state.afterCommit = f.hold;
  const row = await f.attach(restore)('archived', expected(f));
  assert.ok(row);
  assert.deepEqual(f.writes('archived'), ['active']);
  assert.equal(f.replies.at(-1)!(), true);
  assert.equal(f.kinds('session_changed').length, 1);
  assert.equal(f.syncs(), 0);
});

for (const operation of ['edit', 'restore'] as const) for (const boundary of ['release', 'account', 'epoch', 'stream', 'abort']) {
  test('a committed ' + operation + ' rejects delivery after ' + boundary, async t => {
    const f = await fixture(t);
    const identity = expected(f);
    f.state.afterCommit = () => {
      if (boundary === 'release') void f.release();
      if (boundary === 'account') f.switchOwner();
      if (boundary === 'epoch') f.reinstall();
      if (boundary === 'stream') f.state.connected = false;
      if (boundary === 'abort') f.controller.abort();
    };
    if (operation === 'edit') {
      await assert.rejects(f.attach(edit)('s', 'm', 'late'));
      assert.equal(f.content(), 'late');
    } else {
      await assert.rejects(f.attach(restore)('archived', identity));
      assert.deepEqual(f.writes('archived'), ['active']);
    }
    assert.equal(f.replies.at(-1)!(), false);
    assert.equal(f.kinds('subagent_runs_changed').length, 0);
    assert.equal(f.kinds('session_changed').length, 0);
    assert.equal(f.syncs(), 0);
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
      assert.ok(slow.first.some(ms => ms > 0));
      t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
    }
  });
}
