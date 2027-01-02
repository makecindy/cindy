import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import {
  captureTrafficOpenSigningMessage,
  createHostIpcDocumentPolicy,
  HOST_WINDOW_KEY_HEADER,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { isMainShellWindowUrl } from '../../desktop/src/main/cindy-brain/scheduleSlot.ts';
import { startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { createHostIpcProxy, registerHostIpcProxies } from '../../desktop/src/main/host-ipc-proxy.ts';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../desktop/src/main/hostWindowRoleCore.ts';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS } from '../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { createEventHub } from './events.mjs';
import { createHostConfirmations } from './host-confirmations.ts';
import { createHostIpcRoute } from './ipc-route.mjs';
import { onHostMainWindowConnected } from './ipc/document-lifetime.ts';
import { createHostServer } from './server.mjs';

const owner = { dataOwnerId: 'original', ownerGeneration: 3 };
const channel = 'maker:apply-new-maker-worktree-branch-pref';
const entry = { channel, sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'],
  access: 'write', nativeOnly: true, documentScope: 'connection', params: [], result: { type: 'boolean' } };
const progress = (loaded, downloadId = 'common') => ({
  downloadId, progress: { wallpaperId: 'wall', kind: 'image', loaded, total: 10 },
});
function documentId() {
  const time = Date.now().toString(16).padStart(12, '0');
  return time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
}

async function fixture(t, { trusted = true, hook, bindWindowKey } = {}) {
  const token = randomUUID(), events = createEventHub();
  const warnings = [];
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let active = owner, offset = 0;
  const published = [], writes = [], peers = new Map();
  const confirmations = createHostConfirmations({
    current: () => active === owner,
    onRegistered(registration, endorsement) {
      published.push({ registration, endorsement });
      return hook?.(registration);
    },
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: () => active, now: () => Date.now() + offset,
    assertWritable() { assert.equal(active, owner); },
    bindings: { [channel](_, ctx) {
      const scope = confirmations.captureDocument(ctx, () => active, { assertCurrent: ctx.assertCallerAuthorized });
      scope.assertCurrent();
      writes.push(scope.registration);
      return true;
    } },
  });
  const server = createHostServer({ instanceId: 'host', token, ipcRoute, events, readSessionOwnerStamp: () => active,
    nativeWindowPublicKey: trusted ? publicKey : undefined, bindNativeWindowKey: bindWindowKey,
    serverLog: { warn: (message, fields) => warnings.push({ message, fields }), info() {}, debug() {}, error() {} },
    connectController(caller, send) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id, deliver) { return disconnect.registerDocument(id, active, deliver); },
      });
    },
  });
  server.prependListener('request', (req, res) => {
    if (req.url.startsWith('/events')) peers.set(req.headers['x-cindy-model-connection'], res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function subscribe(query = '&wallpaperProgress=1', id = randomUUID(), extra = {}) {
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration), ...extra };
    const response = await fetch(base + '/events?protocol=2&confirmations=1' + query, { headers });
    assert.equal(response.status, 200);
    const challenge = response.headers.get('x-cindy-window-challenge');
    const reader = response.body.getReader();
    const frames = [];
    const decode = createHostFrameDecoder(frame => frames.push(frame));
    async function until(check) {
      while (!frames.some(check)) {
        const part = await reader.read();
        assert.ok(!part.done);
        decode(part.value);
      }
    }
    await until(frame => frame.phase === 'ready');
    const peer = peers.get(id);
    function signed(document, role, generation = 1, key = privateKey) {
      const born = Date.now() + offset;
      const message = ['cindy-window-open', 1, 2, 'host', id, challenge, generation, document, born,
        owner.dataOwnerId, owner.ownerGeneration, role];
      return { operation: 'open', born, windowBinding: {
        version: 1, streamId: id, connectionGeneration: generation, documentId: document, ownerStamp: owner, windowRole: role,
        proof: sign(null, Buffer.from(JSON.stringify(message)), key).toString('base64url'),
      } };
    }
    function signedCaptureTraffic(document, role = 'capture-direct', generation = 1, key = privateKey) {
      const born = Date.now() + offset;
      const streams = [{ transport: 'direct-link', reporter: 'r', generation: 1, stream: 's' }];
      const message = captureTrafficOpenSigningMessage({
        instanceId: 'host',
        streamId: id,
        challenge,
        connectionGeneration: generation,
        documentId: document,
        born,
        owner,
        windowRole: role,
        streams,
      });
      return { operation: 'open', born, windowBinding: {
        version: 1, kind: 'capture-traffic', streamId: id, connectionGeneration: generation, documentId: document,
        ownerStamp: owner, windowRole: role, streams,
        proof: sign(null, Buffer.from(message), key).toString('base64url'),
      } };
    }
    async function post(document, body, overrides = {}, name = DOCUMENT_LIFETIME_CONTROL) {
      const r = await fetch(base + '/api/ipc/' + encodeURIComponent(name), { method: 'POST',
        headers: { ...headers, 'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry),
          'content-type': 'application/json', ...overrides }, body: JSON.stringify({ owner, ...body }) });
      return { status: r.status, body: await r.json() };
    }
    const invoke = (doc, documentTicket, metadata) => post(doc, { args: [], documentTicket, ...metadata }, {}, channel);
    return {
      id, peer, signed, signedCaptureTraffic, post, invoke, challenge, ack: response.headers.get('x-cindy-wallpaper-progress'),
      authenticated: doc => ipcRoute.authenticatedDocument(id, doc, owner),
      async bind(role = 'main', doc = documentId()) {
        const opened = await post(doc, signed(doc, role));
        assert.equal(opened.status, 200);
        const ticket = opened.body.result;
        const reply = await invoke(doc, ticket);
        assert.equal(reply.status, 200, JSON.stringify(reply));
        return { doc, ticket, ...published.at(-1) };
      },
      async close() {
        const closed = once(peer, 'close');
        await reader.cancel();
        await closed;
      },
      async received() {
        const marker = events.publish({ type: 'barrier' });
        await until(frame => frame.seq === marker.seq);
        return frames.filter(frame => frame.type === 'host_wallpaper_progress');
      },
    };
  }
  return { base, subscribe, events, writes, published, confirmations, warnings, token,
    publicKeySpki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    changeAccount() { active = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    restoreAccount() { active = owner; },
    expire() { offset += DOCUMENT_LIFETIME_MS + 1; },
  };
}

test('a shared bearer cannot assert a window role, change proof fields or replay an endorsed open', async t => {
  const f = await fixture(t);
  const a = await f.subscribe(), b = await f.subscribe();
  assert.ok(a.challenge && a.challenge !== b.challenge);
  const doc = documentId();
  const open = a.signed(doc, 'secondary');
  const reject = async (data, headers) => assert.equal((await a.post(doc, data, headers)).status, 403);
  await reject(open, { origin: 'http://localhost' });
  await reject(open, { origin: f.base });
  await reject(open, { origin: '' });
  await reject(open, { cookie: 'invalid=1' });
  await reject({ operation: 'open', born: open.born, windowRole: 'main' });
  await reject(a.signed(doc, 'main', 1, generateKeyPairSync('ed25519').privateKey));
  await reject(a.signed(doc, 'tool'));
  await reject({ ...open, born: open.born - 1 });
  for (const change of [{ proof: undefined }, { windowRole: 'main' }, { documentId: documentId() },
    { connectionGeneration: 2 }, { ownerStamp: { ...owner, ownerGeneration: 4 } }]) {
    await reject({ ...open, windowBinding: { ...open.windowBinding, ...change } });
  }
  assert.equal((await b.post(doc, { ...open, windowBinding: { ...open.windowBinding, streamId: b.id } })).status, 403);
  assert.equal((await a.post(documentId(), open)).status, 403);
  const first = await a.post(doc, open);
  assert.equal(first.status, 200);
  const ticket = first.body.result;
  await reject(open);
  await reject({ ...open, windowBinding: undefined });
  await reject({ operation: 'renew', ticket, sent: Date.now(), windowBinding: open.windowBinding });
  assert.equal((await a.invoke(doc, ticket, { windowBinding: open.windowBinding })).status, 403);
  assert.equal((await b.invoke(doc, ticket)).status, 403);
  assert.equal((await a.invoke(doc, randomUUID())).status, 403);
  assert.equal(f.published.length, 0);
  assert.equal(f.writes.length, 0);
  assert.equal((await a.invoke(doc, ticket)).status, 200);
  assert.equal(f.published[0].endorsement.windowRole, 'secondary');
  const other = documentId();
  assert.equal((await a.post(other, a.signed(other, 'main', 2))).status, 403);
});

test('progress requires negotiation and ordinary documents still work without a trusted key', async t => {
  const f = await fixture(t);
  for (const query of ['', '&wallpaperProgress=0', '&wallpaperProgress=1&wallpaperProgress=1']) {
    const a = await f.subscribe(query);
    assert.equal(a.ack, null);
    assert.equal((await a.bind()).endorsement.sendWallpaperProgress, undefined);
  }
  const browser = await f.subscribe('&wallpaperProgress=1', randomUUID(), { origin: f.base });
  assert.equal(browser.ack, null);
  assert.equal(browser.challenge, null);
  const legacy = await fixture(t, { trusted: false });
  const a = await legacy.subscribe();
  assert.equal(a.challenge, null);
  assert.equal(a.ack, null);
  const doc = documentId();
  assert.equal((await a.post(doc, a.signed(doc, 'main'))).status, 403);
  const open = { operation: 'open', born: Date.now() };
  const ticket = (await a.post(doc, open)).body.result;
  assert.equal((await a.post(doc, open)).body.result, ticket);
  assert.equal((await a.invoke(doc, ticket)).status, 200);
  assert.equal(legacy.published.length, 0);
  assert.deepEqual(Reflect.ownKeys(a.authenticated(doc)).sort(), ['assertCurrent', 'id', 'signal']);
});

test('each live window binds once across renewals and receives only its own progress without replay', async t => {
  const f = await fixture(t);
  const a = await f.subscribe(), b = await f.subscribe();
  const main = await a.bind(), secondary = await b.bind('secondary');
  assert.notEqual(main.registration.connection, secondary.registration.connection);
  for (const [stream, target, role] of [[a, main, 'main'], [b, secondary, 'secondary']]) {
    const { registration, doc, ticket, endorsement } = target;
    const handle = stream.authenticated(doc);
    assert.deepEqual(handle.windowBinding, { windowRole: role, connectionGeneration: 1 });
    assert.equal(typeof handle.retire, 'function');
    assert.equal(stream.ack, '1');
    assert.ok(Object.isFrozen(endorsement));
    assert.equal(endorsement.windowRole, role);
    assert.equal(typeof registration.connection, 'symbol');
    assert.equal((await stream.post(doc, { operation: 'renew', ticket, sent: Date.now() })).status, 200);
    assert.equal((await stream.invoke(doc, ticket)).status, 200);
    assert.equal(f.writes.at(-1), registration);
    assert.equal(endorsement.sendWallpaperProgress(progress(11)), false);
    assert.equal(endorsement.sendWallpaperProgress(progress(2)), true);
  }
  assert.equal(f.published.length, 2);
  assert.equal(f.events.currentSeq(), 0);
  assert.deepEqual(await a.received(), [{ type: 'host_wallpaper_progress', streamId: a.id,
    documentId: main.doc, ownerStamp: owner, ...progress(2) }]);
  await a.close();
  assert.ok(main.registration.signal.aborted);
  assert.equal(main.endorsement.sendWallpaperProgress(progress(7)), false);
  assert.equal(secondary.endorsement.sendWallpaperProgress(progress(10)), true);
  assert.deepEqual(await b.received(), [2, 10].map(n => ({ type: 'host_wallpaper_progress', streamId: b.id,
    documentId: secondary.doc, ownerStamp: owner, ...progress(n) })));
  const next = await f.subscribe('&wallpaperProgress=1', a.id);
  assert.notEqual(next.challenge, a.challenge);
  assert.equal((await next.invoke(main.doc, main.ticket)).status, 403);
  assert.equal((await next.post(main.doc, a.signed(main.doc, 'main'))).status, 403);
  assert.equal((await next.post(main.doc, { operation: 'open', born: Date.now() })).status, 403);
  assert.equal((await next.post(main.doc, next.signed(main.doc, 'secondary'))).status, 403);
  const reopened = await next.bind('main', main.doc);
  assert.notEqual(reopened.ticket, main.ticket);
  assert.notEqual(reopened.registration, main.registration);
  assert.equal((await next.invoke(main.doc, main.ticket)).status, 403);
  const unused = documentId();
  assert.equal((await next.post(unused, a.signed(unused, 'main'))).status, 403);
  assert.deepEqual(await next.received(), []);
  assert.ok(!f.events.getEventsSince(0).some(frame => frame.type === 'host_wallpaper_progress'));
});

test('a blocked SSE writer coalesces only matching document and download, discarding retired work', async t => {
  const f = await fixture(t);
  const a = await f.subscribe(), b = await f.subscribe();
  const first = await a.bind(), second = await a.bind('secondary'), third = await b.bind();
  assert.equal((await a.invoke(first.doc, second.ticket)).status, 403);
  const send = first.endorsement.sendWallpaperProgress;
  const original = a.peer.write;
  a.peer.write = function (data) {
    a.peer.write = original;
    original.call(this, data);
    return false;
  };
  assert.ok(send(progress(1)));
  assert.ok(send(progress(2)));
  assert.ok(send(progress(3)));
  assert.ok(second.endorsement.sendWallpaperProgress(progress(4)));
  assert.ok(send(progress(5, 'independent')));
  assert.ok(third.endorsement.sendWallpaperProgress(progress(6)));
  assert.deepEqual((await b.received()).map(v => v.progress.loaded), [6]);
  assert.deepEqual((await a.received()).map(v => v.progress.loaded), [1]);
  a.peer.emit('drain');
  assert.deepEqual((await a.received()).map(v => [v.documentId, v.downloadId, v.progress.loaded]), [
    [first.doc, 'common', 1], [first.doc, 'common', 3], [first.doc, 'independent', 5], [second.doc, 'common', 4],
  ]);
  Object.defineProperty(a.peer, 'writableNeedDrain', { configurable: true, value: true });
  assert.ok(send(progress(7)));
  assert.ok(second.endorsement.sendWallpaperProgress(progress(8)));
  assert.equal((await a.post(first.doc, { operation: 'retire', ticket: first.ticket })).status, 200);
  assert.equal(send(progress(9)), false);
  assert.equal((await a.invoke(first.doc, first.ticket)).status, 403);
  delete a.peer.writableNeedDrain;
  a.peer.emit('drain');
  assert.deepEqual((await a.received()).map(v => v.progress.loaded), [1, 3, 5, 4, 8]);
});

test('owner change, expiry or cancellation closes both the writer and the original ticket', async t => {
  for (const reason of ['expiry', 'retirement', 'owner']) {
    const f = await fixture(t);
    const a = await f.subscribe();
    const target = await a.bind();
    const plain = documentId();
    const ticket = (await a.post(plain, { operation: 'open', born: Date.now() })).body.result;
    if (reason === 'expiry') f.expire();
    if (reason === 'retirement') f.confirmations.retireDocuments();
    if (reason === 'owner') f.changeAccount();
    assert.equal(target.endorsement.sendWallpaperProgress(progress(3)), false);
    assert.ok(target.registration.signal.aborted);
    assert.notEqual((await a.invoke(target.doc, target.ticket)).status, 200);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await a.received(), []);
    if (reason === 'owner') {
      f.restoreAccount();
      assert.equal((await a.invoke(plain, ticket)).status, 200);
      assert.equal((await a.invoke(target.doc, target.ticket)).status, 403);
      const other = documentId();
      assert.equal((await a.post(other, a.signed(other, 'main'))).status, 403);
      assert.equal(f.published.length, 1);
    }
  }
});

