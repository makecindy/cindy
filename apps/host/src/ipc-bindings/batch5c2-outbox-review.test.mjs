/**
 * Review regressions for the group outbox. Tier: in-process integration, with
 * real loopback HTTP, the Host family/runtime, Desktop document admission, and
 * an isolated profile/SQLite ledger. A fake delivery port records sends.
 * Failure inputs: one parent-adopted or revisionless row, one failed/paused
 * ledger read, or one vanished document with an outstanding execution.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createBotGroupOutboxStorage } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.ts';
import { mediaBlobs, mediaRefs } from '../../../desktop/src/main/localDb/schema.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostBotGroupOutboxRuntime } from './maker-bot-group-outbox-runtime.ts';
import { makerBotGroupOutboxIpcBindings } from './maker-bot-group-outbox.ts';

const owner = { dataOwnerId: 'outbox-review', generation: 1 };
const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
const accessChannel = 'maker:bot-group:outbox';
const commandChannel = 'maker:bot-group:outbox-command';
const sendChannel = 'maker:bot-group:send';
const entries = HOST_IPC_ENTRIES.filter(({ channel }) => [accessChannel, commandChannel, sendChannel].includes(channel));
const row = clientId => ({
  input: { groupId: 'room', clientId, text: clientId, mentions: { all: false, botIds: [] } },
  createdAt: 1, draft: clientId, signature: clientId, attachmentScope: 'room', after: 0,
  tracked: [], attachments: [], files: [], status: 'sending',
});
const identity = entry => ({ groupId: entry.input.groupId, clientId: entry.input.clientId, entryRevision: entry.entryRevision });
const enqueue = (client, entry) => client.command('enqueue', { entry, enqueueOperationId: `enqueue-${entry.input.clientId}` });
const fileFor = (root, entry) => path.join(root, `${createHash('sha256')
  .update(JSON.stringify([entry.input.groupId, entry.input.clientId])).digest('hex')}.json`);
const media = character => {
  const hash = character.repeat(64);
  return { id: character, name: `${character}.png`, url: `fixture://${hash}`, hash };
};

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outbox-review-'));
  const sqlite = new Database(':memory:');
  for (const table of [mediaBlobs, mediaRefs]) {
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  const db = drizzle(sqlite);
  let beforeRefRead;
  let onRefDelete;
  const ledger = Object.assign(Object.create(db), {
    delete: table => ({
      where: predicate => ({ run() {
        const result = db.delete(table).where(predicate).run();
        if (table === mediaRefs) onRefDelete?.();
        return result;
      } }),
    }),
    select: (...args) => ({
      from: table => ({
        where: predicate => ({
          limit: count => ({
            all: async () => {
              await beforeRefRead?.();
              return db.select(...args).from(table).where(predicate).limit(count).all();
            },
          }),
        }),
      }),
    }),
  });
  let held = false;
  let holdGeneration = 0;
  let time = 0;
  const assertWritable = () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Fixture profile is held'); };
  const sends = [];
  let deliveryGate;
  let onPublication;
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => root };
  const makeRuntime = () => createHostBotGroupOutboxRuntime({
    ...ports, assertWritable, holdGeneration: () => holdGeneration, isProfileHeld: () => held, now: () => time,
    db: () => ({ drizzle: ledger }),
    parseBlobUrl: url => ({ hash: new URL(url).hostname, ext: 'png' }),
    groupEntry: () => ({
      readOutboxReceipt() {},
      async sendOutboxMessage(input) {
        sends.push(input);
        await deliveryGate?.();
        return { ok: true, messageId: `receipt-${input.clientId}` };
      },
    }),
    publish: () => onPublication?.(),
  });
  let runtime = makeRuntime();
  const bindings = Object.fromEntries(entries.map(({ channel }) => [channel, (args, ctx) =>
    makerBotGroupOutboxIpcBindings(runtime)[channel](args, ctx)]));
  const route = createHostIpcRoute({ instanceId: 'outbox-review', entries, bindings, assertWritable, readOwnerStamp: () => stamp });
  const auth = () => ({ ...stamp, canEnterApp: true });
  const server = createHostServer({
    token: 'test', instanceId: 'outbox-review', ipcRoute: route, getAuthState: auth,
    probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    serverLog: { info() {}, debug() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    runtime.dispose();
    sqlite.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'test', instanceId: 'outbox-review',
    readOwner: auth, applyAuthState() {},
  });
  let release;
  const handlers = new Map();
  registerHostIpcProxies({
    entries, admit: { 'trusted-app-renderer': () => {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: channel => handlers.delete(channel) },
    proxy: {
      ...proxy,
      invoke: (entry, args, document) => {
        const pending = proxy.invoke(entry, args, document);
        if (entry.channel === commandChannel && args[0]?.action === 'release') release = pending;
        return pending;
      },
    },
  });
  const document = () => {
    const sender = new EventEmitter();
    const invoke = (channel, ...args) => handlers.get(channel)({ sender }, ...args);
    return {
      access: (action, args) => invoke(accessChannel, { action, owner, ...args }),
      command: (action, args) => invoke(commandChannel, { action, owner, ...args }),
      send: (input, execution) => invoke(sendChannel, input, execution),
      crash: async () => { sender.emit('render-process-gone'); await release; },
    };
  };
  return {
    root, document, sends, db, sqlite,
    refHashes: async () => (await db.select({ hash: mediaRefs.hash }).from(mediaRefs).orderBy(mediaRefs.hash).all()).map(ref => ref.hash),
    setRefRead: callback => { beforeRefRead = callback; },
    onRefDelete: callback => { onRefDelete = callback; },
    setHold: value => { if (value && !held) holdGeneration++; held = value; },
    advanceClock: ms => { time += ms; },
    pauseDelivery: callback => { deliveryGate = callback; },
    onPublication: callback => { onPublication = callback; },
    restart: () => { runtime.dispose(); runtime = makeRuntime(); },
    embedded: () => createBotGroupOutboxStorage({
      ...ports, legacyPolicy: 'adopt', retain: async () => async () => {}, release: async () => {},
    }),
  };
}

test('profile release reloads Desktop deletions and edits and revokes the old execution', async t => {
  const h = await fixture(t);
  const client = h.document();
  const { entry: deleted } = await enqueue(client, row('deleted-during-hold'));
  const { entry: edited } = await enqueue(client, row('edited-during-hold'));
  const { execution } = await client.command('claim', identity(deleted));
  h.setHold(true);
  const { instanceId, revision } = await client.command('snapshot');

  const embedded = h.embedded();
  const desktop = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  await embedded.command(desktop, { owner, action: 'remove', ...identity(deleted) });
  const change = await embedded.command(desktop, { owner, action: 'edit', ...identity(edited), operationId: 'desktop-edit' });

  h.setHold(false);
  const refreshed = await client.command('snapshot', { known: { instanceId, revision } });
  assert.ok(refreshed.revision > revision);
  assert.deepEqual(refreshed.entries, [change.entry]);
  assert.deepEqual(refreshed.removed, [{ groupId: deleted.input.groupId, clientId: deleted.input.clientId }]);
  await assert.rejects(client.send(deleted.input, execution), /OUTBOX_STALE_EXECUTION/);
  await assert.rejects(fs.access(fileFor(h.root, deleted)), { code: 'ENOENT' });
  assert.deepEqual(h.sends, []);
});

test('profile release cleans a committed deletion only if its disk marker still exists', async t => {
  for (const useReplacement of [false, true]) await t.test(useReplacement ? 'Desktop replaced the row' : 'deletion still committed', async t => {
    const h = await fixture(t);
    const client = h.document();
    const attachment = media('a');
    await h.db.insert(mediaBlobs).values({ hash: attachment.hash, isCache: true }).run();
    const { entry } = await enqueue(client, { ...row('delete-with-media'), files: [attachment] });
    const file = fileFor(h.root, entry);
    h.onPublication(() => {
      h.onPublication(undefined);
      h.setHold(true);
    });
    await assert.rejects(client.command('remove', identity(entry)), /PRECONDITION_FAILED/);
    assert.equal(await fs.readFile(file, 'utf8'), 'null');
    assert.deepEqual((await client.command('snapshot')).entries, []);
    assert.deepEqual(await h.refHashes(), [attachment.hash]);

    if (useReplacement) {
      const replacement = { ...row(entry.input.clientId), status: 'failed', draft: 'Desktop replacement', files: [attachment] };
      await h.embedded().access({ owner, action: 'put', entry: replacement });
    }
    h.setHold(false);
    await enqueue(client, row('later-write'));
    if (useReplacement) {
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).draft, 'Desktop replacement');
      assert.deepEqual(await h.refHashes(), [attachment.hash]);
    } else {
      await assert.rejects(fs.access(file), { code: 'ENOENT' });
      assert.deepEqual(await h.refHashes(), []);
    }
    assert.deepEqual(h.sends, []);
  });
});

test('Host completes media and file deletion before profile hold can interleave', async t => {
  const h = await fixture(t);
  const client = h.document();
  const attachment = media('a');
  await h.db.insert(mediaBlobs).values({ hash: attachment.hash, isCache: true }).run();
  const { entry } = await enqueue(client, { ...row('hold-at-ref-delete'), files: [attachment] });
  const file = fileFor(h.root, entry);
  const atHold = Promise.withResolvers();
  h.onRefDelete(() => queueMicrotask(() => {
    h.setHold(true);
    atHold.resolve(existsSync(file));
  }));

  await client.command('remove', identity(entry));
  assert.equal(await atHold.promise, false);
  assert.deepEqual(await h.refHashes(), []);
  assert.deepEqual((await client.command('snapshot')).entries, []);
  assert.deepEqual(h.sends, []);
});

test('Host refuses a claim for a row auto-adopted by embedded Desktop', async t => {
  const h = await fixture(t);
  const old = row('adopted');
  const embedded = h.embedded();
  await embedded.access({ action: 'put', entry: old, owner });
  const { entries: [adopted] } = await embedded.command(Object.assign(new EventEmitter(), { isDestroyed: () => false }), {
    action: 'snapshot', owner,
  });
  assert.equal(adopted.coordinated, true);
  assert.equal(adopted.enqueueOperationId, undefined);
  const file = fileFor(h.root, old);
  const before = await fs.readFile(file, 'utf8');
  const client = h.document();
  await client.command('snapshot');
  await assert.rejects(client.command('claim', identity(adopted)), /OUTBOX_LEGACY_EXPLICIT_SUBMIT/);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal(h.sends.length, 0);
});

test('failed explicit retry leaves the legacy row and its attachment refs after restart', async t => {
  const h = await fixture(t);
  const client = h.document();
  const original = media('a');
  const prepared = media('b');
  const old = { ...row('attachment-retry'), files: [original], prepared: [prepared], status: 'failed' };
  await client.access('put', { entry: old });
  const file = fileFor(h.root, old);
  const before = await fs.readFile(file, 'utf8');
  assert.deepEqual(await h.refHashes(), [original.hash, prepared.hash]);
  h.setRefRead(() => { throw new Error('fixture attachment reference read failed'); });
  await assert.rejects(enqueue(client, old), /OUTBOX_STORAGE_FAILED/);
  h.restart();
  const snapshot = await client.command('snapshot');
  assert.deepEqual(snapshot.entries.map(entry => entry.input.clientId), [old.input.clientId]);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.deepEqual(await h.refHashes(), [original.hash, prepared.hash]);
  assert.equal(h.sends.length, 0);

  h.setRefRead(undefined);
  const { entry } = await enqueue(client, old);
  assert.equal(entry.input.clientId, old.input.clientId);
  assert.deepEqual(await h.refHashes(), [original.hash]);
  const { execution } = await client.command('claim', identity(entry));
  await client.command('prepared', { execution, prepared: [original], attachments: [] });
  const input = { ...old.input, attachments: [{ id: original.id, name: original.name, originalName: original.name, url: original.url }] };
  assert.equal((await client.send(input, execution)).ok, true);
  assert.deepEqual(h.sends, [input]);
});

test('revisionless legacy failure stays editable and discardable while later sends advance', async t => {
  const h = await fixture(t);
  const client = h.document();
  const bad = { ...row('bad-head'), status: 'failed', retryable: false };
  await client.access('put', { entry: bad });
  h.restart();
  const { entries: [old] } = await client.command('snapshot');
  const { entry: next } = await enqueue(client, row('later'));
  const { execution } = await client.command('claim', identity(next));
  assert.equal((await client.send(next.input, execution)).ok, true);
  const { entry: held } = await client.command('edit', { ...identity(old), operationId: 'edit-legacy' });
  assert.equal(held.editHold.operationId, 'edit-legacy');
  const { entries: remaining } = await client.command('remove', identity(held));
  assert.deepEqual(remaining.map(entry => entry.input.clientId), [next.input.clientId]);
  await assert.rejects(fs.access(fileFor(h.root, bad)), { code: 'ENOENT' });
  assert.deepEqual(h.sends, [next.input]);
});

test('previously submitted failures require retry or discard and do not block a new message', async t => {
  const h = await fixture(t);
  const embedded = h.embedded();
  const writer = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const seed = async (id, retryable) => {
    const { entry } = await embedded.command(writer, {
      owner, action: 'enqueue', entry: row(id), enqueueOperationId: id,
    });
    const { execution } = await embedded.command(writer, { owner, action: 'claim', ...identity(entry) });
    await embedded.command(writer, { owner, action: 'fail', execution, retryable, errorKey: 'fixture' });
    return entry;
  };
  const permanent = await seed('permanent', false);
  const transient = await seed('transient', true);
  const client = h.document();
  await assert.rejects(client.command('claim', identity(transient)), /OUTBOX_NOT_CLAIMABLE/);
  const { entry: next } = await enqueue(client, row('next'));
  const { execution } = await client.command('claim', identity(next));
  assert.equal((await client.send(next.input, execution)).ok, true);
  await client.command('remove', identity(permanent));
  const { entry: retried } = await client.command('retry', identity(transient));
  const retry = await client.command('claim', identity(retried));
  assert.equal((await client.send(retried.input, retry.execution)).ok, true);
  assert.deepEqual(h.sends.map(input => input.clientId), ['next', 'transient']);
});

test('failed replacement pruning survives restart and waits for writable work', async t => {
  const h = await fixture(t);
  const client = h.document();
  const a = media('a'), b = media('b');
  const old = { ...row('ref-cleanup'), files: [a], prepared: [b], status: 'failed' };
  await client.access('put', { entry: old });
  h.sqlite.exec(`CREATE TRIGGER failprune BEFORE DELETE ON ${getTableName(mediaRefs)}
    BEGIN SELECT RAISE(ABORT, 'fixture delete refused'); END`);
  assert.equal((await enqueue(client, old)).accepted, true);
  h.sqlite.exec('DROP TRIGGER failprune');
  h.restart();
  h.setHold(true);
  await client.command('snapshot');
  await assert.rejects(enqueue(client, row('blocked')), /PRECONDITION_FAILED/);
  assert.deepEqual(await h.refHashes(), [a.hash, b.hash]);
  h.setHold(false);
  await enqueue(client, row('later-write'));
  assert.deepEqual(await h.refHashes(), [a.hash]);
  const current = (await client.command('snapshot')).entries.find(entry => entry.input.clientId === old.input.clientId);
  assert.equal(current.mediaCleanupPending, undefined);
});

test('renderer crash releases a completed claim and keeps an in-flight send single', async t => {
  const h = await fixture(t);
  const a = h.document();
  const b = h.document();
  const { entry } = await enqueue(a, row('released'));
  const old = await a.command('claim', identity(entry));
  await a.crash();
  const { execution } = await b.command('claim', identity(entry));
  await assert.rejects(b.send(entry.input, old.execution), /OUTBOX_STALE_EXECUTION/);
  await b.send(entry.input, execution);

  const { entry: sending } = await enqueue(b, row('in-flight'));
  const claim = await b.command('claim', identity(sending));
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const settled = Promise.withResolvers();
  h.pauseDelivery(() => { started.resolve(); return resume.promise; });
  const reply = assert.rejects(b.send(sending.input, claim.execution), /CONNECTION_CANCELLED/);
  const c = h.document();
  try {
    await started.promise;
    await b.crash();
    // Even a complete client disconnect and lease expiry cannot unlock the service call.
    h.advanceClock(61_000);
    await assert.rejects(c.command('claim', identity(sending)), /OUTBOX_NOT_CLAIMABLE/);
    h.onPublication(settled.resolve);
  } finally { resume.resolve(); }
  await reply;
  await settled.promise;
  const { entries: persisted } = await c.command('snapshot');
  assert.equal(persisted.find(item => item.input.clientId === sending.input.clientId).status, 'sent');
  assert.deepEqual(h.sends.map(input => input.clientId), ['released', 'in-flight']);
});

test('an expired document lease releases an unstarted execution without a close event', async t => {
  const h = await fixture(t);
  const a = h.document();
  const b = h.document();
  const { entry } = await enqueue(a, row('expired'));
  const old = await a.command('claim', identity(entry));
  h.advanceClock(30_000);
  await a.command('snapshot');
  h.advanceClock(31_000);
  await assert.rejects(b.command('claim', identity(entry)), /OUTBOX_ALREADY_CLAIMED/);
  h.advanceClock(30_000);
  const { execution } = await b.command('claim', identity(entry));
  await assert.rejects(a.send(entry.input, old.execution), /OUTBOX_STALE_EXECUTION/);
  await b.send(entry.input, execution);
  assert.deepEqual(h.sends, [entry.input]);
});

test('a complete same-owner hold cycle during a media read refuses the old enqueue', async t => {
  const h = await fixture(t);
  const client = h.document();
  const original = media('a');
  await h.db.insert(mediaBlobs).values({ hash: original.hash, isCache: true }).run();
  const pending = { ...row('held-enqueue'), files: [original] };
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.setRefRead(() => { started.resolve(); return resume.promise; });
  const refused = assert.rejects(enqueue(client, pending), /\[PRECONDITION_FAILED\].*OUTBOX_HOLD_CHANGED/);
  await started.promise;
  h.setHold(true);
  h.setHold(false);
  resume.resolve();
  await refused;
  assert.deepEqual((await client.command('snapshot')).entries, []);
  assert.deepEqual(await h.refHashes(), []);
  assert.deepEqual(await h.db.select({ isCache: mediaBlobs.isCache }).from(mediaBlobs), [{ isCache: true }]);
  assert.deepEqual(await fs.readdir(h.root), []);
  assert.equal(h.sends.length, 0);
});

test('hold admits snapshot and list reads without restoring backup files or admitting writes', async t => {
  const h = await fixture(t);
  const client = h.document();
  const old = row('backup');
  await client.access('put', { entry: old });
  const file = fileFor(h.root, old);
  const backup = `${file}.bak`;
  const before = await fs.readFile(file, 'utf8');
  await fs.rename(file, backup);
  h.restart();
  h.setHold(true);
  assert.equal((await client.command('snapshot')).entries[0].input.clientId, old.input.clientId);
  assert.equal((await client.access('list'))[0].input.clientId, old.input.clientId);
  await assert.rejects(client.access('put', { entry: row('other') }), /PRECONDITION_FAILED/);
  await assert.rejects(enqueue(client, row('other')), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(backup, 'utf8'), before);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  assert.equal(h.sends.length, 0);
});

test('Host enqueue advances queueOrdinal past adopted legacy rows so Embedded Desktop handoff stays unblocked', async t => {
  const h = await fixture(t);
  const embeddedBefore = h.embedded();
  const writer = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  await embeddedBefore.access({ action: 'put', entry: row('adopted-legacy'), owner });
  const { entries: [adopted] } = await embeddedBefore.command(writer, { action: 'snapshot', owner });
  assert.equal(adopted.queueOrdinal, 1);

  const client = h.document();
  const { entry: hostRow } = await enqueue(client, row('host-new'));
  assert.ok(hostRow.queueOrdinal > adopted.queueOrdinal,
    `expected Host queueOrdinal (${hostRow.queueOrdinal}) > legacy queueOrdinal (${adopted.queueOrdinal})`);

  const embeddedAfter = h.embedded();
  const afterSnapshot = await embeddedAfter.command(writer, { action: 'snapshot', owner });
  assert.deepEqual(afterSnapshot.entries.map(item => item.input.clientId), ['adopted-legacy', 'host-new']);
  const later = await embeddedAfter.command(writer, {
    action: 'enqueue', owner, entry: row('desktop-after'), enqueueOperationId: 'desktop-after-op',
  });
  assert.equal(later.accepted, true);
});
