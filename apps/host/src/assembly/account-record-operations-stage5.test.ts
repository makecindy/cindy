import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { createDesktopRemoteOutboxStore } from '../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { listBotProjectOptions } from '../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { createAccountRecordSources } from '../agent/account-record-sources.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createEventHub } from '../events.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { DESKTOP_REMOTE_OUTBOX_TTL_MS } from '../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { assembleAccountRecordOperations, type RecordCaller, type RecordOwner } from './account-record-operations-stage5.js';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { readShownCardClientIds } from '../../../desktop/src/main/git-context/shownCards.js';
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
  const runtime: Parameters<typeof assembleAccountRecordOperations>[1] = () => ({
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
  });
  const records = assembleAccountRecordOperations(() => state, runtime);
  return { a, b, records, runtime, source, actions: records.attach(source), notifications: () => notify,
    retire: () => { admitted = false; }, admit: () => { admitted = true; },
    reinstall: () => { state = { ...state, clientEpoch: 2 }; },
    nextOwner: () => { state = { ...state, db: b.db, accountDirectory: b.directory, ownerId: 'B', generation: 2 }; },
    setPublishHook: (hook: () => void) => { atPublish = hook; },
    expire: () => { clock += DESKTOP_REMOTE_OUTBOX_TTL_MS + 1; },
  };
}

const boundOpen = !!fs.constants.O_NOFOLLOW || process.platform === 'win32';
const needsNoFollow = { skip: boundOpen ? false : 'Runtime lacks a no-follow or pinned outbox open' };
function pinRefusal(error: unknown, codes: readonly string[]) {
  return process.platform === 'win32' && codes.includes((error as NodeJS.ErrnoException).code ?? '') ? error : undefined;
}
const temporaries = async (directory: string) => (await fs.promises.readdir(directory)).filter(name => name.endsWith('.tmp'));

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

test('stopping an outbox message keeps its delivery doubt and never brings back a removed message', needsNoFollow, async t => {
  const f = await fixture(t), a = f.actions;
  const record = { ...pending, id: 'message:s:c', updatedAt: 1000, localSeq: 0, deliveryMode: 'queue' };
  const stopped = { ...record, state: 'failed', needsDeliveryProof: true };
  await assert.rejects(a['desktop:remote-outbox:upsert'](stopped), /NOT_FOUND/);
  assert.equal((await a['desktop:remote-outbox:list']()).length, 0);
  await a['desktop:remote-outbox:upsert']({ ...record, state: 'confirming', needsDeliveryProof: true });
  await a['desktop:remote-outbox:upsert'](stopped);
  assert.deepEqual((await a['desktop:remote-outbox:list']()).map(row => row.state), ['confirming']);
});