test('a failed or asynchronous registration is revoked before dispatch and cannot be retried', async t => {
  for (const hook of [() => { throw Error('closed'); }, async () => false]) {
    const f = await fixture(t, { hook });
    const a = await f.subscribe();
    const doc = documentId();
    const ticket = (await a.post(doc, a.signed(doc, 'main'))).body.result;
    assert.equal((await a.invoke(doc, ticket)).status, 403);
    assert.ok(f.published[0].registration.signal.aborted);
    assert.equal((await a.post(doc, { operation: 'renew', sent: Date.now(), ticket })).status, 403);
    assert.equal(f.published[0].endorsement.sendWallpaperProgress(progress(1)), false);
    assert.equal((await a.invoke(doc, ticket)).status, 403);
    assert.equal((await a.post(doc, a.signed(doc, 'main'))).status, 403);
    assert.equal(f.published.length, 1);
    assert.equal(f.writes.length, 0);
  }
});

test('window verification refusals log fixed stage and reason codes without request data', async t => {
  const f = await fixture(t);
  const a = await f.subscribe(), b = await f.subscribe();
  const warning = (stage, reason) => ({ message: 'request rejected before admission', fields: { stage, reason } });
  const expectWarning = async (request, stage, reason) => {
    f.warnings.length = 0;
    const reply = await request();
    assert.equal(reply.status, 403);
    assert.deepEqual(f.warnings, [warning(stage, reason)]);
  };
  const doc = documentId();
  const open = a.signed(doc, 'main');
  await expectWarning(() => a.post(doc, { operation: 'open', windowRole: 'main' }), 'window_role', 'WINDOW_ROLE_ASSERTED');
  await expectWarning(() => a.post(doc, { operation: 'mark-retiring', captureRetireProof: {} }, {}, channel),
    'capture_retire', 'CAPTURE_RETIRE_CHANNEL');
  await expectWarning(() => a.post(doc, { operation: 'open', captureRetireProof: {} }),
    'capture_retire', 'CAPTURE_RETIRE_OPERATION');
  await expectWarning(() => a.post(doc, open, {}, channel), 'window_binding', 'WINDOW_BINDING_CHANNEL');
  await expectWarning(() => a.post(doc, { ...open, operation: 'renew' }), 'window_binding', 'WINDOW_BINDING_OPERATION');
  await expectWarning(() => a.post(doc, open, { origin: f.base }), 'window_binding', 'WINDOW_BINDING_NOT_NATIVE_DOCUMENT');
  await expectWarning(() => a.post(doc, { ...open, owner: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } }),
    'window_binding', 'WINDOW_BINDING_STREAM_NOT_CURRENT');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, version: 2 } }),
    'window_binding', 'WINDOW_BINDING_VERSION');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, streamId: b.id } }),
    'window_binding', 'WINDOW_BINDING_STREAM_MISMATCH');
  const other = documentId();
  await expectWarning(() => a.post(doc, a.signed(other, 'main')), 'window_binding', 'WINDOW_BINDING_DOCUMENT_MISMATCH');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding,
    ownerStamp: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } } }), 'window_binding', 'WINDOW_BINDING_OWNER_MISMATCH');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, proof: undefined } }),
    'window_binding', 'WINDOW_BINDING_PROOF_MALFORMED');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, kind: 'unexpected' } }),
    'window_binding', 'WINDOW_BINDING_KIND_INVALID');
  await expectWarning(() => a.post(doc, a.signed(doc, 'tool')), 'window_binding', 'WINDOW_ROLE_INVALID');
  await expectWarning(() => a.post(doc, a.signed(doc, 'main', 1, generateKeyPairSync('ed25519').privateKey)),
    'window_binding', 'WINDOW_SIGNATURE_INVALID');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, kind: 'capture-traffic', windowRole: 'tool' } }),
    'window_binding', 'CAPTURE_WINDOW_ROLE_INVALID');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, kind: 'capture-traffic', windowRole: 'capture-direct' } }),
    'window_binding', 'CAPTURE_WINDOW_STREAMS_INVALID');
  await expectWarning(() => a.post(doc, { ...open, windowBinding: { ...open.windowBinding, kind: 'capture-traffic', windowRole: 'capture-direct',
    streams: [{ transport: 'direct-link', reporter: 'r', generation: 1, stream: 's' }] } }), 'window_binding', 'CAPTURE_WINDOW_SIGNATURE_INVALID');
  f.warnings.length = 0;
  await a.bind();
  assert.deepEqual(f.warnings, []);
  const stale = documentId();
  await expectWarning(() => a.post(stale, a.signed(stale, 'main', 2)), 'window_binding', 'WINDOW_BINDING_GENERATION_MISMATCH');
  const redacted = await fixture(t);
  const redactedStream = await redacted.subscribe();
  const secretDoc = documentId();
  redacted.warnings.length = 0;
  const signed = redactedStream.signed(secretDoc, 'main');
  assert.equal((await redactedStream.post(secretDoc, { ...signed, windowBinding: { ...signed.windowBinding, proof: 'x'.repeat(86) } })).status, 403);
  assert.deepEqual(redacted.warnings, [warning('window_binding', 'WINDOW_SIGNATURE_INVALID')]);
  assert.ok(!JSON.stringify(redacted.warnings).includes(secretDoc));
  assert.ok(!JSON.stringify(redacted.warnings).includes(redactedStream.id));
  assert.ok(!JSON.stringify(redacted.warnings).includes(redacted.token));

  f.warnings.length = 0;
  const duplicate = await f.subscribe('&wallpaperProgress=1&protocol=2');
  assert.deepEqual(f.warnings, [warning('window_stream', 'WINDOW_STREAM_CONFIRMATION_PROTOCOL_INVALID')]);
  await duplicate.close();

  const legacy = await fixture(t, { trusted: false });
  legacy.warnings.length = 0;
  const legacyStream = await legacy.subscribe();
  assert.deepEqual(legacy.warnings, [warning('window_stream', 'WINDOW_STREAM_KEY_UNAVAILABLE')]);
  const legacyDoc = documentId();
  legacy.warnings.length = 0;
  assert.equal((await legacyStream.post(legacyDoc, legacyStream.signed(legacyDoc, 'main'))).status, 403);
  assert.deepEqual(legacy.warnings, [warning('window_binding', 'WINDOW_PROOF_CHALLENGE_UNAVAILABLE')]);
});

