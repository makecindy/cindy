import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { AddressInfo } from 'node:net';
import { COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_MERGE_CHANNEL } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { registerCompanionCloudControl } from '../../../desktop/src/main/companion-cloud/control.js';
import { DEFAULT_MEMORY_CONFIG, MemoryStorage } from '@cindy/maker-core';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botProfiles, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.js';
import { createIsolatedCompanionMergeStore } from './companion-merge-local.js';

const keep = { actorId: 'keep', installationId: 'install-keep', sessionId: 'kept-session' };
const source = { actorId: 'source', installationId: 'install-source' };
const other = { actorId: 'other', installationId: 'install-other' };
const selection = { keep, sources: [source, other] };
const entry = { kind: 'message', id: 'message-1', role: 'user', createdAt: 42, text: 'first message' } as const;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-local-merge-'));
  const file = path.join(dir, 'merge.sqlite');
  const handles = new Set<Database.Database>();
  let removal: Promise<void> | undefined;
  function drain() {
    return removal ??= (async () => {
      for (const handle of handles) if (handle.open) handle.close();
      await fs.promises.rm(dir, { recursive: true, force: true });
    })();
  }
  t.after(drain);
  let scope = { ownerId: 'owner-a', ownerGeneration: 1, databaseIdentity: {}, holdGeneration: 0 };
  let held = false;
  let onWriteCheck: (() => void) | undefined;
  function open(readonly = false) {
    const database = new Database(file, { timeout: 0, readonly });
    handles.add(database);
    const store = createIsolatedCompanionMergeStore({
      database,
      readScope: () => scope,
      assertWritable() {
        onWriteCheck?.();
        if (held) throw new Error('PROFILE_HELD');
      },
    });
    return { store, database };
  }
  return {
    dir, file, open, drain,
    bytes: () => fs.readFileSync(file),
    setHeld(value: boolean) { held = value; scope = { ...scope, holdGeneration: scope.holdGeneration + 1 }; },
    setOwner(ownerId: string) { scope = { ...scope, ownerId, ownerGeneration: scope.ownerGeneration + 1 }; },
    replaceDb() { scope = { ...scope, databaseIdentity: {} }; },
    changeHoldGeneration() { scope = { ...scope, holdGeneration: scope.holdGeneration + 2 }; },
    onWriteCheck(callback: () => void) { onWriteCheck = callback; },
  };
}

test('reopening after an unobserved response finds the original intent in its owner', t => {
  const f = fixture(t);
  const first = f.open();
  first.store.initialize();
  const original = first.store.begin({ ...selection, intentId: 'first-user-action' });
  const secondIntent = first.store.begin({ ...selection, intentId: 'second-user-action' });
  first.database.close();

  f.setHeld(true);
  const before = f.bytes();
  const reopened = f.open(true);
  assert.deepEqual(reopened.store.find({ ...selection, sources: [other, source] }), [
    { id: original, intentId: 'first-user-action' }, { id: secondIntent, intentId: 'second-user-action' },
  ]);
  assert.deepEqual(f.bytes(), before);

  f.setOwner('owner-b');
  assert.throws(() => reopened.store.find(selection), /MERGE_OWNER_CHANGED/);
  assert.throws(() => f.open(true).store.find(selection), /MERGE_OWNER_CHANGED/);
  f.setOwner('owner-a');
  assert.throws(() => reopened.store.find(selection), /MERGE_OWNER_CHANGED/);
  assert.deepEqual(f.open(true).store.find(selection).map(row => row.id), [original, secondIntent]);
});

