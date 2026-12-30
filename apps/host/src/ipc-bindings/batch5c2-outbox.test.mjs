import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, afterEach } from 'node:test';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createBotGroupOutboxStorage } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { makerBotGroupOutboxIpcBindings } from './maker-bot-group-outbox.ts';
import { createHostServer } from '../server.mjs';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';

const entries = HOST_IPC_FAMILIES['maker-bot-group-outbox'];
const owner = { dataOwnerId: 'owner-a', generation: 1 };
const roots = new Set();
const servers = new Set();
const row = (clientId, groupId = 'room') => ({ input: { groupId, clientId, text: clientId, mentions: { all: false, botIds: [] } }, createdAt: 1,
  draft: clientId, signature: clientId, attachmentScope: groupId, after: 0, tracked: [], attachments: [], files: [], status: 'sending' });
const sender = { isDestroyed: () => false, on() {}, removeListener() {} };

async function fixture({ legacyPolicy = 'preserve' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-5c2-outbox-')); roots.add(root);
  let current = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }; let held = false; let sends = 0; let throwNext = false; let nextResult;
  let blockSend = false; let sendStartedResolve; let sendReleaseResolve;
  const sendStarted = new Promise(resolve => { sendStartedResolve = resolve; });
  const sendRelease = new Promise(resolve => { sendReleaseResolve = resolve; });
  const events = [];
  const storage = createBotGroupOutboxStorage({
    currentOwner: () => ({ dataOwnerId: current.dataOwnerId, generation: current.ownerGeneration }),
    boundaryPending: () => held, legacyPolicy, ownerRoot: () => root,
    retain: async (_entry, check) => { events.push('retain:start'); check(); events.push('retain:done'); return async () => { events.push('retain:rollback'); }; },
    release: async (groupId, clientId) => {
      const file = path.join(root, `${createHash('sha256').update(JSON.stringify([groupId, clientId])).digest('hex')}.json`);
      events.push(`release:${(await fs.access(file).then(() => true, () => false)) ? 'present' : 'missing'}`);
    },
  });
  const route = createHostIpcRoute({
    instanceId: 'host-5c2', entries,
    readOwnerStamp: () => current, isOwnerBoundaryPending: () => false,
    assertWritable: () => { if (held) { const error = new Error('[PRECONDITION_FAILED] profile held'); error.code = 'PRECONDITION_FAILED'; throw error; } },
    bindings: makerBotGroupOutboxIpcBindings({ botGroupOutbox: {
      access: input => storage.access(input),
      command: input => storage.command(sender, input),
      send: async (input, execution) => {
        if (execution === undefined) { const error = new Error('[PRECONDITION_FAILED] Explicit outbox execution is required'); error.code = 'PRECONDITION_FAILED'; throw error; }
        return storage.send(sender, input, execution, async () => {
          sends++; if (blockSend) { sendStartedResolve(); await sendRelease; }
          if (throwNext) { throwNext = false; throw new Error('connection reset'); }
          if (nextResult) { const result = nextResult; nextResult = undefined; return result; }
          return { ok: true, messageId: 'receipt-1' };
        });
      },
    } }),
  });
  const server = createHostServer({
    token: 'test', instanceId: 'host-5c2', ipcRoute: route,
    getAuthState: () => ({ dataOwnerId: current.dataOwnerId, ownerGeneration: current.ownerGeneration, canEnterApp: true }),
    probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    serverLog: { info() {}, debug() {}, warn() {}, error() {} },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.add(server);
  const address = server.address();
  const proxy = createHostIpcProxy({ baseUrl: `http://127.0.0.1:${address.port}`, token: 'test', instanceId: 'host-5c2',
    readOwner: () => ({ dataOwnerId: current.dataOwnerId, ownerGeneration: current.ownerGeneration, canEnterApp: true }), applyAuthState: () => {} });
  const fingerprint = async () => {
    const names = await fs.readdir(root, { recursive: true }).catch(error => error?.code === 'ENOENT' ? [] : Promise.reject(error));
    const facts = [];
    for (const name of names.sort()) {
      const full = path.join(root, name); const stat = await fs.stat(full);
      facts.push(stat.isFile() ? [name, await fs.readFile(full, 'utf8')] : [name]);
    }
    return JSON.stringify(facts);
  };
  return {
    root, storage, proxy, owner: () => ({ dataOwnerId: current.dataOwnerId, generation: current.ownerGeneration }),
    setOwner: value => { current = { dataOwnerId: value.dataOwnerId, ownerGeneration: value.generation }; },
    setHeld: value => { held = value; }, sends: () => sends, setThrowNext: () => { throwNext = true; }, setResult: value => { nextResult = value; }, entries, events, fingerprint,
    blockSend: () => { blockSend = true; }, waitSendStarted: () => sendStarted, releaseSend: () => sendReleaseResolve(),
  };
}

for (const cleanup of [async () => { for (const server of servers) await new Promise(resolve => server.close(resolve)); servers.clear(); for (const root of roots) await fs.rm(root, { recursive: true, force: true }); roots.clear(); }]) afterEach(cleanup);
const commandEntry = () => entries.find(entry => entry.channel === 'maker:bot-group:outbox-command');
const accessEntry = () => entries.find(entry => entry.channel === 'maker:bot-group:outbox');
const sendEntry = () => entries.find(entry => entry.channel === 'maker:bot-group:send');
const cmd = (action, extra = {}) => ({ owner, action, ...extra });

test('claim and send over real loopback uses one execution and one operation', async () => {
  const h = await fixture(); const input = row('one');
  const enqueued = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'one-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'one', entryRevision: enqueued.entry.entryRevision })])).execution;
  await h.proxy.invoke(sendEntry(), [input.input, execution]);
  await assert.rejects(h.proxy.invoke(sendEntry(), [input.input, execution]), /OUTBOX_BUSY|OUTBOX_STALE_EXECUTION/);
  assert.equal(h.sends(), 1);
});

test('a plugin card uses the same single-use outbox execution on the v2 channel', async () => {
  const h = await fixture(); const input = row('card');
  input.input.text = '';
  input.input.pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
    data: { pluginId: 'c' + '1'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' };
  const enqueued = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'card-op' })]);
  const { execution } = await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'card', entryRevision: enqueued.entry.entryRevision })]);
  const channel = entries.find(entry => entry.channel === 'maker:bot-group:send:v2');
  await h.proxy.invoke(channel, [input.input, execution]);
  await assert.rejects(h.proxy.invoke(channel, [input.input, execution]), /OUTBOX_BUSY|OUTBOX_STALE_EXECUTION/);
  assert.equal(h.sends(), 1);
});