test('window key refusals log fixed stage and reason codes', async t => {
  const warning = (stage, reason) => ({ message: 'request rejected before admission', fields: { stage, reason } });
  const f = await fixture(t);
  f.warnings.length = 0;
  assert.equal((await fetch(f.base + '/health', { headers: { [HOST_WINDOW_KEY_HEADER]: 'invalid' } })).status, 403);
  assert.deepEqual(f.warnings, [warning('window_key', 'WINDOW_KEY_INVALID')]);
  const rejected = await fixture(t, { bindWindowKey: () => false });
  rejected.warnings.length = 0;
  const reply = await fetch(rejected.base + '/health', { headers: { authorization: 'Bearer ' + rejected.token,
    'x-cindy-host-instance': 'host', [HOST_WINDOW_KEY_HEADER]: rejected.publicKeySpki } });
  assert.equal(reply.status, 403);
  assert.deepEqual(rejected.warnings, [warning('window_key', 'WINDOW_KEY_BIND_REJECTED')]);
});

test('only a main window accepted with its signature is announced as connected, on every connection and to late listeners, for its own Host', async t => {
  let connected = 0, elsewhere = 0;
  const off = onHostMainWindowConnected('host', () => { connected++; });
  t.after(off);
  t.after(onHostMainWindowConnected('another-host', () => { elsewhere++; }));
  t.after(onHostMainWindowConnected('host', () => { throw new Error('synthetic listener failure'); }));
  const before = connected;
  const f = await fixture(t);
  const a = await f.subscribe();
  const doc = documentId();
  assert.equal((await a.post(doc, a.signed(doc, 'main', 1, generateKeyPairSync('ed25519').privateKey))).status, 403);
  assert.equal((await a.post(doc, a.signed(doc, 'secondary'))).status, 200);
  const unsigned = await (await fixture(t, { trusted: false })).subscribe();
  assert.equal((await unsigned.post(documentId(), { operation: 'open', born: Date.now() })).status, 200);
  assert.equal(connected, before);
  const first = documentId();
  const opened = await a.post(first, a.signed(first, 'main'));
  assert.equal(opened.status, 200);
  assert.equal(connected, before + 1);
  assert.equal(f.published.length, 0);
  assert.equal((await a.post(first, { operation: 'renew', ticket: opened.body.result, sent: Date.now() })).status, 200);
  assert.equal((await a.invoke(first, opened.body.result)).status, 200);
  assert.equal(connected, before + 1);
  await a.close();
  const b = await f.subscribe();
  await b.bind();
  assert.equal(connected, before + 2);
  let late = 0;
  onHostMainWindowConnected('host', () => { late++; })();
  assert.equal(late, 1);
  off();
  const c = await f.subscribe();
  await c.bind();
  assert.deepEqual([connected, late, elsewhere], [before + 2, 1, 0]);
});