test('a late queued write or claim never overrides a stopped outbox message', needsNoFollow, async t => {
  const f = await fixture(t), a = f.actions;
  const upsert = a['desktop:remote-outbox:upsert'], list = a['desktop:remote-outbox:list'];
  const record = { ...pending, id: 'message:s:c', updatedAt: 1000, localSeq: 0, deliveryMode: 'queue' };
  const base = await upsert(record);
  const stopped = await upsert({ ...record, state: 'failed', needsDeliveryProof: true });
  assert.ok(stopped.updatedAt > base.updatedAt);
  for (const late of [{ state: 'queued' }, { state: 'confirming', needsDeliveryProof: true }]) {
    assert.deepEqual(await upsert({ ...record, ...late, updatedAt: base.updatedAt }), stopped);
    assert.deepEqual(await list(), [stopped]);
  }
  const claimed = await upsert({ ...record, state: 'confirming', needsDeliveryProof: true, updatedAt: stopped.updatedAt });
  await upsert({ ...record, updatedAt: claimed.updatedAt });
  assert.deepEqual((await list()).map(row => row.state), ['queued']);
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

test('independent desktop and host writers publish consecutive records under one profile media lock', needsNoFollow, async t => {
  const f = await fixture(t), root = path.dirname(f.a.directory);
  const lock = createMediaPublicationLock(() => root);
  const source = `
    import { createScopedOutbox } from ${JSON.stringify(new URL('../../../desktop/src/main/maker-host/outboxOperationScopeCore.ts', import.meta.url).href)};
    import { createMediaPublicationLock } from ${JSON.stringify(new URL('../../../desktop/src/main/cindy-media/mediaPublicationLock.ts', import.meta.url).href)};
    const [root, accountDirectory, row] = process.argv.slice(1);
    const lock = createMediaPublicationLock(() => root);
    const store = createScopedOutbox({ accountDirectory, assertMediaAvailable() {}, withMediaLock(run) {
      process.send('waiting'); return lock.withMediaLock(run);
    } });
    const saved = await store.upsert({ origin: 'document', document: {}, read() {}, write() {} }, JSON.parse(row));
    process.send(saved.localSeq);
  `;
  const desktop = createDesktopRemoteOutboxStore({
    resolveOwnerScope: () => 'A', resolveProfileRoot: () => root, resolveFilePath: () => path.join(f.a.directory, queueFile),
    withMediaLock: work => lock.withMediaLock(async publish => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, root, f.a.directory,
        JSON.stringify({ ...pending, clientId: 'other', queued: { ...pending.queued, clientId: 'other' } })],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const exit = once(child, 'exit');
      const messages: unknown[] = [];
      child.on('message', message => messages.push(message));
      t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exit; });
      completed = exit.then(([code]) => { assert.equal(code, 0); assert.deepEqual(messages, ['waiting', 2]); });
      void completed.catch(() => {});
      await Promise.race([once(child, 'message'), exit.then(() => { throw Error('child exited before acquiring lock'); })]);
      return work(publish);
    }),
  });
  let completed: Promise<void> | undefined;
  assert.equal((await desktop.upsert(pending)).localSeq, 1);
  await completed;
  const saved = JSON.parse(await readFile(path.join(f.a.directory, queueFile), 'utf8'));
  assert.deepEqual(saved.records.map((record: { clientId: string }) => record.clientId), ['c', 'other']);
  assert.equal(saved.nextSeq, 3);
});

test('an existing account queue opens through its bound file identity, with no-follow wherever the platform has it', async t => {
  const f = await fixture(t), file = path.join(f.a.directory, queueFile);
  const bytes = JSON.stringify({ version: 1, nextSeq: 1, records: [] });
  await writeFile(file, bytes);
  const open = t.mock.method(fs, 'openSync');
  if (boundOpen) {
    assert.deepEqual(await f.actions['desktop:remote-outbox:list'](), []);
    await f.actions['desktop:remote-outbox:upsert'](pending);
    const flags = open.mock.calls.filter(c => path.basename(String(c.arguments[0])).startsWith(queueFile)).map(c => Number(c.arguments[1]));
    assert.ok(flags.length >= 3);
    if (fs.constants.O_NOFOLLOW) assert.ok(flags.every(flag => (flag & fs.constants.O_NOFOLLOW) !== 0));
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.records.map((record: { clientId: string }) => record.clientId), ['c']);
  } else {
    await assert.rejects(f.actions['desktop:remote-outbox:list'](), /No-follow outbox open unavailable/);
    await assert.rejects(f.actions['desktop:remote-outbox:upsert'](pending), /No-follow outbox open unavailable/);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});