test('a lost local import response can be read and replayed exactly once after reopening', t => {
  const f = fixture(t);
  const { store, database } = f.open();
  store.initialize();
  const id = store.begin({ ...selection, intentId: 'original' });
  store.importLocal({ operationId: id, source: other, stepId: 'old-memory', entries: [
    { kind: 'memory', id: 'old', name: 'facts.md', text: 'kept original' },
  ] }, store.captureWriteAdmission());
  const request = { operationId: id, source, stepId: 'import-body', entries: [
    { kind: 'memory', id: 'new', name: 'facts.md', text: 'source original' },
    { kind: 'attachment', id: 'attachment', bytes: Buffer.from('local attachment') },
    entry, { ...entry, id: 'message-2', text: 'second message at the same instant' },
  ] } as const;
  store.importLocal(request, store.captureWriteAdmission());
  database.close();

  const reopened = f.open();
  const admission = reopened.store.captureWriteAdmission();
  const receipt = { status: 'committed', memories: 1, attachments: 1, messages: 2, renamed: ['facts-source.md'] };
  assert.deepEqual(reopened.store.receipt(request), receipt);
  assert.deepEqual(reopened.store.importLocal(request, admission), receipt);
  assert.deepEqual(reopened.store.rememberUnknown(request, admission), receipt);
  assert.throws(() => reopened.store.importLocal({ ...request, entries: [entry] }, admission), /MERGE_STEP_CONFLICT/);
  assert.deepEqual(reopened.store.readOperation(id)?.stats,
    { memories: 2, attachments: 1, messages: 2, renamed: ['facts-source.md'] });
  assert.deepEqual(reopened.database.prepare('SELECT kind, count(*) AS count FROM merge_local_entries GROUP BY kind ORDER BY kind').all(), [
    { kind: 'attachment', count: 1 }, { kind: 'memory', count: 2 }, { kind: 'message', count: 2 },
  ]);
  const bodies = reopened.database.prepare<[], { body: Buffer }>(
    "SELECT body FROM merge_local_entries WHERE kind = 'message' ORDER BY rowid",
  ).all().map(row => JSON.parse(row.body.toString()));
  assert.deepEqual(bodies.map(body => [body.createdAt, body.text]), [[42, 'first message'], [42, 'second message at the same instant']]);
  assert.equal(reopened.database.prepare<[], Buffer>(
    "SELECT body FROM merge_local_entries WHERE kind = 'attachment'",
  ).pluck().get()?.toString(), 'local attachment');
});

test('a process exit after commit and before reply leaves the import and receipt together', t => {
  const f = fixture(t);
  const first = f.open();
  first.store.initialize();
  const operationId = first.store.begin({ ...selection, intentId: 'crash-before-reply' });
  first.database.close();
  const step = { operationId, source, stepId: 'imported-in-child' };
  const script = `
    import Database from 'better-sqlite3';
    import { createIsolatedCompanionMergeStore } from ${JSON.stringify(new URL('./companion-merge-local.ts', import.meta.url).href)};
    const database = new Database(process.argv[1], { timeout: 0 });
    const scope = { ownerId: 'owner-a', ownerGeneration: 1, databaseIdentity: {}, holdGeneration: 0 };
    const store = createIsolatedCompanionMergeStore({ database, readScope: () => scope, assertWritable() {} });
    store.importLocal(JSON.parse(process.argv[2]), store.captureWriteAdmission());
    process.exit(73);
  `;
  const child = spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '--eval', script, '--', f.file,
    JSON.stringify({ ...step, entries: [entry] }),
  ], { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 73, child.stderr);

  f.setHeld(true);
  const reopened = f.open(true);
  const receipt = { status: 'committed', memories: 0, attachments: 0, messages: 1, renamed: [] };
  assert.deepEqual(reopened.store.receipt(step), receipt);
  assert.equal(reopened.database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 1);
  f.setHeld(false);
  const writer = f.open().store;
  assert.deepEqual(writer.importLocal({ ...step, entries: [entry] }, writer.captureWriteAdmission()), receipt);
  assert.equal(reopened.database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 1);
});

test('a previously suppressed exact message is not imported by a later step', t => {
  const { store, database } = fixture(t).open();
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'removed-message' });
  const result = { status: 'committed', memories: 0, attachments: 0, messages: 0, renamed: [] };
  const batch = { operationId, source, stepId: 'removed', entries: [{ ...entry, removed: true }] };
  assert.deepEqual(store.importLocal(batch, store.captureWriteAdmission()), result);
  assert.deepEqual(store.importLocal({ ...batch, stepId: 'later', entries: [entry] }, store.captureWriteAdmission()), result);
  assert.deepEqual(database.prepare('SELECT removed FROM merge_local_entries').all(), [{ removed: 1 }]);
});