test('a tampered execution token cannot send a claimed row', async () => {
  const h = await fixture(); const input = row('tampered');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'tampered-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'tampered', entryRevision: accepted.entry.entryRevision })])).execution;
  await assert.rejects(h.proxy.invoke(sendEntry(), [input.input, { ...execution, claimToken: 'wrong-token' }]), /OUTBOX_STALE_EXECUTION/);
  assert.equal(h.sends(), 0);
});

test('unknown response settles without allocating a second send', async () => {
  const h = await fixture(); const input = row('unknown');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'unknown-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'unknown', entryRevision: accepted.entry.entryRevision })])).execution;
  h.setThrowNext();
  const failed = await h.proxy.invoke(sendEntry(), [input.input, execution]);
  assert.equal(failed.ok, false); assert.equal(h.sends(), 1);
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]);
  assert.equal(snapshot.entries[0].status, 'failed');
});

test('retryable send failure keeps its retry deadline and error projection', async () => {
  const h = await fixture(); const input = row('retryable');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'retryable-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'retryable', entryRevision: accepted.entry.entryRevision })])).execution;
  h.setResult({ ok: false, errorCode: 'TEMPORARY_FAILURE', message: 'retry', retryAt: 12345 });
  const failed = await h.proxy.invoke(sendEntry(), [input.input, execution]);
  assert.equal(failed.ok, false);
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]);
  assert.equal(snapshot.entries[0].status, 'sending'); assert.equal(snapshot.entries[0].retryAt, 12345);
});