for (const swap of ['file', 'link'] as const) {
  test('a queue replaced by a ' + swap + ' between its bound identity and the open is refused without publishing', needsNoFollow, async t => {
    const f = await fixture(t), file = path.join(f.a.directory, queueFile), other = path.join(f.b.directory, queueFile);
    await f.actions['desktop:remote-outbox:upsert'](pending);
    const original = await readFile(file, 'utf8');
    const sentinel = JSON.stringify({ version: 1, nextSeq: 9, records: [{ ...pending, clientId: 'other', localSeq: 8 }] });
    await writeFile(other, sentinel);
    if (swap === 'link') {
      try { await fs.promises.symlink(other, file + '.link', 'file'); }
      catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
          t.skip('Windows runner cannot create file symbolic links');
          return;
        }
        throw error;
      }
    } else await writeFile(file + '.link', original);
    for (const run of [() => f.actions['desktop:remote-outbox:list'](), () => f.actions['desktop:remote-outbox:upsert']({ ...pending, clientId: 'late' })]) {
      const openFile = fs.openSync;
      let swapped = 0;
      let blocked: unknown;
      const opens = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openFile>) => {
        if (!swapped && path.basename(String(args[0])) === queueFile) {
          swapped++;
          try { fs.renameSync(file, file + '.held'); }
          catch (error) {
            blocked = pinRefusal(error, ['EBUSY']);
            throw error;
          }
          fs.renameSync(file + '.link', file);
        }
        return openFile(...args);
      });
      const refused = await run().then(() => assert.fail('published'), (error: NodeJS.ErrnoException) => error);
      opens.mock.restore();
      assert.equal(swapped, 1);
      assert.equal(await readFile(other, 'utf8'), sentinel);
      assert.deepEqual(await temporaries(f.a.directory), []);
      if (blocked) {
        t.diagnostic('Windows pin refused the queue swap: ' + refused.code);
        assert.equal(refused, blocked);
        assert.equal(await readFile(file, 'utf8'), original);
        assert.equal(fs.existsSync(file + '.held'), false);
        assert.ok(fs.lstatSync(file + '.link'));
        fs.renameSync(file, file + '.held');
        fs.renameSync(file + '.held', file);
        continue;
      }
      if (swap === 'link' && fs.constants.O_NOFOLLOW) assert.equal(refused.code, 'ELOOP');
      else assert.match(refused.message, /outbox identity/i);
      assert.equal(await readFile(file + '.held', 'utf8'), original);
      fs.renameSync(file, file + '.link');
      fs.renameSync(file + '.held', file);
    }
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual((await f.actions['desktop:remote-outbox:list']()).map(record => record.clientId), ['c']);
  });
}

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
  let changedAfterRead = 0;
  let readBlocked: unknown;
  const hook = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (typeof args[0] === 'number') {
      changedAfterRead++;
      try { fs.renameSync(file, file + '.old'); }
      catch (error) {
        readBlocked = pinRefusal(error, ['EBUSY']);
        throw error;
      }
    }
    return bytes;
  });
  const stale = await f.actions['desktop:remote-outbox:list']().then(() => assert.fail('read'), (error: NodeJS.ErrnoException) => error);
  hook.mock.restore();
  assert.equal(changedAfterRead, 1);
  if (readBlocked) {
    t.diagnostic('Windows pin refused the rename after the descriptor read: ' + stale.code);
    assert.equal(stale, readBlocked);
    assert.equal(fs.existsSync(file + '.old'), false);
    assert.equal(await readFile(file, 'utf8'), original);
    fs.renameSync(file, file + '.old');
  } else assert.match(stale.message, /outbox identity/i);
  await fs.promises.rename(file + '.old', file);
  assert.deepEqual((await f.actions['desktop:remote-outbox:list']()).map(record => record.clientId), ['c']);
  const backup = f.a.directory + '-original';
  let redirected = 0;
  let pinned: unknown;
  const write = fs.writeFileSync;
  const swap = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (typeof args[0] === 'number' && fs.readdirSync(f.a.directory).some(name => name.endsWith('.tmp'))) {
      redirected++;
      try { fs.renameSync(f.a.directory, backup); }
      catch (error) {
        pinned = pinRefusal(error, ['EBUSY', 'EPERM']);
        throw error;
      }
      fs.symlinkSync(f.b.directory, f.a.directory, 'junction');
    }
  });
  const refused = await f.actions['desktop:remote-outbox:remove-session']('s').then(() => assert.fail('published'), (error: NodeJS.ErrnoException) => error);
  swap.mock.restore();
  assert.equal(redirected, 1);
  if (pinned) {
    t.diagnostic('Windows pin refused the directory rename: ' + refused.code);
    assert.equal(refused, pinned);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.equal(await readFile(other, 'utf8'), 'other account');
    assert.deepEqual(await fs.promises.readdir(f.a.directory), [queueFile]);
    assert.deepEqual(await fs.promises.readdir(f.b.directory), [queueFile]);
    assert.equal(fs.existsSync(backup), false);
    fs.renameSync(f.a.directory, backup);
    fs.renameSync(backup, f.a.directory);
    assert.deepEqual((await f.actions['desktop:remote-outbox:list']()).map(record => record.clientId), ['c']);
    return;
  }
  assert.match(refused.message, /outbox identity/i);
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

