import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { getHostDocumentLifetime } from './document-lifetime.ts';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';

const owner = { dataOwnerId: 'one', ownerGeneration: 2 };
const contract = (channel, documentScope, ipcKind) => ({
  channel, sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write',
  ...(ipcKind ? { ipcKind } : {}), ...(documentScope ? { documentScope } : {}),
  params: [{ type: 'string' }], result: ipcKind === 'event' ? { type: 'void' } : { type: 'boolean' },
});
const fixtures = {
  connectionInvoke: contract('wave4-fixture:connection-invoke', 'connection'),
  connectionEvent: contract('wave4-fixture:connection-event', 'connection', 'event'),
  lifetimeInvoke: contract('wave4-fixture:lifetime-invoke', 'lifetime'),
  lifetimeEvent: contract('wave4-fixture:lifetime-event', 'lifetime', 'event'),
  plainInvoke: contract('wave4-fixture:plain-invoke'),
  plainEvent: contract('wave4-fixture:plain-event', undefined, 'event'),
};
const entries = Object.values(fixtures);
const isEvent = entry => entry.ipcKind === 'event';

class FakeSender extends EventEmitter {
  navigate() {
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    this.emit('did-navigate');
  }
}

async function setup(t, extraBindings = {}) {
  const registered = [...entries, ...Object.keys(extraBindings).map(channel => findHostIpcEntry(channel))];
  let active = owner;
  const writes = [], seen = [], settled = new Map();
  let gate;
  const finished = key => {
    if (!settled.has(key)) settled.set(key, Promise.withResolvers());
    return settled.get(key);
  };
  const pause = async signal => {
    if (!gate) return;
    const current = gate;
    gate = undefined;
    current.entered.resolve(signal);
    await current.resume.promise;
  };
  const controllers = createHostConfirmations({ current: () => true });
  const lease = { assertCurrent() {} };
  const bindings = {};
  for (const entry of entries) {
    const reply = isEvent(entry) ? undefined : true;
    bindings[entry.channel] = async ([value], ctx) => {
      try {
        if (entry.documentScope === 'connection') {
          const scope = controllers.captureDocument(ctx, () => active, lease);
          const again = scope && controllers.captureDocument(ctx, () => active, lease);
          seen.push({ channel: entry.channel, value, callerDocument: ctx.callerDocument, document: scope?.registration.document, duplicate: again });
          if (!scope) throw Error('document scope missing');
          await pause(scope.registration.signal);
          scope.assertCurrent();
          writes.push([entry.channel, value, scope.registration.document]);
          return reply;
        }
        if (entry.documentScope === 'lifetime') {
          const signal = getHostDocumentLifetime(ctx);
          seen.push({ channel: entry.channel, value, callerDocument: ctx.callerDocument });
          await pause(signal);
          getHostDocumentLifetime(ctx);
          writes.push([entry.channel, value, ctx.callerDocument]);
          return reply;
        }
        let lifetime = 'none';
        try { getHostDocumentLifetime(ctx); lifetime = 'bound'; } catch {}
        const scope = controllers.captureDocument(ctx, () => active, lease);
        seen.push({ channel: entry.channel, value, callerDocument: ctx.callerDocument ?? null, lifetime, scope });
        writes.push([entry.channel, value, ctx.callerDocument ?? null]);
        return reply;
      } finally { finished(entry.channel + ':' + value).resolve(); }
    };
  }
  const route = createHostIpcRoute({ instanceId: 'host', entries: registered, readOwnerStamp: () => active, assertWritable() {},
    bindings: { ...bindings, ...extraBindings } });
  const token = randomUUID(), streams = [], handles = new Map();
  const server = createHostServer({ instanceId: 'host', token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: () => active, isOwnerReady: () => true,
    connectController(caller, send) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument(doc, deliver) {
        const handle = disconnect.registerDocument(doc, active, deliver);
        handles.set(doc, handle);
        return handle;
      } });
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const stream of streams) stream.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  async function subscribe() {
    const id = randomUUID(), ready = Promise.withResolvers();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': active.dataOwnerId, 'x-cindy-host-owner-generation': String(active.ownerGeneration) };
    let signal;
    const client = startHostEventStream({ confirmations: true, open(query, s) {
      signal = s;
      return fetch(baseUrl + '/events' + query, { headers, signal });
    }, onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    streams.push(client);
    await ready.promise;
    return { id, signal, owner: active, instance: 'host', stop: client.stop };
  }
  const connection = { current: await subscribe() };
  const sent = new Map(), controls = [];
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId: 'host', documentPolicy: route.documentPolicy,
    modelConnection: () => connection.current, readOwner: () => ({ ...active, canEnterApp: true }), applyAuthState() {},
    fetch(url, init) {
      const channel = decodeURIComponent(new URL(String(url)).pathname.split('/api/ipc/')[1] ?? '');
      if (channel === DOCUMENT_LIFETIME_CONTROL) controls.push(JSON.parse(String(init.body)).operation);
      else if (channel) sent.set(channel, { url: String(url), init });
      return fetch(url, init);
    } });
  const handlers = new Map(), listeners = new Map();
  const ipcMain = {
    removeHandler() {}, removeAllListeners() {},
    handle(channel, listener) { handlers.set(channel, listener); },
    on(channel, listener) { listeners.set(channel, listener); },
  };
  const admit = { 'trusted-app-renderer': () => {}, 'trusted-main-shell-renderer': () => {}, 'trusted-main-window-main-frame': () => {} };
  assert.deepEqual(registerHostIpcProxies({ ipcMain, proxy, admit, entries: registered }).sort(), registered.map(entry => entry.channel).sort());
  const send = (sender, entry, value, ...args) => {
    if (!isEvent(entry)) return handlers.get(entry.channel)({ sender }, value, ...args);
    listeners.get(entry.channel)({ sender }, value);
    return finished(entry.channel + ':' + value).promise;
  };
  const replay = (channel, headers = {}, body = {}) => {
    const request = sent.get(channel);
    return fetch(request.url, { ...request.init, headers: { ...request.init.headers, ...headers },
      body: JSON.stringify({ ...JSON.parse(request.init.body), ...body }) }).then(response => response.status);
  };
  const forge = (entry, document, extra = {}) => fetch(baseUrl + '/api/ipc/' + encodeURIComponent(entry.channel), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host',
      'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'x-cindy-ipc-document': document,
      'x-cindy-model-connection': connection.current.id, ...extra.headers },
    body: JSON.stringify({ owner: active, args: ['forged'], ...extra.body }),
  }).then(response => response.status);
  return {
    route, proxy, writes, seen, controls, connection, send, replay, forge, subscribe, baseUrl,
    sentBody: channel => JSON.parse(String(sent.get(channel).init.body)),
    owner: () => active,
    switchOwner(next) { active = next; },
    hold() { gate = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }; return gate; },
  };
}