test('final retryable send failure keeps its error projection', async () => {
  const h = await fixture(); const input = row('error-key');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'error-key-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'error-key', entryRevision: accepted.entry.entryRevision })])).execution;
  h.setResult({ ok: false, errorCode: 'TEMPORARY_FAILURE', message: 'retry' });
  const failed = await h.proxy.invoke(sendEntry(), [input.input, execution]);
  assert.equal(failed.ok, false);
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]);
  assert.equal(snapshot.entries[0].status, 'failed'); assert.equal(snapshot.entries[0].retryable, true);
  assert.equal(typeof snapshot.entries[0].errorKey, 'string');
});

test('legacy parent rows are read without writes or automatic claim', async () => {
  const h = await fixture(); const input = row('legacy');
  await fs.mkdir(h.root, { recursive: true });
  const file = path.join(h.root, `${createHash('sha256').update(JSON.stringify(['room', 'legacy'])).digest('hex')}.json`);
  await fs.writeFile(file, JSON.stringify(input)); const before = await fs.readFile(file, 'utf8');
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]);
  assert.equal(snapshot.legacyNeedsExplicitSubmit, true); await assert.rejects(h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'legacy' })]), /OUTBOX_LEGACY_EXPLICIT_SUBMIT/);
  assert.equal(await fs.readFile(file, 'utf8'), before); assert.equal(h.sends(), 0);
});

test('legacy read channel sees the same Host profile bytes without a second store', async () => {
  const h = await fixture(); const input = row('legacy-read');
  await fs.mkdir(h.root, { recursive: true });
  const file = path.join(h.root, `${createHash('sha256').update(JSON.stringify(['room', 'legacy-read'])).digest('hex')}.json`);
  await fs.writeFile(file, JSON.stringify(input)); const before = await fs.readFile(file, 'utf8');
  const rows = await h.proxy.invoke(accessEntry(), [{ action: 'list', owner }]);
  assert.deepEqual(rows.map(value => value.input.clientId), ['legacy-read']);
  assert.equal(await fs.readFile(file, 'utf8'), before);
});

test('send without execution is typed refusal and does not write', async () => {
  const h = await fixture(); const input = row('no-execution');
  await assert.rejects(h.proxy.invoke(sendEntry(), [input.input]), /Explicit outbox execution is required/); assert.equal(h.sends(), 0);
});

test('hold rejects writes before storage and preserves bytes', async () => {
  const h = await fixture(); const input = row('hold'); h.setHeld(true);
  await assert.rejects(h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'hold-op' })]), /profile held/);
  assert.equal(h.sends(), 0);
});

test('owner switch returns owner scope changed without sending old owner data', async () => {
  const h = await fixture(); const input = row('switch'); const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'switch-op' })]);
  h.setOwner({ dataOwnerId: 'owner-b', generation: 2 });
  await assert.rejects(h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'switch', entryRevision: accepted.entry.entryRevision })]), /OWNER_CHANGED/); assert.equal(h.sends(), 0);
});

test('same sender serializes two enqueue operations without duplicate rows', async () => {
  const h = await fixture(); const a = row('serial-a'); const b = row('serial-b');
  await Promise.all([h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: a, enqueueOperationId: 'serial-a' })]), h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: b, enqueueOperationId: 'serial-b' })])]);
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]); assert.deepEqual(snapshot.entries.map(entry => entry.input.clientId).sort(), ['serial-a', 'serial-b']);
});