test('an attachment edit is rejected before SQLite clears review metadata or updates content', async t => {
  const f = await fixture(t);
  const snapshot = () => f.a.sqlite.prepare('SELECT total_changes() AS writes, content, agent_meta FROM messages').get();
  const before = snapshot();
  const edit = f.actions['local-db:messages:updateContent'];
  await assert.rejects(edit('s', 'm', [{ image: { url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' } }]),
    { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(snapshot(), before);
  assert.equal(f.notifications(), 0);
});

test('an edit that adds a card stays findable when the account changes right after it is saved', async t => {
  const f = await fixture(t);
  f.a.sqlite.exec("UPDATE messages SET role = 'tool_result', content = '{}', created_at = 1");
  const shown = () => readShownCardClientIds(f.a.db, 's', null, () => true);
  assert.deepEqual(await shown(), new Map());
  const pending = f.actions['local-db:messages:updateContent']('s', 'm', { ok: true, xdt_card_id: 'card-edited' });
  f.nextOwner();
  await assert.rejects(pending, /Account changed/);
  assert.deepEqual(await shown(), new Map([['card-edited', new Set(['m'])]]));
});

async function accountSourceFixture(t: TestContext) {
  const base = await fixture(t);
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'account-sources-')));
  const emptyProfile = async (root: string) => {
    assert.equal(root, profile);
    assert.deepEqual(fs.readdirSync(root).filter(file => file !== WRITER_ADMISSION_MARKER_FILE && !file.startsWith('writer-admission.sqlite')), []);
  };
  const occupancy = await acquireHostAdmission(profile, { verifyRetirement: emptyProfile, fenceDatabases: emptyProfile }, true);
  assert.ok(occupancy.admission);
  const ownerId = 'account-alpha';
  const configure = (id: string | null) => configureHostOwner({ userDataDir: profile, ownerId: id });
  configure(ownerId);
  let close = () => {};
  t.after(async () => {
    close();
    occupancy.release();
    configure(null);
    await rm(profile, { recursive: true, force: true });
  });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath, admission: occupancy.admission });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  close = () => {
    clearCurrentDbClient(client);
    if (opened.db.open) opened.db.close();
  };
  const bot = 'buddy';
  const directory = path.join(profile, 'project');
  await mkdir(directory);
  opened.drizzle.insert(schema.botProfiles).values({ id: bot, displayName: bot, createdAt: 1, updatedAt: 1 }).run();
  opened.drizzle.insert(schema.recentWorkdirs).values({ path: directory, lastUsedAt: 1 }).run();
  opened.drizzle.insert(schema.projectAliases).values({ projectKey: 'local:' + directory, alias: 'Alpha', updatedAt: 1 }).run();
  const [option] = await listBotProjectOptions([], [{ path: directory, exists: true }], [], () => [],
    () => occupancy.admission!.assertCurrent());
  const hub = createEventHub();
  let generation = 0, held = false;
  const sources = createAccountRecordSources({
    profileDir: profile, lease: () => occupancy.admission, profileHoldGeneration: () => generation,
    assertWritable() { if (held) throw new Error('writes held'); }, publish: hub.publish,
  });
  const root = sources.current()!.accountDirectory;
  await mkdir(root, { recursive: true });
  const operations = assembleAccountRecordOperations(sources.current, db => {
    const runtime = base.runtime(db);
    runtime.records.projectAccess = sources.projectAccess;
    return runtime;
  });
  const actions = operations.attach(base.source);
  const file = path.join(botProfileDir(root, bot), 'workbench.json');
  let before = () => {}, after = () => {}, publications = 0;
  const { writeFile: write, rename } = fs.promises;
  t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (String(args[0]).startsWith(file + '.')) before();
  });
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === file) { publications++; after(); }
  });
  return {
    file, directory, client, actions, opened, close, messages: base.notifications,
    link: (linked = true) => actions['local-db:bots:projects:set'](bot, option.id, linked),
    publications: () => publications, events: () => hub.getEventsSince(0),
    onStage(fn: () => void) { before = fn; }, onCommit(fn: () => void) { after = fn; },
    advance() { generation++; }, hold() { held = true; }, release: occupancy.release,
    switchOwner: () => configure('account-beta'), reinstall: () => setCurrentDbClient(client, ownerId),
    retireDocument() { base.source.document = {}; },
  };
}