test('unknown and unobserved receipts are separate, and capacity preserves unknown operations', t => {
  const f = fixture(t);
  const { store } = f.open();
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'uncertain' });
  const step = { operationId, source, stepId: 'unknown' };
  assert.equal(store.receipt(step), undefined);
  const admission = store.captureWriteAdmission();
  assert.deepEqual(store.rememberUnknown(step, admission), { status: 'RESULT_UNKNOWN' });
  for (let i = 1; i < 128; i++) store.begin({ ...selection, intentId: 'remaining-' + i });
  assert.throws(() => store.begin({ ...selection, intentId: 'new-after-capacity' }), /MERGE_OPERATION_LIMIT/);
  assert.throws(() => store.begin({ ...selection, intentId: 'uncertain', sources: [other] }), /MERGE_INTENT_CONFLICT/);
  assert.deepEqual(f.open(true).store.receipt(step), { status: 'RESULT_UNKNOWN' });
  assert.deepEqual(store.importLocal({ ...step, entries: [entry] }, admission), { status: 'RESULT_UNKNOWN' });
  assert.throws(() => store.importLocal({ ...step, source: { ...source, installationId: 'changed' }, entries: [entry] }, admission),
    /MERGE_SOURCE_CHANGED/);
  assert.equal(f.open(true).database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 0);
});

test('an outer rollback cannot invalidate a returned operation or committed receipt', t => {
  const f = fixture(t);
  const { store, database } = f.open();
  store.initialize();
  const reader = f.open(true);
  const operationId = store.begin({ ...selection, intentId: 'durable' });
  const step = { operationId, source, stepId: 'body' };
  const admission = store.captureWriteAdmission();
  assert.deepEqual(reader.store.find(selection), [{ id: operationId, intentId: 'durable' }]);

  database.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => store.importLocal({ ...step, entries: [entry] }, admission), /MERGE_NESTED_TRANSACTION/);
    assert.throws(() => store.begin({ ...selection, intentId: 'nested' }), /MERGE_NESTED_TRANSACTION/);
  } finally {
    database.exec('ROLLBACK');
  }
  assert.deepEqual(reader.store.find(selection), [{ id: operationId, intentId: 'durable' }]);
  assert.equal(reader.store.receipt(step), undefined);
  assert.equal(reader.database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 0);

  const receipt = store.importLocal({ ...step, entries: [entry] }, admission);
  assert.equal(receipt.status, 'committed');
  assert.deepEqual(reader.store.receipt(step), receipt);
  assert.equal(reader.database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 1);
});

test('work admitted before a full hold cycle cannot write after release', async t => {
  const f = fixture(t);
  const { store, database } = f.open();
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'older-work' });
  const batch = { operationId, source, stepId: 'body', entries: [entry] };
  const unknown = { operationId, source, stepId: 'pending' };
  const admission = store.captureWriteAdmission();
  const resume = Promise.withResolvers<void>();
  const importWork = resume.promise.then(() => store.importLocal(batch, admission));
  const rememberWork = resume.promise.then(() => store.rememberUnknown(unknown, admission));
  const failures = Promise.all([
    assert.rejects(importWork, /MERGE_HOLD_CHANGED/),
    assert.rejects(rememberWork, /MERGE_HOLD_CHANGED/),
  ]);
  f.setHeld(true);
  assert.throws(() => store.captureWriteAdmission(), /PROFILE_HELD/);
  f.setHeld(false);
  resume.resolve();
  await failures;

  assert.equal(store.receipt(batch), undefined);
  assert.equal(store.receipt(unknown), undefined);
  assert.equal(database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 0);
  assert.equal(store.importLocal(batch, store.captureWriteAdmission()).status, 'committed');
});