test('expired window authorization reopens only on a new stream while explicit retire, owner switch and capture traffic stay blocked', async t => {
  const f = await fixture(t);
  const a = await f.subscribe();
  const expiredDoc = await a.bind('main');
  f.expire();
  assert.equal((await a.invoke(expiredDoc.doc, expiredDoc.ticket)).status, 403);
  assert.equal((await a.post(expiredDoc.doc, a.signed(expiredDoc.doc, 'main'))).status, 403);
  const b = await f.subscribe();
  assert.equal((await b.post(expiredDoc.doc, a.signed(expiredDoc.doc, 'main'))).status, 403);
  assert.equal((await b.post(expiredDoc.doc, { operation: 'open', born: Date.now() + DOCUMENT_LIFETIME_MS + 1 })).status, 403);
  assert.equal((await b.post(expiredDoc.doc, b.signed(expiredDoc.doc, 'secondary'))).status, 403);
  const reopened = await b.bind('main', expiredDoc.doc);
  assert.notEqual(reopened.ticket, expiredDoc.ticket);
  assert.equal((await b.invoke(expiredDoc.doc, expiredDoc.ticket)).status, 403);

  const expiredThenRetired = await b.bind('secondary');
  f.expire();
  assert.equal((await b.post(expiredThenRetired.doc, { operation: 'retire', ticket: expiredThenRetired.ticket })).status, 403);
  const c = await f.subscribe();
  assert.equal((await c.post(expiredThenRetired.doc, c.signed(expiredThenRetired.doc, 'secondary'))).status, 403);

  for (const op of ['retire', 'release']) {
    const target = await c.bind('main');
    assert.equal((await c.post(target.doc, { operation: op, ticket: target.ticket })).status, 200);
    const next = await f.subscribe();
    assert.equal((await next.post(target.doc, next.signed(target.doc, 'main'))).status, 403);
  }

  const confirmed = await c.bind('main');
  f.confirmations.retireDocuments();
  const afterConfirmRetire = await f.subscribe();
  assert.equal((await afterConfirmRetire.post(confirmed.doc, afterConfirmRetire.signed(confirmed.doc, 'main'))).status, 403);

  const ownerDoc = await afterConfirmRetire.bind('main');
  f.changeAccount();
  assert.equal((await afterConfirmRetire.invoke(ownerDoc.doc, ownerDoc.ticket)).status, 409);
  f.restoreAccount();
  const afterOwner = await f.subscribe();
  assert.equal((await afterOwner.post(ownerDoc.doc, afterOwner.signed(ownerDoc.doc, 'main'))).status, 403);

  const captureDoc = documentId();
  const openedCapture = await afterOwner.post(captureDoc, afterOwner.signedCaptureTraffic(captureDoc));
  assert.equal(openedCapture.status, 200);
  await afterOwner.close();
  const afterCaptureDisconnect = await f.subscribe();
  assert.equal((await afterCaptureDisconnect.post(captureDoc, afterCaptureDisconnect.signedCaptureTraffic(captureDoc))).status, 403);
});

