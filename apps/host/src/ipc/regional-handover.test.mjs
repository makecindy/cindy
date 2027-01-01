import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createImRegionalPush } from '../agent/wave4/imRegionalPush.ts';
import { createImRegionalHandover } from '../agent/wave4/imRegionalHandover.ts';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.ts';
import { isRegionalRequest, regionalDesktopId, regionalConnectionId, regionalReceiptConnection, regionalSigningBytes,
  decodeRegionalResponse, validRegionalReply, regionalCapabilities } from '../../../desktop/src/main/im/regionalControlProtocolCore.ts';
import { captureRegionalConnection, assertRegionalControlContext, getHostDocumentLifetime } from './document-lifetime.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { CROSS_PROCESS_CLOCK_SKEW_MS } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { createRegionalClientGate } from '../../../desktop/src/main/im/regionalClientHandoff.ts';

test('native handover keeps the live lock, operation and push audience on the original document', { timeout: 20000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-native-')));
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  await fs.promises.mkdir(profile, { recursive: true });
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = globalThis[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
  fs.mkdirSync(path.join(root, 'retired'));
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const owner = getActiveDataOwnerPushStamp();
  let active = owner;
  const db = new Database(path.join(root, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, owner.dataOwnerId);
  let held = false;
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: path.join(root, 'retired'), assertCurrent() {},
    async verifyRetirement(profile) {
      return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => held);
  assert.ok(occupancy.admission);
  const identity = { ...owner, instance: 'desktop', realm: 'global', profile };
  let lease, starts = 0, live = 0, closing, started = false;
  const host = createImRegionalHandover({
    admission: () => occupancy.admission, realm: () => identity.realm, instance: () => 'host',
    holdGeneration: () => 0, captureConnection: captureRegionalConnection,
    evidence: { preflight() {}, assertActive() { assert.ok(started); }, assertDrained() { assert.ok(!started); },
      assertRecovery() { assert.fail('No implicit recovery'); } },
  });
  const endpoint = {
    forRequest: host.forRequest, peerInstance: identity.instance, profile, realm: identity.realm,
    assertReady: () => occupancy.admission.assertCurrent(),
    async acceptLease(next) {
      assert.equal(live, 0);
      next.claimStartup()();
      lease = next;
      starts++;
      started = true;
    },
  };
  let enabled = true;
  const confirmations = createHostConfirmations({ current: () => true });
  const device = {};
  const pushes = createImRegionalPush({
    sendToDocument: confirmations.sendToDocument, currentInstance: () => device,
    currentLease: () => ({ account: active.dataOwnerId, generation: active.ownerGeneration, realm: identity.realm, epoch: 2 }),
  });
  const entry = { channel: 'regional-test:begin', documentScope: 'connection', sender: 'trusted-app-renderer',
    contractVersion: 1, audience: ['local'], access: 'write', params: [], result: { type: 'boolean' } };
  let registration, cancelled = 0, attempts = 0;
  const ipcRoute = createHostIpcRoute({ instanceId: 'host', entries: [entry], readOwnerStamp: () => active,
    assertWritable() {}, bindings: { [entry.channel](_, ctx) {
      const scope = confirmations.captureDocument(ctx, () => active, lease);
      assert.ok(scope);
      registration = scope.registration;
      return pushes.begin('personal', scope, { instance: device, cancel() { cancelled++; } }).bind(7);
    } } });
  const events = createEventHub(), token = randomUUID(), clients = [];
  const server = createHostServer({ instanceId: 'host', token, ipcRoute, events, readSessionOwnerStamp: () => active,
    regionalHandover: () => enabled ? endpoint : undefined,
    connectController(caller, send) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument(id, deliver) {
        const forward = deliver.regional;
        deliver.regional = frame => { attempts++; return forward(frame); };
        return disconnect.registerDocument(id, active, deliver);
      } });
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    closing?.resolve();
    clients.forEach(c => c.stop());
    pushes.close();
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    started = false;
    host.releaseRetired();
    occupancy.release();
    clearCurrentDbClient(client);
    db.close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  async function subscribe(id) {
    const stream = { id: randomUUID(), instance: 'host', owner };
    const ready = Promise.withResolvers(), received = [], frames = [], barrier = Promise.withResolvers();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': stream.instance,
      'x-cindy-model-connection': stream.id, 'x-cindy-host-owner': owner.dataOwnerId,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const connection = startHostEventStream({ confirmations: true, open(query, signal) {
      stream.signal = signal;
      return fetch(baseUrl + '/events' + query, { headers, signal });
    }, onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject,
    onEvent(event) {
      if (event.type === 'barrier') barrier.resolve();
      if (event.type !== 'plugin_push') return;
      frames.push(event.channel);
      proxy.receiveRegional(event.channel, event.payload, event.ownerStamp);
    } });
    clients.push(connection);
    await ready.promise;
    const requests = [];
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId: 'host', documentPolicy: ipcRoute.documentPolicy, modelConnection: () => stream,
      readOwner: () => ({ ...active, canEnterApp: true }), applyAuthState() {},
      async fetch(url, init) {
        if (url.endsWith('/regional-handover')) requests.push({ url, init });
        return fetch(url, init);
      } });
    const doc = { id, signal: new AbortController().signal };
    const link = await proxy.openRegional(doc, {
      pageGeneration: () => 1, contents: { isDestroyed: () => false }, watchGone: () => () => {},
      frame: { isDestroyed: () => false, send: (...args) => received.push(args) },
    });
    return { doc, link, requests, headers, received, frames, proxy, barrier: barrier.promise };
  }
  const a = await subscribe('a'), b = await subscribe('b');
  assert.equal(ipcRoute.authenticatedDocument(b.headers['x-cindy-model-connection'], a.doc.id, owner), null);
  const request = (action, epoch = 2, op = 'transfer') => a.link.request(identity, action, op, epoch);
  assert.equal(await request('query'), null);
  const [{ url, init }] = a.requests;
  const replay = async (headers, body) => (await fetch(url, { ...init, headers: { ...init.headers, ...headers },
    body: JSON.stringify({ ...JSON.parse(init.body), ...body }) })).status;
  for (const headers of [{ origin: baseUrl }, { cookie: 'a=b' }, { authorization: '' }, { 'x-cindy-host-instance': 'other' },
    { 'x-cindy-model-connection': b.headers['x-cindy-model-connection'] }, { 'x-cindy-ipc-document': 'b' }])
    assert.notEqual(await replay(headers), 200);
  for (const body of [{ documentTicket: randomUUID() }, { realm: 'other' }, { profile: root }, { peerInstance: 'other' },
    { owner: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } }, { operationId: '' }, { operation: 'recover' }, { epoch: -1 }])
    assert.notEqual(await replay({}, body), 200);
  const gate = createRegionalClientGate();
  const entered = Promise.withResolvers();
  gate.enable({ identity, lifetime: { assertCurrent() {} }, control: a.link.control,
    proxy: { authorize() {}, cancelAuthorization() {}, chooseDirectory() {} },
    personal: ['wechat', 'wecom', 'dingtalk'].map(platform => ({
      platform, identity: () => platform, async start() { live++; },
      async close() { entered.resolve(); await closing?.promise; live--; },
    })), imStarted: () => true, async quiesce() {}, serialize: fn => fn() });
  await gate.reclaim('boot', 0);
  assert.equal(live, 3);
  enabled = false;
  await assert.rejects(a.link.handover(identity, gate, 'transfer', 1));
  assert.equal(gate.phase(), 'local');
  enabled = true;
  held = true;
  await assert.rejects(a.link.handover(identity, gate, 'transfer', 1));
  assert.equal(gate.phase(), 'local');
  held = false;
  assert.equal(live, 3);
  closing = Promise.withResolvers();
  const transfer = a.link.handover(identity, gate, 'transfer', 1);
  await entered.promise;
  await assert.rejects(request('take'));
  assert.equal(starts, 0);
  closing.resolve();
  assert.equal((await transfer).phase, 'drained');
  await assert.rejects(b.link.request(identity, 'take', 'transfer', 2));
  held = true;
  await assert.rejects(request('take'));
  assert.equal(starts, 0);
  held = false;
  assert.equal((await request('take')).phase, 'take');
  assert.equal((await request('active')).phase, 'active');
  lease.assertCurrent();
  held = true;
  assert.equal((await request('query')).phase, 'active');
  held = false;
  assert.equal((await request('take')).phase, 'active');
  assert.equal(starts, 1);
  await assert.rejects(b.link.request(identity, 'prepare', 'foreign', 2));
  lease.assertCurrent();
  assert.ok(await a.proxy.invoke(entry, [], a.doc));
  const channel = 'wecomBot:registration-status';
  const payload = { status: 'scanned', runId: 7 };
  const frame = { type: 'plugin_push', channel, payload, ownerStamp: owner, document: a.doc.id };
  assert.equal(confirmations.sendToDocument({ ...registration }, frame), false);
  assert.equal(confirmations.sendToDocument(registration, { ...frame, document: 'b' }), false);
  assert.equal(confirmations.sendToDocument(registration, { ...frame, ownerStamp: { ...owner, ownerGeneration: 999 } }), false);
  assert.equal(attempts, 0);
  active = { ...owner, ownerGeneration: 999 };
  assert.equal(confirmations.sendToDocument(registration, frame), false);
  active = owner;
  assert.ok(pushes.registrationEvent(channel, device, payload));
  events.publish({ type: 'plugin_push', channel, payload: { status: 'pending' }, ownerStamp: owner });
  events.publish({ type: 'barrier' });
  await Promise.all([a.barrier, b.barrier]);
  assert.deepEqual(a.received, [[channel, payload]]);
  assert.deepEqual(a.frames, [channel]);
  assert.deepEqual(b.frames, []);
  assert.equal(JSON.stringify(events.getEventsSince(0)).includes('scanned'), false);
  started = false;
  assert.equal((await request('abort')).phase, 'abort');
  assert.throws(() => lease.assertCurrent());
  await gate.reclaim('reboot', 2);
  await a.link.handover(identity, gate, 'second', 3);
  await request('take', 4, 'second');
  await request('active', 4, 'second');
  assert.equal((await request('prepare', 4, 'return')).phase, 'prepare');
  started = false;
  assert.equal((await request('drained', 5, 'return')).phase, 'drained');
  const gone = Promise.withResolvers();
  registration.signal.addEventListener('abort', gone.resolve, { once: true });
  a.proxy.retireDocument('a');
  await gone.promise;
  assert.equal(cancelled, 1);
  assert.equal(pushes.registrationEvent(channel, device, payload), false);
  assert.notEqual(await replay({}), 200);
  const life = ipcRoute.authenticatedDocument(b.headers['x-cindy-model-connection'], b.doc.id, owner);
  const closed = Promise.withResolvers();
  life.signal.addEventListener('abort', closed.resolve, { once: true });
  clients[1].stop();
  await closed.promise;
  assert.throws(life.assertCurrent);
  b.proxy.retireDocument('b');
});