test('M9 committed link survives hold and a lost unlink receipt is reconciled without replay', async t => {
  const f = await accountSourceFixture(t);
  f.onCommit(f.advance);
  assert.partialDeepStrictEqual(await f.link(), [{ name: 'Alpha', path: f.directory, linked: true }]);
  assert.partialDeepStrictEqual(f.events(), [
    { type: 'plugin_push', channel: 'maker:bot-workbench:changed', payload: { botId: 'buddy' } },
    { type: 'companion_roster_changed' },
  ]);
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).directories[0].path, f.directory);
  f.onCommit(() => { throw new Error('receipt lost'); });
  await assert.rejects(f.link(false), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')).directories, []);
  assert.partialDeepStrictEqual(await f.link(false), [{ linked: false }]);
  assert.equal(f.publications(), 2);
  f.close();
  const reader = new Database(f.opened.dbPath, { readonly: true });
  try {
    assert.deepEqual(reader.prepare('SELECT path FROM recent_workdirs').all(), [{ path: f.directory }]);
  } finally { reader.close(); }
});

test('M9 original admission and scope are required through the final workbench publication', async t => {
  const f = await accountSourceFixture(t);
  let end = () => {};
  for (const invalidate of [f.advance, () => { end = beginAppSessionBoundary(); }, f.release]) {
    f.onStage(invalidate);
    try { await assert.rejects(f.link(), /admission changed|Account changed|HANDOVER_UNVERIFIED/); }
    finally { end(); }
    assert.equal(f.publications(), 0);
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), []);
    assert.equal(f.events().length, 0);
  }
});

test('M9 staged workbench does not grant a replacement project or write across accounts', async t => {
  const f = await accountSourceFixture(t);
  f.onStage(() => {
    fs.renameSync(f.directory, f.directory + '-previous');
    fs.mkdirSync(f.directory);
  });
  await assert.rejects(f.link(), /Project changed/);
  f.onStage(f.switchOwner);
  await assert.rejects(f.link(), /Account changed/);
  assert.equal(f.publications(), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), []);
  assert.equal(f.events().length, 0);
});

test('M9 inactive buddy, redirected workbench and held writer never publish', async t => {
  const f = await accountSourceFixture(t);
  f.opened.drizzle.update(schema.botProfiles).set({ status: 'paused' }).run();
  await assert.rejects(f.link(), /not active/);
  f.opened.drizzle.update(schema.botProfiles).set({ status: 'active' }).run();
  await mkdir(path.dirname(path.dirname(f.file)), { recursive: true });
  await fs.promises.symlink(f.directory, path.dirname(f.file), 'junction');
  await assert.rejects(f.link(), /Unsafe resource path/);
  await fs.promises.unlink(path.dirname(f.file));
  f.hold();
  await assert.rejects(f.link(), /writes held/);
  assert.equal(f.publications(), 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

for (const edge of ['switchOwner', 'release', 'reinstall', 'retireDocument'] as const) {
  test('M9 no stale workbench delivery after ' + edge, async t => {
    const f = await accountSourceFixture(t);
    f.onCommit(f[edge]);
    await assert.rejects(f.link(), /Account changed|HANDOVER_UNVERIFIED|Document retired/);
    assert.equal(f.publications(), 1);
    assert.equal(f.events().length, 0);
  });
}

test('M9 message transaction rolls back on hold and loses delivery after real profile release', async t => {
  const f = await accountSourceFixture(t);
  const { db, drizzle: store, dbPath } = f.opened;
  store.insert(schema.sessions).values({ id: 's', createdAt: 1, updatedAt: 1 }).run();
  store.insert(schema.messages).values({ id: 'row', clientId: 'c', sessionId: 's', createdAt: 1, role: 'user', content: 'old' }).run();
  db.function('advance_hold', () => { f.advance(); return 1; });
  db.exec('CREATE TEMP TRIGGER advance AFTER UPDATE OF content ON messages BEGIN SELECT advance_hold(); END');
  const edit = () => f.actions['local-db:messages:updateContent']('s', 'c', 'updated');
  await assert.rejects(edit(), /admission changed/);
  assert.equal(db.prepare('SELECT content FROM messages').pluck().get(), 'old');
  db.exec('DROP TRIGGER advance');
  const pending = edit();
  const other = new Database(dbPath, { readonly: true });
  try { assert.equal(other.prepare('SELECT content FROM messages').pluck().get(), 'updated'); }
  finally { other.close(); }
  f.release();
  await assert.rejects(pending, /HANDOVER_UNVERIFIED/);
  assert.equal(f.messages(), 0);
  f.close();
  const reader = new Database(dbPath, { readonly: true });
  try { assert.equal(reader.prepare('SELECT content FROM messages').pluck().get(), 'updated'); }
  finally { reader.close(); }
});