for (const boundary of ['hold', 'holdGeneration', 'db'] as const) {
  test(`a changed ${boundary} before commit rolls back both the import and receipt`, t => {
    const f = fixture(t);
    const { store, database } = f.open();
    store.initialize();
    const operationId = store.begin({ ...selection, intentId: 'interrupted' });
    const step = { operationId, source, stepId: 'atomic' };
    const admission = store.captureWriteAdmission();
    let checks = 0;
    f.onWriteCheck(() => {
      if (++checks !== 2) return;
      const insert = database.prepare.bind(database);
      t.mock.method(database, 'prepare', (sql: string) => {
        const statement = insert(sql);
        if (!sql.startsWith('INSERT INTO merge_local_receipts')) return statement;
        const run = statement.run.bind(statement);
        t.mock.method(statement, 'run', (...args: unknown[]) => {
          const changed = run(...args);
          if (boundary === 'hold') f.setHeld(true);
          if (boundary === 'holdGeneration') f.changeHoldGeneration();
          if (boundary === 'db') f.replaceDb();
          return changed;
        });
        return statement;
      });
    });
    assert.throws(() => store.importLocal({ ...step, entries: [entry] }, admission), /MERGE_HOLD_CHANGED|MERGE_OWNER_CHANGED/);
    assert.equal(f.open(true).store.receipt(step), undefined);
    assert.equal(database.prepare('SELECT count(*) FROM merge_local_entries').pluck().get(), 0);
  });
}


test('a shared memory name stays attributed and a tombstone survives a source reinstall', t => {
  const { store, database } = fixture(t).open();
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'original-install' });
  const memory = { kind: 'memory', id: 'memory', name: 'facts.md', text: 'shared text' } as const;
  const importStep = (stepId: string, actor: typeof source, entries: Parameters<typeof store.importLocal>[0]['entries']) =>
    store.importLocal({ operationId, source: actor, stepId, entries }, store.captureWriteAdmission());
  assert.equal(importStep('first-memory', other, [memory]).status, 'committed');
  assert.deepEqual(importStep('same-memory', source, [memory]),
    { status: 'committed', memories: 0, attachments: 0, messages: 0, renamed: [] });
  assert.throws(() => importStep('changed-alias', source, [{ ...memory, text: 'different text' }]), /MERGE_ENTRY_CONFLICT/);
  assert.equal(importStep('visible', source, [entry]).status, 'committed');
  assert.equal(importStep('hide', source, [{ ...entry, removed: true }]).status, 'committed');

  const reinstalled = { ...source, installationId: 'new-installation' };
  const repeat = store.begin({ keep, sources: [reinstalled], intentId: 'new-install' });
  assert.deepEqual(store.importLocal({ operationId: repeat, source: reinstalled, stepId: 'repeat', entries: [entry] }, store.captureWriteAdmission()),
    { status: 'committed', memories: 0, attachments: 0, messages: 0, renamed: [] });
  assert.deepEqual(database.prepare("SELECT removed FROM merge_local_entries WHERE kind = 'message'").all(), [{ removed: 1 }]);
});

async function listen(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let drained: Promise<void> | undefined;
  const drain = () => drained ??= new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  t.after(drain);
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, drain };
}