test('declared connection invoke and event contracts bind to their own window document and native stream', { timeout: 20000 }, async t => {
  const f = await setup(t);
  assert.equal(f.route.documentPolicy.documentScope(fixtures.connectionEvent.channel), 'connection');
  assert.equal(f.route.documentPolicy.documentScope(fixtures.lifetimeEvent.channel), 'lifetime');
  assert.equal(f.route.documentPolicy.documentScope(fixtures.plainEvent.channel), null);
  const first = new FakeSender(), second = new FakeSender();
  assert.equal(await f.send(first, fixtures.connectionInvoke, 'first'), true);
  assert.equal(await f.send(second, fixtures.connectionInvoke, 'second'), true);
  await f.send(first, fixtures.connectionEvent, 'first-event');
  const [one, two, event] = f.seen;
  assert.notEqual(one.document, two.document);
  assert.equal(event.document, one.document);
  for (const row of f.seen) {
    assert.equal(row.callerDocument, row.document);
    assert.equal(row.duplicate, null);
  }
  assert.deepEqual(f.writes.map(([, value]) => value), ['first', 'second', 'first-event']);
  const stream = f.connection.current;
  const live = f.route.authenticatedDocument(stream.id, one.document, f.owner());
  assert.deepEqual(Object.keys(live).sort(), ['assertCurrent', 'id', 'signal']);
  assert.equal(live.id, one.document);
  assert.equal(live.signal.aborted, false);
  live.assertCurrent();
  const other = await f.subscribe();
  for (const [streamId, document, stamp] of [
    [stream.id, 'forged-document', f.owner()], [other.id, one.document, f.owner()],
    [stream.id, one.document, { ...f.owner(), ownerGeneration: 3 }], [stream.id, one.document, { dataOwnerId: 'two', ownerGeneration: 2 }],
    ['', one.document, f.owner()], [stream.id, one.document, null],
  ]) assert.equal(f.route.authenticatedDocument(streamId, document, stamp), null);
  const calls = f.seen.length;
  assert.equal(typeof f.sentBody(fixtures.connectionInvoke.channel).documentTicket, 'string');
  assert.equal(typeof f.sentBody(fixtures.connectionEvent.channel).documentTicket, 'string');
  const channel = fixtures.connectionInvoke.channel;
  assert.equal(await f.replay(channel, { 'x-cindy-ipc-document': one.document }), 403);
  assert.equal(await f.replay(channel, { 'x-cindy-model-connection': other.id }), 403);
  assert.equal(await f.replay(channel, { origin: f.baseUrl }), 403);
  assert.equal(await f.replay(channel, { cookie: 'present' }), 403);
  assert.equal(await f.replay(channel, {}, { documentTicket: randomUUID() }), 403);
  for (const entry of [fixtures.connectionInvoke, fixtures.connectionEvent]) {
    assert.equal(await f.forge(entry, 'forged-document'), 403);
    assert.equal(await f.forge(entry, one.document), 403);
    assert.equal(await f.forge(entry, one.document, { body: { documentTicket: randomUUID() } }), 403);
    assert.equal(await f.forge(entry, one.document, { headers: { origin: f.baseUrl } }), 403);
  }
  assert.equal(f.seen.length, calls);
  assert.equal(f.writes.length, 3);
});

