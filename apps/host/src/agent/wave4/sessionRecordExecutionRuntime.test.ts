import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { acquireSendToSessionLock, isSendToSessionLockHeldByCurrentCall } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { taskManagementStore } from '../../../../desktop/src/main/task-management/store.js';
import { assembleAccountRecordOperations, type RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { hostBlobStore } from '../../media-store.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { createSessionRecordExecutionRuntime } from './sessionRecordExecutionRuntime.js';

const patch = 'local-db:sessions:patch-meta';
const discard = 'local-db:sessions:discard-unused';
const archive = 'local-db:sessions:project-archive';
const restore = 'local-db:sessions:restore-if-archived';
const edit = 'local-db:messages:updateContent';
const history = 'local-db:history:query';

function unexpected(): never { throw new Error('Unexpected operation'); }

let migrated: Buffer | undefined;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-records-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const ownerId = 'session-owner';
  const state = { held: false, generation: 0, connected: true, busy: false,
    beforeTerminalTransaction() {}, onRecycle() {}, afterCommit() {}, onStatus() {} };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  if (migrated) fs.writeFileSync(ownerDatabasePath(profile, ownerId), migrated);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = opened.db;
  migrated ??= raw.serialize();
  const client = createDbClientForHandle(opened);
  const tx = client.tx.bind(client);
  client.tx = <R>(name: string, args: unknown, transfer?: unknown[], preSend?: () => void) => {
    if (name === 'sessions.setTerminalStatus') state.beforeTerminalTransaction();
    return tx<R>(name, args, transfer, preSend);
  };
  const member = client.withMemberDatabase!;
  client.withMemberDatabase = work => {
    const result = member(work);
    state.afterCommit();
    return result;
  };
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); raw.close(); });
  t.after(bindTaskRestoreRetention());
  const insert = raw.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,'project','cc',?,?)");
  for (const id of ['s', 'unused', 'archived', 'hidden', 'unrelated']) {
    insert.run(id, id, root, root, id === 'archived' ? id : 'active', id === 'hidden' ? 'bot' : 'desktop', Date.now(), Date.now());
  }
  const message = raw.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,'m','user',?,?,?)");
  for (const id of ['s', 'hidden']) message.run('message-' + id, id,
    JSON.stringify('needle ' + 'x'.repeat(2100)), '{"autoReviewUserText":"private-marker"}', Date.now());
  const accountDirectory = ownerScopedUserDataPath();
  fs.mkdirSync(accountDirectory, { recursive: true });
  const original = getCurrentDbClientSnapshot()!;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const current = (): RecordOwner => ({ ownerId, generation, accountDirectory, clientEpoch: original.clientEpoch,
    profile, db: client, lease: gate.admission, holdGeneration: state.generation });
  const publications: Record<string, unknown>[] = [];
  const recycle: unknown[][] = [];
  const derived: string[] = [];
  const capture = createSessionRecordExecutionRuntime({
    current, busy: () => state.busy, linkedCleanup: () => undefined,
    titleWritten: id => derived.push('title:' + id), invalidateSubagents: id => derived.push('invalidate:' + id),
    publish(id, patch) { publications.push({ id, ...patch }); },
    async recycle(id, _resources, keep, check) {
      assert.ok(isSendToSessionLockHeldByCurrentCall(id));
      state.onRecycle();
      check();
      recycle.push([id, keep, raw.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id)]);
    },
    async closeShared(id, check) { check(); derived.push('close:' + id); },
    statusChanged(row, status, preserve, check) {
      if (status === 'active') assert.ok(isSendToSessionLockHeldByCurrentCall(row.id));
      if (preserve) { check(); derived.push('keep:' + row.id); }
      state.onStatus();
    },
    async finish(id, _status, _summary, _children, check) { check(); derived.push('finish:' + id); },
  });
  const controller = new AbortController();
  const replies: (() => boolean)[] = [];
  function attach<K extends Parameters<typeof capture>[0]>(key: K, origin: 'document' | 'device' = 'document') {
    const binding = capture(key, {
      document: {}, origin, signal: controller.signal, sharedTask: false, registerReplyCheck: check => replies.push(check),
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
  const status = (id: string) => raw.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id);
  const content = () => raw.prepare("SELECT content FROM messages WHERE session_id='s'").pluck().get();
  const hold = () => { state.held = true; state.generation++; };
  return { root, profile, state, raw, client, status, content, hold, attach, controller, replies, derived, publications, recycle,
    release: gate.release, reinstall: () => setCurrentDbClient(client, ownerId),
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }) };
}

