import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { captureRegionalConnection } from './document-lifetime.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createRegionalClientGate } from '../../../desktop/src/main/im/regionalClientHandoff.ts';

test('native handover keeps the live lock, operation and push audience on the original document', { timeout: 20000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-native-')));
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  fs.mkdirSync(profile, { recursive: true });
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