test('navigation and account switches stop paused declared invoke and event writes', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const declared = [fixtures.connectionInvoke, fixtures.connectionEvent, fixtures.lifetimeInvoke, fixtures.lifetimeEvent];
  let generation = owner.ownerGeneration;
  for (const reason of ['navigate', 'switch']) {
    for (const entry of declared) {
      const sender = new FakeSender();
      const label = reason + ':' + entry.channel;
      const gate = f.hold();
      const pending = Promise.resolve(f.send(sender, entry, label)).then(() => 'resolved', () => 'rejected');
      const signal = await gate.entered.promise;
      const document = f.seen.at(-1).callerDocument;
      const authenticated = entry.documentScope === 'connection'
        ? f.route.authenticatedDocument(f.connection.current.id, document, f.owner()) : null;
      assert.equal(authenticated === null, entry.documentScope !== 'connection');
      const writes = f.writes.length;
      const aborted = new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }));
      if (reason === 'navigate') {
        sender.navigate();
        await aborted;
      } else {
        generation += 1;
        f.switchOwner({ ...owner, ownerGeneration: generation });
      }
      gate.resume.resolve();
      assert.equal(await pending, isEvent(entry) ? 'resolved' : 'rejected');
      assert.equal(f.writes.length, writes);
      if (authenticated) {
        assert.throws(() => authenticated.assertCurrent());
        assert.equal(f.route.authenticatedDocument(f.connection.current.id, document, f.owner()), null);
      }
      if (reason === 'switch') f.connection.current = await f.subscribe();
      const fresh = new FakeSender();
      assert.equal(await f.send(fresh, entry, label + ':after'), isEvent(entry) ? undefined : true);
      assert.equal(f.writes.at(-1)[1], label + ':after');
    }
  }
  for (const entry of [fixtures.lifetimeInvoke, fixtures.lifetimeEvent]) {
    assert.equal(await f.forge(entry, 'forged-document'), 403);
    assert.equal(await f.forge(entry, 'forged-document', { headers: { origin: f.baseUrl } }), 403);
    assert.equal(await f.replay(entry.channel, { origin: f.baseUrl }, { owner: f.owner() }), 403);
    assert.equal(await f.replay(entry.channel, {}, { owner: f.owner(), documentTicket: randomUUID() }), 403);
  }
});

test('contracts without a document scope keep their previous route behaviour and open no document', { timeout: 20000 }, async t => {
  const f = await setup(t);
  const sender = new FakeSender();
  assert.equal(await f.send(sender, fixtures.plainInvoke, 'plain'), true);
  await f.send(sender, fixtures.plainEvent, 'plain-event');
  assert.deepEqual(f.controls, []);
  for (const value of ['plain', 'plain-event']) {
    const row = f.seen.find(item => item.value === value);
    assert.equal(row.lifetime, 'none');
    assert.equal(row.scope, null);
    assert.equal(typeof row.callerDocument, 'string');
  }
  for (const entry of [fixtures.plainInvoke, fixtures.plainEvent]) assert.equal('documentTicket' in f.sentBody(entry.channel), false);
  assert.equal(await f.forge(fixtures.plainInvoke, 'forged-document'), 200);
  const forged = f.seen.at(-1);
  assert.deepEqual([forged.callerDocument, forged.lifetime, forged.scope], ['forged-document', 'none', null]);
  assert.equal(await f.forge(fixtures.plainInvoke, 'forged-document', { headers: { origin: f.baseUrl } }), 403);
  assert.equal(f.route.authenticatedDocument(f.connection.current.id, forged.callerDocument, f.owner()), null);
  assert.deepEqual(f.controls, []);
});

test('provider refresh saves share the discovery window while manual saves need no live stream', { timeout: 20000 }, async t => {
  const discovery = findHostIpcEntry('maker:provider:models-fetch');
  const update = findHostIpcEntry('maker:provider:custom:update');
  let discoveryLifetime;
  const f = await setup(t, {
    [discovery.channel]: (_, ctx) => {
      discoveryLifetime = getHostDocumentLifetime(ctx);
      return { ok: true, models: [], listingReceipt: 'fixture-receipt' };
    },
    [update.channel]: ([, , options], ctx) => {
      if (options?.listingReceipts?.codex) assert.equal(getHostDocumentLifetime(ctx), discoveryLifetime);
      return { ok: true };
    },
  });
  const sender = new FakeSender();
  const fetched = await f.send(sender, discovery, { agent: 'codex', authMethod: 'none', baseUrl: 'http://localhost' });
  assert.deepEqual(await f.send(sender, update, { name: 'Fixture' }, {}, { listingReceipts: { codex: fetched.listingReceipt } }),
    { ok: true });
  assert.equal(f.sentBody(update.channel).documentTicket, f.sentBody(discovery.channel).documentTicket);
  f.connection.current.stop();
  f.connection.current = undefined;
  for (const args of [[], [{}, { listingReceipts: {} }]]) {
    assert.deepEqual(await f.send(sender, update, { name: 'Renamed' }, ...args), { ok: true });
    assert.equal('documentTicket' in f.sentBody(update.channel), false);
  }
});