const owner = { dataOwnerId: 'fixture', ownerGeneration: 3 };
const readyReply = { result: null, capabilities: regionalCapabilities, stage: 'idle', proofAccepted: false };
const command = { operation: 'query', operationId: 'move', epoch: 2, profile: os.tmpdir(), realm: 'global', payload: [] };
const state = { version: 1, workingDir: null, workingDirAvailable: true };
const uuid7 = () => {
  const ms = Date.now().toString(16).padStart(12, '0');
  return ms.slice(0, 8) + '-' + ms.slice(8) + '-7' + randomUUID().slice(15);
};
function signed(pair, frame, documentTicket, change = {}) {
  const body = { ...command, owner, documentTicket, version: 2, requestId: randomUUID(), expiresAt: Date.now() + 25000,
    peerInstance: regionalDesktopId(frame.instanceId, pair.publicKey), ...change };
  return { ...body, proof: sign(null, regionalSigningBytes(frame, body), pair.privateKey).toString('base64url') };
}

test('regional wire vectors pin SPKI, instance, ticket and signature ordering', () => {
  const key = createPublicKey({ type: 'spki', format: 'der',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(Array.from({ length: 32 }, (_, i) => i))]) });
  const peer = regionalDesktopId('host', key);
  assert.equal(peer, 'im-v1:6309ff5a4d2e2d1b9034e093668919ea7d1a5278db92785806c23c75e801699e');
  assert.notEqual(peer, regionalDesktopId('host', nativeWindowPublicKey));
  assert.notEqual(peer, regionalDesktopId(randomUUID(), key));
  const connectionId = regionalConnectionId('stream', 'document', 'ticket');
  assert.equal(connectionId, 'fb4db19d017d0bb968e5cef0d0f2fc6c37202a8b1173803b25f00f3ebf8fae91');
  assert.equal(regionalReceiptConnection(connectionId), '113a5c79c7ceb7cdf601b3d861b32701433ecfb575f6f6b15c8a9861d1996a00');
  assert.notEqual(connectionId, regionalConnectionId('document', 'stream', 'ticket'));
  assert.notEqual(connectionId, regionalConnectionId('stream', 'document', 'other'));
  const frame = { instanceId: 'host', streamId: 'stream', documentId: 'document', connectionGeneration: 4, connectionId };
  const body = { ...command, owner, peerInstance: peer, requestId: randomUUID(), expiresAt: Date.now(), preflight: true };
  assert.deepEqual(JSON.parse(regionalSigningBytes(frame, body)), ['cindy-im-control', 2, 'host', 'stream', 'document',
    4, connectionId, 'fixture', 3, 'global', command.profile, peer, 'query', 'move', 2, true, body.requestId, body.expiresAt, []]);
});

