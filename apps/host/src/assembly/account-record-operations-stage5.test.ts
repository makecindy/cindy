import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { DESKTOP_REMOTE_OUTBOX_TTL_MS } from '../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { assembleAccountRecordOperations, type RecordCaller, type RecordOwner } from './account-record-operations-stage5.js';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { restoreAccountSession } from '../../../desktop/src/main/localDb/ipc/accountRecordActionsCore.js';

function unexpected(): never { throw new Error('unexpected dependency'); }

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'account-actions-')));
  const opened: Database.Database[] = [];
  t.after(async () => { for (const db of opened) db.close(); await rm(root, { recursive: true, force: true }); });
  async function account(id: string) {
    const directory = path.join(root, id);
    await mkdir(directory);
    const file = path.join(root, id + '.sqlite');
    const sqlite = new Database(file);
    opened.push(sqlite);
    sqlite.exec(`CREATE TABLE messages(id, session_id, client_id, content, agent_meta, role, rewind_at,tool_use_id,agent_kind,created_at);
      CREATE TABLE sessions(id,list_preview,list_preview_role);
      INSERT INTO messages(id,session_id,client_id,content,agent_meta,role,rewind_at) VALUES ('row','s','m','old','{"autoReviewUserText":1}','user',null)`);
    const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    return { file, sqlite, db, directory };
  }
  const a = await account('A'), b = await account('B');
  const lease = { profile: root, assertCurrent() { if (!admitted) throw new Error('lease retired'); } };
  let admitted = true, clock = 1000, atPublish = () => {}, notify = 0;
  let state: RecordOwner = { ownerId: 'A', generation: 1, profile: root, accountDirectory: a.directory,
    db: a.db, clientEpoch: 1, holdGeneration: 1, lease };
  const source = { document: {}, origin: 'document' as const, sharedTask: false, assertAuthorized(_channel: string) {} };
  const records = assembleAccountRecordOperations(() => state, () => ({
    records: {
      assertTopicWriter: unexpected, ensureTopic: unexpected, listTopics: unexpected,
      projectAccess: unexpected, updateProfile: unexpected, approveAdditions: unexpected,
      generateDraft: unexpected, generateAvatar: unexpected, queryVisibleHistory: unexpected,
      capHistoryContext: unexpected, afterMessageEdit: async row => { notify++; return row; },
      withSessionLock: unexpected, patch: unexpected, projectMembers: unexpected, busy: unexpected,
      beforeRestore: unexpected, afterRestore: unexpected,
    },
    shares: { prepareUnlock: unexpected, cancel: unexpected, commit: unexpected, observeCommitted: unexpected },
    outbox: { now: () => clock, assertMediaAvailable: unexpected,
      withMediaLock: run => run(() => atPublish()),
    },
  }));
  return { a, b, records, source, actions: records.attach(source), notifications: () => notify,
    retire: () => { admitted = false; }, admit: () => { admitted = true; },
    reinstall: () => { state = { ...state, clientEpoch: 2 }; },
    nextOwner: () => { state = { ...state, db: b.db, accountDirectory: b.directory, ownerId: 'B', generation: 2 }; },
    setPublishHook: (hook: () => void) => { atPublish = hook; },
    expire: () => { clock += DESKTOP_REMOTE_OUTBOX_TTL_MS + 1; },
  };
}

const needsNoFollow = { skip: fs.constants.O_NOFOLLOW ? false : 'Runtime lacks O_NOFOLLOW' };