test('losing the first loopback response and reopening during hold finds all recorded steps by operation', { timeout: 8000 }, async t => {
  const f = fixture(t);
  const { store, database } = f.open();
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'loopback-intent' });
  const otherOperation = store.begin({ ...selection, intentId: 'separate-intent' });
  assert.equal(store.readOperation('absent'), undefined);
  assert.deepEqual(store.readOperation(operationId), {
    id: operationId, intentId: 'loopback-intent', steps: [],
    stats: { memories: 0, attachments: 0, messages: 0, renamed: [] }, pending: [],
  });
  store.rememberUnknown({ operationId: otherOperation, source, stepId: 'unrelated' }, store.captureWriteAdmission());
  const committed = Promise.withResolvers<void>();
  const drop = Promise.withResolvers<void>();
  t.after(() => drop.resolve());
  const calls: string[] = [];
  let reopened: ReturnType<typeof f.open> | undefined;
  const server = await listen(t, (request, response) => {
    calls.push(request.method + ' ' + request.url);
    if (request.method === 'POST' && request.url === '/import') {
      try {
        store.importLocal({ operationId, source, stepId: 'original-step', entries: [entry] }, store.captureWriteAdmission());
        store.rememberUnknown({ operationId, source: other, stepId: 'unobserved-step' }, store.captureWriteAdmission());
        committed.resolve();
      } catch (error) {
        committed.reject(error);
      }
      void drop.promise.then(() => response.destroy());
    } else if (request.method === 'GET' && request.url === '/operations') {
      response.end(JSON.stringify(reopened?.store.find(selection)));
    } else if (request.method === 'GET' && request.url?.startsWith('/operations/')) {
      const recovered = reopened?.store.readOperation(request.url.slice('/operations/'.length));
      if (recovered) response.end(JSON.stringify(recovered));
      else response.writeHead(404).end();
    } else {
      response.writeHead(405).end();
    }
  });
  const lost = assert.rejects(fetch(server.url + '/import', { method: 'POST' }));
  try {
    await committed.promise;
    database.close();
    f.setHeld(true);
    reopened = f.open(true);
    const before = f.bytes();
    drop.resolve();
    await lost;
    const found = (await (await fetch(server.url + '/operations')).json() as Array<{ id: string; intentId: string }>)
      .find(row => row.intentId === 'loopback-intent');
    assert.deepEqual(found, { id: operationId, intentId: 'loopback-intent' });
    assert.ok(found);
    const recovered = await fetch(server.url + '/operations/' + found.id);
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), {
      ...found,
      steps: [
        { source: other, stepId: 'unobserved-step', receipt: { status: 'RESULT_UNKNOWN' } },
        { source, stepId: 'original-step', receipt: { status: 'committed', memories: 0, attachments: 0, messages: 1, renamed: [] } },
      ],
      stats: { memories: 0, attachments: 0, messages: 1, renamed: [] },
      pending: [{ source: other, stepId: 'unobserved-step' }],
    });
    assert.deepEqual(f.bytes(), before);
    f.setOwner('owner-b');
    assert.throws(() => f.open(true).store.readOperation(found.id), /MERGE_OWNER_CHANGED/);
  } finally {
    drop.resolve();
    await server.drain();
    await f.drain();
  }
  assert.deepEqual(calls, ['POST /import', 'GET /operations', 'GET /operations/' + operationId]);
  assert.equal(fs.existsSync(f.dir), false);
});