test('hold fences prepared, fail and send writes before storage', async () => {
  const h = await fixture(); const input = row('hold-all');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'hold-all-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'hold-all', entryRevision: accepted.entry.entryRevision })])).execution;
  const before = await h.fingerprint(); h.setHeld(true);
  await assert.rejects(h.proxy.invoke(commandEntry(), [cmd('prepared', { execution, prepared: [], attachments: [] })]), /profile held/);
  await assert.rejects(h.proxy.invoke(commandEntry(), [cmd('fail', { execution, errorKey: 'x', retryable: true })]), /profile held/);
  await assert.rejects(h.proxy.invoke(sendEntry(), [input.input, execution]), /profile held/);
  assert.equal(await h.fingerprint(), before); assert.equal(h.sends(), 0);
});

test('a hold during an in-flight send leaves settlement unwritten', async () => {
  const h = await fixture(); const input = row('hold-flight');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'hold-flight-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'hold-flight', entryRevision: accepted.entry.entryRevision })])).execution;
  h.blockSend(); const pending = h.proxy.invoke(sendEntry(), [input.input, execution]); await h.waitSendStarted();
  const before = await h.fingerprint(); h.setHeld(true); h.releaseSend(); await pending;
  assert.equal(await h.fingerprint(), before); assert.equal(h.sends(), 1);
});

test('an owner switch during an in-flight send returns 409 and leaves the old owner untouched', async () => {
  const h = await fixture(); const input = row('switch-flight');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'switch-flight-op' })]);
  const execution = (await h.proxy.invoke(commandEntry(), [cmd('claim', { groupId: 'room', clientId: 'switch-flight', entryRevision: accepted.entry.entryRevision })])).execution;
  h.blockSend(); const pending = h.proxy.invoke(sendEntry(), [input.input, execution]); await h.waitSendStarted();
  const before = await h.fingerprint(); h.setOwner({ dataOwnerId: 'owner-b', generation: 2 }); h.releaseSend();
  await assert.rejects(pending, /OWNER_CHANGED/); assert.equal(await h.fingerprint(), before);
});

test('media retention precedes enqueue, and tombstone precedes release', async () => {
  const h = await fixture(); const input = row('media');
  input.files = [{ id: 'f', url: 'cindy-media://blob', name: 'blob.png' }];
  await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'media-op' })]);
  assert.deepEqual(h.events.slice(0, 2), ['retain:start', 'retain:done']);
  const snapshot = await h.proxy.invoke(commandEntry(), [cmd('snapshot')]);
  const entry = snapshot.entries[0];
  await h.proxy.invoke(commandEntry(), [cmd('remove', { groupId: 'room', clientId: 'media', entryRevision: entry.entryRevision })]);
  assert.equal(h.events.includes('release:present'), true);
  assert.deepEqual((await h.proxy.invoke(commandEntry(), [cmd('snapshot')])).entries, []);
});

test('sequential Desktop-to-Host handoff reuses the operation receipt and sends once', async () => {
  const h = await fixture(); const input = row('handoff');
  const accepted = await h.proxy.invoke(commandEntry(), [cmd('enqueue', { entry: input, enqueueOperationId: 'handoff-op' })]);
  let current = owner; let sends = 0;
  const next = createBotGroupOutboxStorage({ currentOwner: () => current, boundaryPending: () => false, ownerRoot: () => h.root,
    retain: async (_entry, check) => { check(); return async () => {}; }, release: async () => {} });
  const snapshot = await next.command(sender, cmd('snapshot'));
  assert.equal(snapshot.entries[0].input.clientId, 'handoff');
  const replay = await next.command(sender, cmd('enqueue', { entry: input, enqueueOperationId: 'handoff-op' }));
  assert.equal(replay.accepted, true);
  const execution = (await next.command(sender, cmd('claim', { groupId: 'room', clientId: 'handoff', entryRevision: accepted.entry.entryRevision }))).execution;
  await next.send(sender, input.input, execution, async () => { sends++; return { ok: true, messageId: 'handoff-receipt' }; });
  assert.equal(sends, 1); current = owner;
});