test('fixed payloads, receipts and non-sensitive WeChat results are closed sets', () => {
  const frame = { instanceId: 'host', connectionId: 'link' };
  const id = randomUUID(), now = Date.now(), path = os.tmpdir();
  const b = { ...command, version: 2, owner, documentTicket: randomUUID(), peerInstance: regionalDesktopId('host', nativeWindowPublicKey),
    requestId: randomUUID(), expiresAt: now + 20000 };
  for (const [operation, payload] of [
    ...['query', 'take', 'active', 'prepare', 'abort', 'wx.pick', 'wx.settings'].map(action => [action, []]),
    ['take', ['prior', 1, 3]], ['drained', ['move', 2, 3]], ['wx.begin', [id]], ['wx.cancel', [id]],
    ['wx.next', [id, 0]], ['wx.ack', [id, 1, id, false]], ['wx.discard', [id]], ['wx.query', [id]],
    ['wx.commit', [id, path, path, ['1:2']]],
  ]) {
    assert.ok(isRegionalRequest({ ...b, operation, payload }), operation);
    assert.ok(!isRegionalRequest({ ...b, operation, payload: [...payload, null] }), operation);
    for (const i of payload.keys()) assert.ok(!isRegionalRequest({ ...b, operation, payload: payload.with(i, {}) }));
  }
  for (const [operation, payload] of [['take', ['move', 1, 3]], ['take', ['last', 2, 3]], ['drained', ['move', 2, 4]],
    ['drained', ['other', 2, 3]], ['wx.next', [id, -1]], ['wx.ack', [id, 0, id, true]], ['wx.begin', ['bad']],
    ['wx.commit', [id, path, path, ['bad']]], ['wx.commit', [id, 'relative', path, ['1:2']]]])
    assert.ok(!isRegionalRequest({ ...b, operation, payload }));
  const valid = (operation, result) => validRegionalReply(frame, { ...b, operation, payload: [id, 0] }, { result }, now);
  const open = { seq: 1, kind: 'open', openId: id, url: 'https://a.weixin.qq.com/scan', expiresAt: now + 1000 };
  for (const [op, result] of [['wx.begin', { started: true }], ['wx.ack', { ok: true }], ['wx.cancel', { ok: true }],
    ['wx.pick', { pickId: id, expiresAt: now + 120000 }], ['wx.settings', state], ['wx.next', open],
    ['wx.commit', { canceled: false, state }], ['wx.discard', { canceled: true, state }],
    ['wx.query', { status: 'committed', result: { ok: true } }]]) {
    assert.ok(valid(op, result));
    assert.ok(!valid(op, { ...result, token: 'private' }));
  }
  assert.ok(valid('wx.settings', { ...state, companionBotId: 'buddy', syncDesktopReplies: true, longTaskProcessingNotice: false }));
  assert.ok(!valid('wx.settings', { ...state, longTaskProcessingNotice: 'no' }));
  assert.ok(!valid('wx.settings', { ...state, syncDesktopReplies: 'no' }));
  assert.ok(!valid('wx.query', { status: 'committed', result: open }));
  for (const url of ['http://weixin.qq.com', 'https://user@weixin.qq.com', 'https://notweixin.qq.com'])
    assert.ok(!valid('wx.next', { ...open, url }));
  const receipt = { phase: 'prepare', operationId: 'move', epoch: 3, generation: 3, source: 'host', target: b.peerInstance,
    holder: 'host', connection: regionalReceiptConnection('link') };
  assert.ok(valid('prepare', receipt));
  for (const change of [{ epoch: 2 }, { generation: 4 }, { connection: 'other' }])
    assert.ok(!valid('prepare', { ...receipt, ...change }));
});