test('device history uses all four readers, filters hidden bots and caps context', async t => {
  const f = await fixture(t);
  assert.throws(() => f.attach(history)({ tool: 'list_sessions', args: {} }), /Authorized device/);
  const query = f.attach(history, 'device');
  await assert.rejects(query({ tool: 'list_sessions', args: { device: 'other' } }), /Invalid history/);
  for (const tool of ['list_teammates', 'list_tasks', 'list_sessions', 'search_chat_history']) {
    const result = await query({ tool, args: { remoteVisibleOnly: false, ...(tool === 'search_chat_history' && { query: 'needle', context_radius: 1 }) } });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 150));
    assert.doesNotMatch(JSON.stringify(result), /private-marker|"hidden"/);
    if (tool === 'search_chat_history') {
      const hits = result.hits as { context: { content: string }[] }[];
      assert.equal(hits.length, 1);
      assert.ok(hits[0]!.context[0]!.content.length <= 2000);
    }
  }
});

test('the original member writer edits once, publishes a preview and keeps the committed hold receipt', async t => {
  const f = await fixture(t);
  await f.attach(edit)('s', 'm', 'first');
  assert.equal(f.content(), 'first');
  assert.equal(f.publications[0]?.preview, 'first');
  f.state.afterCommit = f.hold;
  const row = await f.attach(edit)('s', 'm', 'committed');
  assert.equal(f.content(), 'committed');
  assert.equal(f.publications.at(-1)?.preview, 'committed');
  assert.ok(row && typeof row === 'object' && 'content' in row && row.content === 'committed');
  assert.equal(f.replies.at(-1)!(), true);
  await assert.rejects(f.attach(edit)('s', 'm', 'forbidden'));
  assert.equal(f.content(), 'committed');
});

test('unused cleanup recycles only after deletion and preserves used sessions', async t => {
  const f = await fixture(t);
  await assert.rejects(f.attach(discard)('s'));
  assert.equal(f.status('s'), 'active');
  assert.deepEqual(f.recycle, []);
  await f.attach(discard)('unused');
  assert.deepEqual(f.recycle, [['unused', undefined, 'deleted']]);
  assert.equal(f.status('unused'), 'deleted');
});

test('patch keeps local metadata fields and archiveOnRemoval keeps files', async t => {
  const f = await fixture(t);
  await f.attach(patch)('s', { title: 'named', pinnedAt: new Date().toISOString() });
  assert.equal(f.publications[0]?.title, 'named');
  const action = { directory: f.root, action: 'archiveOnRemoval', operation: 'apply', sessionId: 'unused' } as const;
  await assert.rejects(f.attach(archive, 'device')(action), /Invalid archive/);
  f.state.busy = true;
  assert.equal(await f.attach(archive)(action), 'running');
  f.state.busy = false;
  assert.equal(await f.attach(archive)(action), 'updated');
  assert.deepEqual(f.recycle, [['unused', 'keep', 'archived']]);
  assert.ok(f.derived.includes('keep:unused'));
  assert.equal(f.status('unused'), 'archived');
});

test('project membership is rechecked by SQLite when relocation races archive', async t => {
  const f = await fixture(t);
  f.state.beforeTerminalTransaction = () => { f.raw.prepare("UPDATE sessions SET project_dir=?,working_dir=? WHERE id='unused'").run('other', 'other'); };
  await assert.rejects(f.attach(archive)({ directory: f.root, operation: 'apply', action: 'archive', sessionId: 'unused' }));
  assert.equal(f.status('unused'), 'active');
  assert.equal(f.raw.prepare("SELECT project_dir FROM sessions WHERE id='unused'").pluck().get(), 'other');
  assert.deepEqual(f.recycle, []);
  assert.equal(f.publications.length, 0);
});

test('restore waits on the send route, compares expected identity and retains the original task', async t => {
  const f = await fixture(t);
  const expected = { workspaceKind: 'project', workingDir: f.root, remoteHostId: null } as const;
  const request = f.attach(restore);
  assert.equal(await request('archived', { ...expected, remoteHostId: 'wrong' }), null);
  assert.equal(f.publications.length, 0);
  const release = await acquireSendToSessionLock('archived');
  const result = request('archived', expected);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.status('archived'), 'archived');
  } finally { release(); }
  assert.ok(await result);
  assert.equal(f.status('archived'), 'active');
  assert.equal(f.publications[0]?.status, 'active');
  assert.ok(taskManagementStore.restoredAt().archived);
});