test('outbox rechecks the original lease at atomic replace, including dirty list and unmatched remove', needsNoFollow, async t => {
  const f = await fixture(t), a = f.actions;
  const file = path.join(f.a.directory, 'desktop-remote-outbox.json');
  const other = path.join(f.b.directory, 'desktop-remote-outbox.json');
  await writeFile(other, 'sentinel');
  const record = { kind: 'message', id: 'message:s:c', deviceId: 'device', sessionId: 's', clientId: 'c',
    createdAt: 1000, updatedAt: 1000, localSeq: 0, deliveryMode: 'queue', state: 'queued',
    queued: { clientId: 'c', content: 'fixture', createdAt: new Date(1000).toISOString() } };
  const [first, second] = await Promise.all([a['desktop:remote-outbox:upsert'](record), a['desktop:remote-outbox:upsert'](record)]);
  assert.equal(first.localSeq, second.localSeq);
  assert.equal((await a['desktop:remote-outbox:list']()).length, 1);
  assert.equal(await a['desktop:remote-outbox:remove']({ sessionId: 's', clientId: 'c', kind: 'creation' }), false);
  const creation = { ...record, kind: 'creation', id: 'creation:s:c', createArgs: {}, firstMessage: record.queued };
  await a['desktop:remote-outbox:upsert'](creation);
  assert.equal(await a['desktop:remote-outbox:remove']({ sessionId: 's', clientId: 'c', kind: 'creation' }), true);
  assert.deepEqual((await a['desktop:remote-outbox:list']()).map(r => r.kind), ['message']);
  await a['desktop:remote-outbox:upsert'](creation);
  assert.equal(await a['desktop:remote-outbox:remove']({ sessionId: 's', clientId: 'c' }), true);
  assert.equal((await a['desktop:remote-outbox:list']()).length, 0);
  await a['desktop:remote-outbox:upsert'](record);
  const original = await readFile(file, 'utf8');
  f.expire();
  f.setPublishHook(f.retire);
  await assert.rejects(a['desktop:remote-outbox:list'](), /lease retired/);
  assert.equal(await readFile(file, 'utf8'), original);
  f.admit();
  await assert.rejects(a['desktop:remote-outbox:remove']({ sessionId: 'x', clientId: 'c' }), /lease retired/);
  assert.equal(await readFile(file, 'utf8'), original);
  f.admit(); f.setPublishHook(f.nextOwner);
  await assert.rejects(a['desktop:remote-outbox:remove-session']('s'), /Account changed/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readFile(other, 'utf8'), 'sentinel');
});

test('a reinstalled database client retires old operations even with the identical handle', async t => {
  const f = await fixture(t);
  f.reinstall();
  await assert.rejects(async () => f.actions['local-db:messages:updateContent']('s', 'm', 'wrong'), /Account changed/);
  assert.deepEqual(f.a.sqlite.prepare('SELECT content FROM messages').all(), [{ content: 'old' }]);
  assert.equal(f.notifications(), 0);
});

const pending = { kind: 'message', deviceId: 'device', sessionId: 's', clientId: 'c', createdAt: 1,
  queued: { clientId: 'c', content: 'synthetic', createdAt: new Date(1).toISOString() } };
const queueFile = 'desktop-remote-outbox.json';