async function signedServer(t, desktop = false) {
  const pair = desktop ? { publicKey: nativeWindowPublicKey } : generateKeyPairSync('ed25519');
  const instanceId = randomUUID(), token = randomUUID();
  const peerInstance = regionalDesktopId(instanceId, pair.publicKey);
  const calls = [], confirmations = createHostConfirmations({ current: () => true });
  const endpoint = { peerInstance, profile: command.profile, realm: command.realm, ready: true, delivery: true,
    assertReady() { if (!endpoint.ready) throw new Error('private'); },
    async controlV2(request, context, signal, register) {
      assertRegionalControlContext(context);
      calls.push({ request, context, signal });
      register(() => endpoint.delivery);
      return endpoint.action ? endpoint.action(request) : readyReply;
    } };
  const ipcRoute = createHostIpcRoute({ instanceId, entries: [], bindings: {}, readOwnerStamp: () => owner });
  const server = createHostServer({ instanceId, token, ipcRoute, events: createEventHub(), readSessionOwnerStamp: () => owner,
    regionalHandover: () => endpoint, nativeWindowPublicKey: pair.publicKey,
    connectController: (caller, send) => {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument: (id, deliver) => disconnect.registerDocument(id, owner, deliver) });
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const streamId = randomUUID(), abort = new AbortController();
  t.after(async () => {
    abort.abort();
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': streamId,
    'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const events = await fetch(base + '/events?protocol=2&confirmations=1', { headers, signal: abort.signal });
  const reader = events.body.getReader();
  t.after(() => reader.cancel().catch(() => undefined));
  const challenge = events.headers.get('x-cindy-window-challenge');
  assert.ok(challenge);
  async function open(role) {
    const documentId = uuid7(), born = Date.now(), connectionGeneration = 1;
    const doc = { id: documentId, abort: new AbortController() };
    let binding;
    if (desktop) {
      const frame = { url: 'https://app.invalid/', isDestroyed: () => false, parent: null };
      const sender = { isDestroyed: () => false, mainFrame: frame };
      const window = { webContents: sender, isDestroyed: () => false };
      const roles = createHostWindowRoles({ main: () => window, fromSender: () => window, trusted: () => true, shell: () => true });
      roles.ready({ signal: abort.signal, streamId, windowChallenge: challenge });
      roles.capture({ sender, senderFrame: frame }, doc);
      binding = roles.open(documentId, doc.abort.signal, { id: streamId, instance: instanceId, owner, signal: abort.signal },
        { ...owner, canEnterApp: true }, born, () => true);
    }
    const windowBinding = binding?.metadata ?? (role && { version: 1, windowRole: role, streamId, connectionGeneration,
      documentId, ownerStamp: owner, proof: sign(null, Buffer.from(JSON.stringify(['cindy-window-open', 1, 2, instanceId,
        streamId, challenge, connectionGeneration, documentId, born, owner.dataOwnerId, owner.ownerGeneration, role])),
      pair.privateKey).toString('base64url') });
    async function post(body, extra = {}, route = '/api/im/regional-handover', signal) {
      const res = await fetch(base + route, { signal, method: 'POST', body: JSON.stringify(body),
        headers: { ...headers, 'x-cindy-ipc-document': documentId, ...extra } });
      return { status: res.status, body: await res.json() };
    }
    const control = body => post({ ...body, owner }, {}, '/api/ipc/internal%3Adocument-lifetime');
    const opened = await control({ operation: 'open', born, windowBinding });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    const frame = { instanceId, streamId, documentId, connectionGeneration, connectionId: regionalConnectionId(streamId, documentId, ticket) };
    const issue = (change, fields, key = pair) => desktop ? binding.signRegionalControl(ticket, { ...command, ...change })
      : signed(key, { ...frame, ...fields }, ticket, change);
    return { frame, post, issue, ticket, doc, retire: () => control({ operation: 'retire', ticket }) };
  }
  return { open, endpoint, calls, abort, pair };
}

test('real Desktop window signer to native SSE binds one live document without directory authority', async t => {
  const { open, calls } = await signedServer(t, true);
  const main = await open('main');
  const body = main.issue({ preflight: true });
  assert.ok(verify(null, regionalSigningBytes(main.frame, body), nativeWindowPublicKey, Buffer.from(body.proof, 'base64url')));
  const response = await main.post(body);
  assert.deepEqual(response, { status: 200, body: { instance: main.frame.instanceId, document: main.doc.id,
    operationId: 'move', requestId: body.requestId, epoch: 2, ...readyReply } });
  assert.deepEqual(decodeRegionalResponse(main.frame, body, response.body), readyReply);
  for (const change of [{ instance: 'other' }, { requestId: randomUUID() }, { operationId: 'other' }, { epoch: 3 },
    { document: uuid7() }, { stage: 'unknown' }, { proofAccepted: 1 }, { token: 'private' }])
    assert.throws(() => decodeRegionalResponse(main.frame, body, { ...response.body, ...change }));
  const [{ context }] = calls;
  assert.ok(Object.isFrozen(context));
  assert.equal(context.connectionId, main.frame.connectionId);
  assert.throws(() => getHostDocumentLifetime(context));
  assert.throws(() => assertRegionalControlContext({ ...context }));
  assert.equal((await main.post(body)).status, 409);
  assert.equal(calls.length, 1);
  main.doc.abort.abort();
  assert.throws(() => main.issue());
  assert.equal((await main.retire()).status, 200);
  assert.ok(context.documentSignal.aborted);
  assert.throws(context.assertCurrent);
});

test('native HTTP rejects tampering, unsigned fallback, wrong window and stale requests before dispatch', async t => {
  const { open, calls, pair } = await signedServer(t);
  const { issue, post, frame } = await open('main');
  const original = issue();
  const forbidden = async (body, headers) => assert.equal((await post(body, headers)).status, 403);
  assert.equal((await post(original, { 'x-cindy-host-instance': randomUUID() })).status, 409);
  assert.equal((await post(original, { authorization: '' })).status, 401);
  for (const headers of [{ origin: 'https://app.invalid' }, { cookie: '' },
    { 'x-cindy-model-connection': randomUUID() }, { 'x-cindy-ipc-document': uuid7() }])
    await forbidden(original, headers);
  const { version, proof, requestId, expiresAt, payload, ...legacy } = original;
  await forbidden({ ...legacy, operation: 'take' });
  await forbidden({ ...original, proof: proof + '=' });
  await forbidden({ ...original, extra: 'x'.repeat(8192) });
  for (const fields of [{ streamId: randomUUID() }, { documentId: uuid7() }, { instanceId: randomUUID() },
    { connectionGeneration: 2 }, { connectionId: 'different' }]) await forbidden(issue({}, fields));
  const foreign = generateKeyPairSync('ed25519');
  await forbidden(issue({}, {}, foreign));
  await forbidden(signed(foreign, frame, original.documentTicket, { peerInstance: original.peerInstance }));
  await forbidden(signed(pair, frame, randomUUID()));
  for (const change of [{ version: version + 1 }, { owner: { ...owner, ownerGeneration: 4 } },
    { owner: { ...owner, dataOwnerId: 'other' } }, { realm: 'cn' }, { profile: '/' },
    { operation: 'take' }, { operationId: 'other' }, { epoch: 3 }, { preflight: true }, { requestId: randomUUID() },
    { expiresAt: expiresAt + 1 }, { payload: [...payload, 'x'] }, { peerInstance: regionalDesktopId('other', pair.publicKey) }])
    await forbidden({ ...original, ...change });
  const begin = issue({ operation: 'wx.begin', payload: [randomUUID()] });
  await forbidden({ ...begin, payload: [randomUUID()] });
  for (const change of [{ unknown: true }, { owner: { ...owner, extra: false } }, { operation: 'wx.start' },
    { preflight: 'true' }, { requestId: 'A' + requestId.slice(1) }, { epoch: '2' }, { operationId: 'bad name' },
    { expiresAt: Date.now() + 0.5 }, { operation: 'drained', payload: ['move', 3, 3] }]) await forbidden(issue(change));
  for (const expiresAt of [Date.now() - 1, Date.now() + 60000])
    assert.equal((await post(issue({ expiresAt }))).status, 409);
  assert.equal(calls.length, 0);
  assert.equal((await post(original)).status, 200);
});

test('secondary can use its own WeChat scope but cannot inspect handover receipts or transfer control', async t => {
  const { open, endpoint, calls } = await signedServer(t);
  const secondary = await open('secondary'), unsigned = await open(), main = await open('main');
  for (const operation of ['query', 'prepare', 'take', 'active', 'abort', 'drained'])
    assert.equal((await secondary.post(secondary.issue({ operation, payload: operation === 'drained' ? ['move', 2, 3] : [] }))).status, 403);
  const settings = { operation: 'wx.settings' };
  assert.equal((await unsigned.post(unsigned.issue(settings))).status, 403);
  assert.equal((await secondary.post(main.issue(settings))).status, 403);
  assert.equal(calls.length, 0);
  endpoint.action = () => ({ result: state });
  const body = secondary.issue(settings);
  assert.equal((await secondary.post(body)).status, 200);
  assert.equal(calls[0].context.windowBinding.windowRole, 'secondary');
  assert.equal(calls[0].context.documentId, secondary.doc.id);
  assert.equal((await main.post(main.issue({ ...settings, requestId: body.requestId }))).status, 200);
  endpoint.action = () => ({ result: { status: 'committed', result: { url: 'private' } } });
  assert.equal((await secondary.post(secondary.issue({ operation: 'wx.query', payload: [randomUUID()] }))).status, 409);
});

test('reservation precedes asynchronous dispatch, consumes failures and never grants stale delivery', async t => {
  const { open, endpoint, calls } = await signedServer(t);
  const { issue, post, retire } = await open('main');
  const pending = issue(), entered = Promise.withResolvers(), finish = Promise.withResolvers();
  endpoint.action = () => { entered.resolve(); return finish.promise; };
  const first = post(pending);
  await entered.promise;
  endpoint.action = () => readyReply;
  assert.equal((await post(issue({ requestId: pending.requestId, epoch: 4 }))).status, 409);
  assert.equal(calls.length, 1);
  endpoint.delivery = false;
  finish.resolve(readyReply);
  assert.equal((await first).status, 409);
  endpoint.delivery = true;
  endpoint.action = () => { throw new Error('private'); };
  const failure = issue();
  assert.deepEqual(await post(failure), { status: 409, body: { error: 'PRECONDITION_FAILED' } });
  endpoint.action = () => readyReply;
  assert.equal((await post(failure)).status, 409);
  endpoint.ready = false;
  assert.equal((await post(issue({ preflight: true }))).status, 409);
  assert.equal((await post(issue())).status, 200);
  endpoint.ready = true;
  endpoint.action = () => ({ ...readyReply, capabilities: [] });
  assert.equal((await post(issue({ preflight: true }))).status, 409);
  endpoint.action = async () => { await retire(); return readyReply; };
  assert.equal((await post(issue())).status, 403);
  assert.ok(calls.at(-1).signal.aborted);
});

test('loss of the authenticated stream cancels the outstanding command and its window', { timeout: 10000 }, async t => {
  const { open, endpoint, calls, abort } = await signedServer(t);
  const { issue, post } = await open('main');
  endpoint.action = () => new Promise(resolve => {
    calls[0].signal.addEventListener('abort', () => resolve(readyReply), { once: true });
    abort.abort();
  });
  assert.equal((await post(issue())).status, 403);
  assert.ok(calls[0].context.documentSignal.aborted);
  assert.throws(calls[0].context.assertCurrent);
});

test('2048 live request IDs per document, no early eviction, capacity returns on expiry', { timeout: 60000 }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { open, calls } = await signedServer(t);
  const { post, issue } = await open('main');
  const first = issue({ expiresAt: now + 30000 });
  assert.equal((await post(first)).status, 200);
  for (let i = 1; i < 2048; i++) assert.equal((await post(issue())).status, 200, 'index ' + i);
  assert.equal((await post(issue())).status, 409);
  assert.equal((await post(first)).status, 409);
  assert.equal(calls.length, 2048);
  now += 25000;
  assert.equal((await post(first)).status, 409);
  assert.equal((await post(issue())).status, 200);
  now += 5000;
  assert.equal((await post(first)).status, 409);
});

test('HTTP cancellation ends only the request, preserves the document and still consumes requestId', { timeout: 10000 }, async t => {
  const { open, endpoint, calls } = await signedServer(t);
  const { issue, post } = await open('main');
  const stop = new AbortController(), done = Promise.withResolvers();
  endpoint.action = () => new Promise(resolve => {
    calls[0].signal.addEventListener('abort', () => { resolve(readyReply); done.resolve(); }, { once: true });
    stop.abort();
  });
  const body = issue();
  await assert.rejects(post(body, {}, undefined, stop.signal), { name: 'AbortError' });
  await done.promise;
  assertRegionalControlContext(calls[0].context);
  assert.equal((await post(body)).status, 409);
  endpoint.action = () => readyReply;
  assert.equal((await post(issue())).status, 200);
});

test('regional request and WeChat reply validation tolerate 15ms forward skew without extending expiry, reject >2s skew, and block replay across the skewed window', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { open, endpoint } = await signedServer(t);
  const { post, issue, frame } = await open('main');

  assert.equal((await post(issue({ expiresAt: now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS + 1 }))).status, 409);
  assert.equal((await post(issue({ expiresAt: now }))).status, 409);

  const skewedReq = issue({ expiresAt: now + 30_000 + 15 });
  assert.equal((await post(skewedReq)).status, 200);

  const inFlight = Promise.withResolvers();
  const entered = Promise.withResolvers();
  endpoint.action = () => {
    entered.resolve();
    return inFlight.promise;
  };
  const clampedReq = issue({ expiresAt: now + 30_000 + 15 });
  const clampedReply = post(clampedReq);
  await entered.promise;
  now += 30_000;
  inFlight.resolve(readyReply);
  assert.equal((await clampedReply).status, 409);
  endpoint.action = undefined;

  const replayReq = issue({ expiresAt: now + 30_000 + 1_500 });
  assert.equal((await post(replayReq)).status, 200);
  now += 30_000 + 500;
  assert.equal((await post(replayReq)).status, 409);

  const id = randomUUID();
  const wxPickReq = issue({ operation: 'wx.pick', payload: [] });
  const wxPickEnvelope = (expiresAt) => ({
    instance: frame.instanceId, document: frame.documentId,
    operationId: wxPickReq.operationId, requestId: wxPickReq.requestId, epoch: wxPickReq.epoch,
    result: { pickId: id, expiresAt },
  });
  assert.equal(validRegionalReply(frame, wxPickReq, { result: { pickId: id, expiresAt: now + 120_000 + 15 } }, now), true);
  assert.equal(validRegionalReply(frame, wxPickReq, { result: { pickId: id, expiresAt: now + 120_000 + CROSS_PROCESS_CLOCK_SKEW_MS + 1 } }, now), false);
  assert.equal(validRegionalReply(frame, wxPickReq, { result: { pickId: id, expiresAt: now } }, now), false);
  assert.equal(decodeRegionalResponse(frame, wxPickReq, wxPickEnvelope(now + 120_000 + 15), now).result.expiresAt, now + 120_000);
  assert.throws(() => decodeRegionalResponse(frame, wxPickReq, wxPickEnvelope(now + 120_000 + CROSS_PROCESS_CLOCK_SKEW_MS + 1), now));

  const wxQueryReq = issue({ operation: 'wx.query', payload: [randomUUID()] });
  const wxQueryEnvelope = (expiresAt) => ({
    instance: frame.instanceId, document: frame.documentId,
    operationId: wxQueryReq.operationId, requestId: wxQueryReq.requestId, epoch: wxQueryReq.epoch,
    result: { status: 'committed', result: { pickId: id, expiresAt } },
  });
  assert.equal(decodeRegionalResponse(frame, wxQueryReq, wxQueryEnvelope(now + 120_000 + 15), now).result.result.expiresAt, now + 120_000);

  const wxNextReq = issue({ operation: 'wx.next', payload: [id, 0] });
  const openResult = (expiresAt) => ({ seq: 1, kind: 'open', openId: id, url: 'https://a.weixin.qq.com/scan', expiresAt });
  const wxNextEnvelope = (expiresAt) => ({
    instance: frame.instanceId, document: frame.documentId,
    operationId: wxNextReq.operationId, requestId: wxNextReq.requestId, epoch: wxNextReq.epoch,
    result: openResult(expiresAt),
  });
  assert.equal(validRegionalReply(frame, wxNextReq, { result: openResult(now + 30_000 + 15) }, now), true);
  assert.equal(validRegionalReply(frame, wxNextReq, { result: openResult(now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS + 1) }, now), false);
  assert.equal(validRegionalReply(frame, wxNextReq, { result: openResult(now) }, now), false);
  assert.equal(decodeRegionalResponse(frame, wxNextReq, wxNextEnvelope(now + 30_000 + 15), now).result.expiresAt, now + 30_000);
  assert.throws(() => decodeRegionalResponse(frame, wxNextReq, wxNextEnvelope(now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS + 1), now));
});