test('parent profile data cold reads before and after an isolated partial import', async t => {
  const f = fixture(t);
  const profile = path.join(f.dir, 'parent-profile');
  await fs.promises.mkdir(profile);
  const statePath = path.join(profile, 'companion-state.json');
  const layout = hostRuntimeLayout();
  const openParent = () => openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const memoryAt = (id: string) => new MemoryStorage(path.join(profile, 'memory', id), DEFAULT_MEMORY_CONFIG);
  const mediaAt = () => createBlobStore({ getUserDataDir: () => profile });
  const writer = await openParent();
  const ids = [[keep.actorId, keep.sessionId, 'room-keep'], [source.actorId, 'source-session', 'room-source']] as const;
  const states = createCompanionCloudState({ filePath: statePath });
  const bytes = Buffer.from('synthetic parent image bytes');
  let url: string;
  try {
    ({ url } = await mediaAt().writeBlob({ buffer: bytes, mimeType: 'image/png' }));
    const client = createDbClientForHandle({ db: writer.db, drizzle: writer.drizzle });
    for (const [id, sessionId, room] of ids) {
      const status = id === keep.actorId ? 'active' : 'archived';
      writer.drizzle.insert(sessions).values({ id: sessionId, status, createdAt: 1, updatedAt: 1 }).run();
      writer.drizzle.insert(botProfiles).values({
        id, canonicalSessionId: sessionId, displayName: 'Cindy', status, createdAt: 1, updatedAt: 1,
      }).run();
      states.update(id, id, row => {
        row.roomId = room;
        row.mirror = { sessionId, id: 'mirror-' + id, createdAt: 42 };
      });
      const memory = memoryAt(id);
      await memory.init(profile);
      await memory.write({ type: 'user', name: 'fact', title: 'Fact', description: 'Fixture', body: 'memory ' + id });
    }
    for (const id of ['first', 'second']) {
      await client.tx('message.insert', {
        id, clientId: id, sessionId: keep.sessionId, role: 'user', createdAt: 42,
        content: JSON.stringify({ text: id, ...(id === 'first' && { attachment: url }) }),
        toolUseId: null, agentKind: null, agentMeta: null, guarded: false,
      });
    }
  } finally {
    writer.db.close();
  }
  async function coldRead() {
    const reader = await openParent();
    try {
      const state = createCompanionCloudState({ filePath: statePath, repairOnRead: false });
      return {
        profile: reader.drizzle.select({
          id: botProfiles.id, name: botProfiles.displayName, session: botProfiles.canonicalSessionId, status: botProfiles.status,
        }).from(botProfiles).orderBy(botProfiles.id).all(),
        tasks: reader.drizzle.select({ id: sessions.id, status: sessions.status }).from(sessions).orderBy(sessions.id).all(),
        state: ids.map(([id]) => state.bot(id)),
        memories: await Promise.all(ids.map(async ([id]) => (await memoryAt(id).read('user_fact.md')).body.trim())),
        messages: reader.drizzle.select({
          id: messages.id, content: messages.content, at: messages.createdAt, session: messages.sessionId,
        }).from(messages).orderBy(messages.id).all().map(row => ({ ...row, content: JSON.parse(row.content) })),
        attachment: (await mediaAt().readFile(url)).buffer,
      };
    } finally {
      reader.db.close();
    }
  }
  const originalState = fs.readFileSync(statePath);
  const expected = await coldRead();
  assert.deepEqual(expected.profile, [
    { id: 'keep', name: 'Cindy', session: keep.sessionId, status: 'active' },
    { id: 'source', name: 'Cindy', session: 'source-session', status: 'archived' },
  ]);
  assert.deepEqual(expected.tasks, [{ id: keep.sessionId, status: 'active' }, { id: 'source-session', status: 'archived' }]);
  assert.deepEqual(expected.state.map(row => [row?.actorId, row?.roomId, row?.mirror?.sessionId]), ids.map(([id, session, room]) => [id, room, session]));
  assert.deepEqual(expected.memories, ['memory keep', 'memory source']);
  assert.deepEqual(expected.messages, [
    { id: 'first', at: 42, session: keep.sessionId, content: { text: 'first', attachment: url } },
    { id: 'second', at: 42, session: keep.sessionId, content: { text: 'second' } },
  ]);
  assert.deepEqual(expected.attachment, bytes);

  assert.deepEqual(await coldRead(), expected);
  assert.throws(() => f.open(true), { code: 'SQLITE_CANTOPEN' });
  assert.equal(fs.existsSync(f.file), false);
  const { store } = f.open();
  assert.throws(() => store.find(selection), /INVALID_MERGE_DATABASE/);
  store.initialize();
  const operationId = store.begin({ ...selection, intentId: 'isolated' });
  store.importLocal({ operationId, source, stepId: 'partial', entries: [entry] }, store.captureWriteAdmission());
  assert.deepEqual(await coldRead(), expected);
  assert.deepEqual(fs.readFileSync(statePath), originalState);
  await f.drain();
  assert.equal(fs.existsSync(f.dir), false);
});

test('the Host launch surfaces offer no merge contract and refuse merge on the peer control handler', async t => {
  const calls: Array<[string | undefined, string | undefined]> = [];
  const upstream = await listen(t, (request, response) => {
    calls.push([request.method, request.url]);
    response.writeHead(500).end();
  });
  assert.equal(findHostIpcEntry('maker:companion-cloud:merge-cindy'), undefined);
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  registerCompanionCloudControl({ handle: (channel, handler) => { handlers.set(channel, handler); } }, {
    caps: () => ({ companionCloud: 1, companionCloudReceive: 1 }),
    mergeSupported: false,
    control: () => ({
      transferTargets: async () => [],
      transfer: async () => ({ ok: false, code: 'NOT_ENABLED' }),
      flushHere: async () => ({ ok: false, code: 'NOT_ENABLED' }),
      async mergeCindyHere() {
        await fetch(upstream.url + '/actors/source', { method: 'PATCH' });
        return { ok: false, code: 'FAILED' };
      },
    }),
  });
  assert.equal('companionCloudMerge' in (handlers.get(COMPANION_CLOUD_CAPS_CHANNEL)!(undefined) as object), false);
  assert.deepEqual(await handlers.get(COMPANION_CLOUD_MERGE_CHANNEL)!(undefined, keep.actorId, [source.actorId]),
    { ok: false, code: 'HOME_OUTDATED' });
  await upstream.drain();
  assert.deepEqual(calls, []);
});