test('an existing account queue opens only with native no-follow protection', async t => {
  const f = await fixture(t), file = path.join(f.a.directory, queueFile);
  const bytes = JSON.stringify({ version: 1, nextSeq: 1, records: [] });
  await writeFile(file, bytes);
  const open = t.mock.method(fs, 'openSync');
  if (fs.constants.O_NOFOLLOW || process.platform === 'win32') {
    assert.deepEqual(await f.actions['desktop:remote-outbox:list'](), []);
    const saved = await f.actions['desktop:remote-outbox:upsert'](pending);
    assert.equal(saved.localSeq, 1);
    assert.deepEqual(await f.actions['desktop:remote-outbox:list'](), [saved]);
    const flags = open.mock.calls.filter(c => String(c.arguments[0]).startsWith(file)).map(c => Number(c.arguments[1]));
    if (fs.constants.O_NOFOLLOW) {
      assert.ok(flags.length >= 3);
      assert.ok(flags.every(flag => (flag & fs.constants.O_NOFOLLOW) !== 0));
    } else {
      assert.deepEqual(flags, []);
    }
  } else {
    await assert.rejects(f.actions['desktop:remote-outbox:list'](), /No-follow outbox open unavailable/);
    await assert.rejects(f.actions['desktop:remote-outbox:upsert'](pending), /No-follow outbox open unavailable/);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});

test('lease loss inside the media lock creates no directories or temporary files', async t => {
  const f = await fixture(t);
  const mkdir = t.mock.method(fs.promises, 'mkdir');
  const mkdirSync = t.mock.method(fs, 'mkdirSync');
  const write = t.mock.method(fs.promises, 'writeFile');
  const open = t.mock.method(fs, 'openSync');
  f.setPublishHook(f.retire);
  await assert.rejects(f.actions['desktop:remote-outbox:upsert'](pending), /lease retired/);
  assert.equal(mkdir.mock.callCount() + mkdirSync.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(open.mock.calls.filter(call => String(call.arguments[0]).endsWith('.tmp')).length, 0);
  assert.deepEqual(await fs.promises.readdir(f.a.directory), []);
});

test('physical account directory and queue file must remain bound for reads and publication', async t => {
  const f = await fixture(t), actions = f.actions;
  const file = path.join(f.a.directory, queueFile), other = path.join(f.b.directory, queueFile);
  const sentinel = JSON.stringify({ version: 1, nextSeq: 2, records: [{ ...pending, localSeq: 1 }] });
  await writeFile(other, sentinel);
  const reads = t.mock.method(fs, 'readFileSync');
  const publishes = t.mock.method(fs, 'renameSync');
  const denied = async () => {
    await assert.rejects(actions['desktop:remote-outbox:list'](), /outbox identity/i);
    await assert.rejects(actions['desktop:remote-outbox:upsert'](pending), /outbox identity/i);
    assert.equal(await readFile(other, 'utf8'), sentinel);
  };
  if (process.platform !== 'win32' || fs.constants.O_NOFOLLOW) {
    await fs.promises.symlink(other, file, 'file');
    await denied();
    await fs.promises.unlink(file);
  }
  await fs.promises.rename(f.a.directory, f.a.directory + '-original');
  await fs.promises.symlink(f.b.directory, f.a.directory, 'junction');
  await denied();
  await fs.promises.unlink(f.a.directory);
  await fs.promises.rename(f.b.directory, f.a.directory);
  await assert.rejects(actions['desktop:remote-outbox:list'](), /outbox identity/i);
  await assert.rejects(actions['desktop:remote-outbox:upsert'](pending), /outbox identity/i);
  assert.equal(await readFile(file, 'utf8'), sentinel);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(publishes.mock.callCount(), 0);
});

test('revocation at the temporary descriptor or final replace leaves the old queue intact', needsNoFollow, async t => {
  const f = await fixture(t), file = path.join(f.a.directory, queueFile);
  await f.actions['desktop:remote-outbox:upsert'](pending);
  const original = await readFile(file, 'utf8');
  for (const stage of ['empty', 'written']) {
    f.admit();
    const openFile = fs.openSync, writeFile = fs.writeFileSync;
    const opens = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openFile>) => {
      const fd = openFile(...args);
      if (stage === 'empty' && String(args[0]).endsWith('.tmp')) f.retire();
      return fd;
    });
    const writes = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFile>) => {
      writeFile(...args);
      if (stage === 'written') f.retire();
    });
    const renames = t.mock.method(fs, 'renameSync');
    await assert.rejects(f.actions['desktop:remote-outbox:remove-session']('s'), /lease retired/);
    assert.equal(writes.mock.callCount(), stage === 'empty' ? 0 : 1);
    assert.equal(renames.mock.callCount(), 0);
    opens.mock.restore(); writes.mock.restore(); renames.mock.restore();
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await fs.promises.readdir(f.a.directory), [queueFile]);
  }
});