test('hold while queued or before the terminal transaction writes no status or cleanup marker', async t => {
  const f = await fixture(t);
  const release = await acquireSendToSessionLock('unused');
  const pending = f.attach(discard)('unused');
  f.hold();
  f.state.held = false;
  release();
  await assert.rejects(pending);
  assert.equal(f.status('unused'), 'active');
  f.state.beforeTerminalTransaction = f.hold;
  await assert.rejects(f.attach(patch)('s', { status: 'archived' }));
  assert.equal(f.status('s'), 'active');
  assert.deepEqual(f.recycle, []);
  assert.deepEqual(f.publications, []);
});

test('a hold after the restore commits preserves the receipt without derived writes', async t => {
  const f = await fixture(t);
  f.state.afterCommit = f.hold;
  const row = await f.attach(restore)('archived', { workingDir: f.root, workspaceKind: 'project', remoteHostId: null });
  assert.ok(row);
  assert.equal(f.status('archived'), 'active');
  assert.equal(f.replies.at(-1)!(), true);
  assert.equal(f.publications.length, 1);
});

test('retiring a captured profile before a member edit leaves the message untouched', async t => {
  const f = await fixture(t);
  const invoke = f.attach(edit);
  const original = f.content();
  await f.release();
  await assert.rejects(async () => invoke('s', 'm', 'late'));
  assert.equal(f.content(), original);
  assert.deepEqual(f.publications, []);
});

for (const boundary of ['release', 'account', 'epoch', 'stream', 'abort']) {
  test('a committed edit rejects delivery after ' + boundary, async t => {
    const f = await fixture(t);
    f.state.afterCommit = () => {
      if (boundary === 'release') void f.release();
      if (boundary === 'account') f.switchOwner();
      if (boundary === 'epoch') f.reinstall();
      if (boundary === 'stream') f.state.connected = false;
      if (boundary === 'abort') f.controller.abort();
    };
    await assert.rejects(f.attach(edit)('s', 'm', 'original'));
    assert.equal(f.content(), 'original');
    assert.equal(f.replies.at(-1)!(), false);
    assert.deepEqual(f.publications, []);
  });
}

test('captured member edit cannot reacquire a new hold generation', async t => {
  const f = await fixture(t);
  const invoke = f.attach(edit);
  const before = f.content();
  f.hold();
  f.state.held = false;
  await assert.rejects(invoke('s', 'm', 'expired'));
  assert.equal(f.content(), before);
});

test('unused deletion delivers even when a hold stops its subsequent recycle marker', async t => {
  const f = await fixture(t);
  f.state.onRecycle = f.hold;
  await f.attach(discard)('unused');
  assert.equal(f.status('unused'), 'deleted');
  assert.deepEqual(f.recycle, []);
  assert.equal(f.publications[0]?.status, 'deleted');
  assert.equal(f.replies.at(-1)!(), true);
});

test('media pins and edits commit together once and a missing blob rolls both back', async t => {
  const f = await fixture(t);
  const blob = await hostBlobStore.writeBlob({ buffer: Buffer.from('image'), mimeType: 'image/png' });
  f.raw.prepare('INSERT INTO media_blobs(hash,ext,mime_type,bytes,is_cache,created_at,last_access_at) VALUES(?,?,?,?,1,1,1)')
    .run(blob.hash, blob.ext, blob.mimeType, blob.bytes);
  const count = () => f.raw.prepare("SELECT count(*) FROM media_refs WHERE ref_kind='session-attachment' AND ref_id='s'").pluck().get();
  const cached = () => f.raw.prepare('SELECT is_cache FROM media_blobs WHERE hash=?').pluck().get(blob.hash);
  const before = f.content();
  await assert.rejects(f.attach(edit)('s', 'm', [blob.url, blob.url.replace(blob.hash, 'a'.repeat(64))]), /Attachment unavailable/);
  assert.equal(f.content(), before);
  assert.equal(count(), 0);
  assert.equal(cached(), 1);
  await f.attach(edit)('s', 'm', blob.url);
  f.state.afterCommit = f.hold;
  await f.attach(edit)('s', 'm', blob.url);
  assert.equal(f.content(), blob.url);
  assert.equal(count(), 1);
  assert.equal(cached(), 0);
  assert.equal(f.replies.at(-1)!(), true);
});