test('real Host server and desktop window proxy recover main and secondary windows after event stream disconnect', async t => {
  const token = randomUUID();
  const events = createEventHub();
  let active = owner;
  let writes = 0;
  const confirmations = createHostConfirmations({
    current: () => active === owner,
    onRegistered() {},
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'host',
    entries: [entry],
    readOwnerStamp: () => active,
    assertWritable() {},
    bindings: {
      [channel](_, ctx) {
        const scope = confirmations.captureDocument(ctx, () => active, { assertCurrent: ctx.assertCallerAuthorized });
        scope.assertCurrent();
        writes += 1;
        return true;
      },
    },
  });
  const server = createHostServer({
    instanceId: 'host',
    token,
    ipcRoute,
    events,
    readSessionOwnerStamp: () => active,
    nativeWindowPublicKey,
    serverLog: { warn() {}, info() {}, debug() {}, error() {} },
    connectController(caller, send) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id, deliver) { return disconnect.registerDocument(id, active, deliver); },
      });
    },
  });
  const eventResponses = [];
  server.prependListener('request', (req, res) => {
    if (req.url.startsWith('/events')) eventResponses.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const packagedRendererFile = path.resolve('fixture/index.html');
  const appUrl = pathToFileURL(packagedRendererFile).href;
  const windows = new Map();
  const secondaryWindows = new Set();
  let mainWindow = null;
  const roles = createHostWindowRoles({
    main: () => mainWindow,
    secondary: win => secondaryWindows.has(win),
    shell: isMainShellWindowUrl,
    fromSender: sender => windows.get(sender) ?? null,
    trusted: win => !win.isDestroyed(),
  });
  let stream;
  const streamBus = new EventEmitter();
  const bridge = startHostEventBridge({
    baseUrl,
    token,
    instanceId: 'host',
    owner: () => active,
    onWallpaperProgressReady: roles.ready,
    onModelConnection(next) {
      stream = next;
      if (next) streamBus.emit('connected', next);
    },
    onError() {},
    broadcast() {},
  });
  t.after(async () => {
    bridge();
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  if (!stream) await once(streamBus, 'connected');
  const firstStreamId = stream.id;

  const proxy = createHostIpcProxy({
    instanceId: 'host',
    token,
    baseUrl,
    modelConnection: () => stream,
    reconnectModelStream: () => bridge.reconnect(),
    windows: roles,
    documentPolicy: createHostIpcDocumentPolicy([entry]),
    readOwner: () => ({ ...active, canEnterApp: true }),
    applyAuthState() {},
  });
  const handlers = new Map();
  registerHostIpcProxies({
    entries: [entry],
    proxy,
    ipcMain: { removeHandler() {}, handle: (name, fn) => handlers.set(name, fn) },
    admit: {
      'trusted-app-renderer'() {},
      'trusted-main-shell-renderer'() {},
      'trusted-main-window-main-frame'() {},
    },
  });

  function makePage(role) {
    const url = role === 'secondary' ? appUrl + '?secondaryWindow=1' : appUrl;
    const frame = { url, parent: null, detached: false, send() {}, isDestroyed: () => false };
    const sender = Object.assign(new EventEmitter(), { id: windows.size + 1, mainFrame: frame, isDestroyed: () => false });
    const win = { webContents: sender, isDestroyed: () => false };
    windows.set(sender, win);
    if (role === 'main') mainWindow = win;
    else secondaryWindows.add(win);
    t.after(() => sender.emit('destroyed'));
    return () => handlers.get(channel)({ sender, senderFrame: frame });
  }

  const callMain = makePage('main');
  const callSecondary = makePage('secondary');
  assert.equal(await callMain(), true);
  assert.equal(await callSecondary(), true);
  assert.equal(writes, 2);

  const reconnected = once(streamBus, 'connected');
  eventResponses.at(-1).destroy();
  const [replacement] = await reconnected;
  assert.notEqual(replacement.id, firstStreamId);

  assert.equal(await callMain(), true);
  assert.equal(await callSecondary(), true);
  assert.equal(writes, 4);
});