test('a changed file after its descriptor read or a redirected directory at publication invalidates the operation', needsNoFollow, async t => {
  const f = await fixture(t), file = path.join(f.a.directory, queueFile), other = path.join(f.b.directory, queueFile);
  await f.actions['desktop:remote-outbox:upsert'](pending);
  const original = await readFile(file, 'utf8');
  await writeFile(other, 'other account');
  const read = fs.readFileSync;
  const hook = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (typeof args[0] === 'number') fs.renameSync(file, file + '.old');
    return bytes;
  });
  await assert.rejects(f.actions['desktop:remote-outbox:list'](), /outbox identity/i);
  hook.mock.restore();
  await fs.promises.rename(file + '.old', file);
  const backup = f.a.directory + '-original';
  f.setPublishHook(() => {
    if (fs.readdirSync(f.a.directory).some(name => name.endsWith('.tmp'))) {
      fs.renameSync(f.a.directory, backup);
      fs.symlinkSync(f.b.directory, f.a.directory, 'junction');
    }
  });
  await assert.rejects(f.actions['desktop:remote-outbox:remove-session']('s'), /outbox identity/i);
  assert.equal(await readFile(other, 'utf8'), 'other account');
  assert.deepEqual(await fs.promises.readdir(f.b.directory), [queueFile]);
  assert.equal(await readFile(path.join(backup, queueFile), 'utf8'), original);
});

test('a stale attachment, revoked admission or changed database cannot edit either account', async t => {
  const f = await fixture(t);
  const old = f.actions;
  f.source.document = {};
  assert.throws(() => old['local-db:messages:updateContent']('s', 'm', 'wrong'), /Document retired/);
  const next = f.records.attach(f.source);
  f.retire();
  await assert.rejects(next['local-db:messages:updateContent']('s', 'm', 'wrong'), /lease retired/);
  f.admit();
  await next['local-db:messages:updateContent']('s', 'm', 'correct');
  f.nextOwner();
  assert.throws(() => next['local-db:messages:updateContent']('s', 'm', 'wrong'), /Account changed/);
  for (const [file, content, meta] of [[f.a.file, 'correct', '{}'], [f.b.file, 'old', '{"autoReviewUserText":1}']]) {
    const reader = new Database(file, { readonly: true });
    try { assert.deepEqual(reader.prepare('SELECT content, agent_meta FROM messages').all(), [{ content, agent_meta: meta }]); }
    finally { reader.close(); }
  }
  assert.equal(f.notifications(), 1);
});

test('restore matches the archived workspace and executor in SQLite, including null and absent sessions', async () => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [schema.sessions, schema.messages, schema.imBindings, schema.botSessionLinks, schema.taskTags, schema.sessionTaskTags, schema.pluginTaskRequests] as SQLiteTable[]) {
      const { name, columns } = getTableConfig(table);
      sqlite.exec('CREATE TABLE "' + name + '" (' + columns.map(col => '"' + col.name + '" ' + col.getSQLType()).join(',') + ')');
    }
    const store = drizzle(sqlite, { schema });
    const client = createDbClientForHandle({ db: sqlite, drizzle: store });
    await store.insert(schema.sessions).values({ id: 'one', workingDir: '/project',
      workspaceKind: 'project', status: 'archived', createdAt: 1, updatedAt: 1 });
    const expected = { workingDir: '/project', workspaceKind: 'project', remoteHostId: null } as const;
    const admitted = () => {};
    for (const stale of [{ ...expected, workingDir: '/other' }, { ...expected, workspaceKind: 'dialogue' as const },
      { ...expected, remoteHostId: 'another-device' }]) {
      assert.equal(await restoreAccountSession(client, 'one', stale, admitted), null);
    }
    await assert.rejects(restoreAccountSession(client, 'missing', expected, admitted), /unavailable/);
    assert.equal((await restoreAccountSession(client, 'one', expected, admitted))?.status, 'active');
    assert.equal(await restoreAccountSession(client, 'one', expected, admitted), null);
  } finally { sqlite.close(); }
});

test('history requires the authenticated device grant and outbox stays bound to a local document', async t => {
  const f = await fixture(t);
  assert.throws(() => f.actions['local-db:history:query']({}), /Authorized device/);
  const device: RecordCaller = { ...f.source, origin: 'device', assertAuthorized(channel) {
    assert.equal(channel, 'desktop:remote-outbox:list');
  } };
  await assert.rejects(f.records.attach(device)['desktop:remote-outbox:list'](), /Trusted outbox document/);
  assert.throws(() => f.records.attach({ ...device, sharedTask: true })['local-db:history:query']({}), /Caller changed/);
  assert.equal(Object.keys(f.actions).length, 19);
});
