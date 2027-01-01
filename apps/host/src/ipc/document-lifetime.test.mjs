import { randomUUID } from 'node:crypto';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import test from 'node:test';
import { createHostServer } from '../server.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostIpcDocumentPolicy, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { getHostDocumentLifetime, captureWritableGrant, capturePickedDirectory, createHostDocumentRegistry } from './document-lifetime.ts';
import { CROSS_PROCESS_CLOCK_SKEW_MS, DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS, PICKER_GRANT_TTL_MS, recordClientDirectorySelection, takeClientDirectorySelections } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';

const writable = 'maker:set-writable-dirs';
const lock = 'maker:input:set-edit-lock';
const owner = { dataOwnerId: 'one', ownerGeneration: 2 };
function fixture(t, liveTime = false) {
  let current = owner;
  let time = Date.now();
  const held = new Set();
  const effects = [];
  let beforeApply = () => {};
  const makeEntry = channel => ({ channel, sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'],
    access: 'write', params: [{ type: 'string' }, { type: 'json' }], result: { type: 'boolean' } });
  const entries = [makeEntry(writable), makeEntry(lock)];
  const route = createHostIpcRoute({ instanceId: 'host', entries, now: () => liveTime ? Date.now() : time, readOwnerStamp: () => current,
    assertWritable() {}, bindings: {
      [lock]: ([id], ctx) => {
        const signal = getHostDocumentLifetime(ctx);
        held.add(id);
        signal.addEventListener('abort', () => held.delete(id), { once: true });
        return true;
      },
      [writable]: async ([id, dirs], ctx) => {
        const grant = captureWritableGrant(ctx, id, { retained: [], workingDir: undefined,
          async apply(next, check) { await beforeApply(); check(); effects.push([...next]); },
          async persist(next, check) { check(); assert.deepEqual(next, dirs); },
          async terminate() { assert.fail('Unexpected termination'); },
        });
        await grant.apply(dirs, () => {});
        await grant.persist(dirs, () => {});
        return true;
      },
    } });
  const call = (document, channel, body, trustedNativeClient = true) => route.handle({
    channel, caller: 'local-api:host', trustedNativeClient, headers: { 'x-cindy-host-instance': 'host',
      'x-cindy-ipc-document': document,
      'x-cindy-ipc-contract': hostIpcFingerprint(makeEntry(channel)) }, body: { owner: current, ...body },
  });
  const control = (doc, operation, extra = {}) => call(doc, DOCUMENT_LIFETIME_CONTROL, { operation, ...extra });
  const scopes = new Set();
  t.after(async () => { for (const doc of scopes) await control(doc, 'retire'); });
  async function open(doc) {
    scopes.add(doc);
    const reply = await control(doc, 'open', { born: time });
    assert.equal(reply.status, 200);
    return reply.body.result;
  }
  return { route, entries, open, control, call, held, effects, now: () => time, advance: ms => { time += ms; },
    switchOwner: stamp => { current = stamp; }, beforeApply: f => { beforeApply = f; },
    use: (doc, ticket, selection, dirs = [selection.root.path], trusted = true) =>
      call(doc, writable, { args: ['task', dirs], documentTicket: ticket, writableSelections: [selection] }, trusted) };
}

async function picked(t, document = 'page') {
  const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'picker-lifetime-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'selected');
  await mkdir(directory);
  const scope = { owner, instance: 'host', sessionId: 'task', document };
  const signal = new AbortController().signal;
  await recordClientDirectorySelection(scope, signal, directory);
  const [selection] = takeClientDirectorySelections(scope, signal, [directory]);
  return { root, directory, selection };
}

test('retirement releases only its own document lock and rejects in-flight registration and renewal', async t => {
  const f = fixture(t);
  const a = await f.open('a'), b = await f.open('b');
  const take = (doc, ticket) => f.call(doc, lock, { args: [doc, true], documentTicket: ticket });
  assert.equal((await take('a', a)).status, 200);
  assert.equal((await take('b', b)).status, 200);
  assert.equal((await f.control('a', 'retire')).status, 200);
  assert.deepEqual([...f.held], ['b']);
  assert.equal((await take('a', a)).status, 403);
  assert.equal((await f.control('a', 'renew', { ticket: a, sent: f.now() })).status, 403);
  f.advance(4 * DOCUMENT_LIFETIME_MS);
  assert.equal((await f.control('a', 'open', { born: f.now() })).status, 403);
  await f.control('late', 'retire');
  assert.equal((await f.control('late', 'open', { born: f.now() })).status, 403);
});

test('expired documents release locks without another request and cannot be renewed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const born = f.now();
  const ticket = await f.open('a');
  await f.call('a', lock, { args: ['task', true], documentTicket: ticket });
  assert.deepEqual([...f.held], ['task']);
  f.advance(DOCUMENT_LIFETIME_MS / 2);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 2);
  assert.equal((await f.control('a', 'renew', { ticket, sent: f.now() })).status, 200);
  f.advance(DOCUMENT_LIFETIME_MS / 2);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 2);
  assert.deepEqual([...f.held], ['task']);
  f.advance(DOCUMENT_LIFETIME_MS / 2);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 2);
  assert.equal(f.held.size, 0);
  assert.equal((await f.control('a', 'renew', { ticket, sent: f.now() })).status, 403);
  assert.equal((await f.control('a', 'open', { born })).status, 403);
});

test('one native selection authorizes exactly one write on its own document, session, instance and owner', async t => {
  const { directory, selection } = await picked(t);
  const f = fixture(t);
  const ticket = await f.open('page'), other = await f.open('other');
  assert.equal((await f.use('other', other, selection)).status, 403);
  f.switchOwner({ ...owner, ownerGeneration: 3 });
  const changed = await f.open('page');
  assert.equal((await f.use('page', changed, selection)).status, 403);
  f.switchOwner(owner);
  for (const bad of [{ ...selection, sessionId: 'other' }, { ...selection, instance: 'other' },
    { ...selection, owner: { dataOwnerId: 'two', ownerGeneration: 2 } }, { ...selection, root: { path: directory } }])
    assert.equal((await f.use('page', ticket, bad)).status, 403);
  assert.equal((await f.use('page', ticket, selection, [directory + 'other'])).status, 403);
  assert.equal((await f.use('page', ticket, selection, [directory], false)).status, 403);
  assert.equal((await f.use('page', ticket, selection)).status, 200);
  assert.equal((await f.use('page', ticket, selection)).status, 403);
  assert.deepEqual(f.effects, [[directory]]);
});

test('relocate picked selection shares the 2048 consumed selection limit of its document', async t => {
  const { directory, selection } = await picked(t, 'relocate-limit');
  const f = fixture(t);
  const registry = createHostDocumentRegistry(f.now);
  const scope = { instance: 'host', document: 'relocate-limit', owner };
  const ticket = registry.control(scope, 'open', f.now(), undefined, undefined);
  t.after(() => registry.control(scope, 'retire', null, null, null));
  const bind = (args, packet, relocate = false, writable = false) => {
    const ctx = { caller: 'local', callerDocument: scope.document, signal: new AbortController().signal, owner };
    registry.bind(ctx, scope, ticket, () => true, writable, args, packet, undefined, relocate);
    return ctx;
  };
  const fresh = expiresAt => ({ ...selection, id: randomUUID(), expiresAt });
  for (let i = 0; i < 2048; i++) {
    const ctx = bind(['task', [directory]], [fresh(f.now() + 1000)], false, true);
    captureWritableGrant(ctx, 'task', { retained: [], workingDir: undefined });
  }
  const relocateArgs = [{ sessionId: 'task', workingDir: directory }];
  assert.throws(() => capturePickedDirectory(bind(relocateArgs, [fresh(f.now() + PICKER_GRANT_TTL_MS)], true), 'task', directory), /PERMISSION_DENIED/);
  f.advance(1001);
  capturePickedDirectory(bind(relocateArgs, [fresh(f.now() + PICKER_GRANT_TTL_MS)], true), 'task', directory).assertCurrent();
});

test('replacement of a selected directory before the final write rejects even a link to the original inode', async t => {
  const { directory, selection } = await picked(t);
  const f = fixture(t);
  const ticket = await f.open('page');
  f.beforeApply(async () => {
    await rename(directory, directory + '-original');
    await symlink(directory + '-original', directory, 'junction');
  });
  const result = await f.use('page', ticket, selection);
  assert.equal(result.status, 403);
  assert.equal(f.effects.length, 0);
});

test('selection expiry and document retirement between capture and application perform zero writes', async t => {
  for (const reason of ['retire', 'expiry']) {
    const { selection } = await picked(t, reason);
    const f = fixture(t);
    const ticket = await f.open(reason);
    if (reason === 'expiry') selection.expiresAt = f.now() + 20;
    let admitted = 0;
    f.beforeApply(async () => {
      admitted++;
      if (reason === 'retire') assert.equal((await f.control(reason, 'retire')).status, 200);
      else f.advance(21);
    });
    assert.equal((await f.use(reason, ticket, selection)).status, 403);
    assert.deepEqual([admitted, f.effects.length], [1, 0]);
  }
});

test('native HTTP forwards the picker proof while browser-origin HTTP cannot submit or retire it', async t => {
  const f = fixture(t, true);
  const server = createHostServer({ instanceId: 'host', token: 'picker-fixture', webAuth: createWebAuth(),
    ipcRoute: f.route, isOwnerReady: () => true, probe: () => ({ runtime: { state: 'ready' } }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const posts = [];
  const retired = Promise.withResolvers();
  const proxy = createHostIpcProxy({ baseUrl, instanceId: 'host', token: 'picker-fixture',
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {}, documentPolicy: createHostIpcDocumentPolicy(f.entries),
    fetch(url, init) {
      if (String(url).endsWith(encodeURIComponent(writable))) posts.push(init);
      const response = fetch(url, init);
      if (JSON.parse(init.body)?.operation === 'retire') response.then(retired.resolve, retired.reject);
      return response;
    } });
  const { directory } = await picked(t);
  const doc = { id: 'http-page', signal: new AbortController().signal };
  await recordClientDirectorySelection({ owner, instance: 'host', document: doc.id, sessionId: 'task' }, doc.signal, directory);
  await proxy.invoke(f.entries[0], ['task', [directory]], doc);
  const spoof = { ...posts[0], headers: { ...posts[0].headers, origin: 'http://localhost' } };
  assert.equal((await fetch(baseUrl + '/api/ipc/' + encodeURIComponent(writable), spoof)).status, 403);
  assert.equal((await fetch(baseUrl + '/api/ipc/' + encodeURIComponent(DOCUMENT_LIFETIME_CONTROL),
    { ...spoof, body: JSON.stringify({ owner, operation: 'retire' }) })).status, 403);
  assert.deepEqual(f.effects, [[directory]]);
  proxy.retireDocument(doc.id);
  assert.equal((await retired.promise).status, 200);
});

test('navigation still retires a Host lock after renewal replies are dropped past the local expiry estimate', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = fixture(t, true);
  let renewDelivered = 0;
  let retireDelivered = 0;
  let openedTicket = '';
  const retired = Promise.withResolvers();
  const proxy = createHostIpcProxy({ baseUrl: 'http://localhost', instanceId: 'host', token: 'picker-fixture',
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
    documentPolicy: createHostIpcDocumentPolicy(f.entries),
    async fetch(url, init) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      if (pathname.endsWith('ipc-manifest')) {
        return Response.json({ protocol: 1, instanceId: 'host',
          entries: f.entries.map(item => ({ channel: item.channel, fingerprint: hostIpcFingerprint(item) })) });
      }
      const channel = pathname.slice(pathname.indexOf('/api/ipc/') + '/api/ipc/'.length);
      const body = JSON.parse(String(init.body));
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const reply = await f.route.handle({
        channel, caller: 'local-api:host', trustedNativeClient: true, headers, body,
      });
      if (channel === DOCUMENT_LIFETIME_CONTROL && body.operation === 'open') openedTicket = reply.body.result;
      if (channel === DOCUMENT_LIFETIME_CONTROL && body.operation === 'renew') {
        renewDelivered += 1;
        throw new Error('dropped renew reply');
      }
      if (channel === DOCUMENT_LIFETIME_CONTROL && body.operation === 'retire') {
        retireDelivered += 1;
        retired.resolve(reply);
      }
      return Response.json(reply.body, { status: reply.status });
    } });
  const doc = { id: 'dropped-renew-page', signal: new AbortController().signal };
  const { directory, selection } = await picked(t, doc.id);
  await proxy.invoke(f.entries[1], ['edit-lock', true], doc);
  assert.equal(f.held.has('edit-lock'), true);
  for (let elapsed = 0; elapsed < DOCUMENT_LIFETIME_MS + 1_000; elapsed += 1_000) {
    t.mock.timers.tick(1_000);
    await new Promise(resolve => queueMicrotask(resolve));
  }
  assert.ok(renewDelivered > 1);
  assert.equal(f.held.has('edit-lock'), true);
  await proxy.invoke(f.entries[1], ['edit-lock-after-drop', true], doc);
  assert.equal(f.held.has('edit-lock-after-drop'), true);
  proxy.retireDocument(doc.id);
  assert.equal((await retired.promise).status, 200);
  assert.equal(retireDelivered, 1);
  assert.equal(f.held.has('edit-lock'), false);
  assert.equal(f.held.has('edit-lock-after-drop'), false);
  const lateWrite = await f.use(doc.id, openedTicket, selection, [directory]);
  assert.equal(lateWrite.status, 403);
  assert.equal(f.effects.length, 0);
});

test('native document tickets, confirmations and queued writes stay on their original stream', { timeout: 15000 }, async t => {
  let active = owner, offset = 0, writes = 0, calls = 0, registrations = 0, pause;
  const controllers = createHostConfirmations({ current: () => true });
  const channel = 'maker:apply-new-maker-worktree-branch-pref';
  const entry = { channel, sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'],
    access: 'write', params: [], result: { type: 'boolean' } };
  const route = createHostIpcRoute({ instanceId: 'host', entries: [entry], readOwnerStamp: () => active, now: () => Date.now() + offset,
    assertWritable() {}, bindings: { async [channel](_, ctx) {
      calls++;
      const scope = controllers.captureDocument(ctx, () => active, { assertCurrent() {} });
      assert.ok(scope);
      assert.equal(controllers.captureDocument(ctx, () => active, { assertCurrent() {} }), null);
      if (pause) {
        pause.entered.resolve(scope.registration);
        await pause.resume.promise;
      } else if (!await controllers.confirmDocument(scope, { ghostId: 'fixture', ghostName: 'test', body: 'OK?', danger: false })) return false;
      scope.assertCurrent();
      writes++;
      return true;
    } } });
  const token = randomUUID(), streams = [], handles = new Map(), frames = [];
  const server = createHostServer({ instanceId: 'host', token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: () => active, isOwnerReady: () => true,
    connectController(caller, send) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument(doc, deliver) {
        registrations++;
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
    }, onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject,
    onEvent({ channel, payload }) {
      if (channel !== 'ghosts:confirm-request') return;
      frames.push([id, payload.streamId, payload.document, payload.ownerStamp]);
      handles.get(payload.document)?.resolve('confirm', payload.requestId, true);
    } });
    streams.push(client);
    await ready.promise;
    return { id, signal, owner: active, instance: 'host', headers, stop: client.stop };
  }
  let a = await subscribe();
  const b = await subscribe();
  assert.equal((await fetch(baseUrl + '/events?protocol=2&confirmations=1', { headers: b.headers })).status, 409);
  let sent, lost = false;
  const retired = Promise.withResolvers();
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId: 'host', modelConnection: () => a,
    readOwner: () => ({ ...active, canEnterApp: true }), applyAuthState() {},
    async fetch(url, init) {
      const response = await fetch(url, init);
      if (url.endsWith(encodeURIComponent(channel))) {
        sent = { url, init };
        if (lost) { await response.text(); throw Error('reply lost'); }
      }
      if (JSON.parse(init.body)?.operation === 'retire') retired.resolve(response.status);
      return response;
    } });
  const invoke = id => proxy.invoke(entry, [], { id, signal: new AbortController().signal });
  assert.equal(await invoke('a'), true);
  assert.deepEqual(frames, [[a.id, a.id, 'a', owner]]);
  const request = sent;
  const replay = (headers, body = {}, target = channel) => fetch(baseUrl + '/api/ipc/' + encodeURIComponent(target), {
    ...request.init, headers: { ...request.init.headers, ...headers }, body: JSON.stringify({ ...JSON.parse(request.init.body), ...body }),
  }).then(r => r.status);
  const foreign = { 'x-cindy-model-connection': b.id };
  const second = await fetch(baseUrl + '/api/ipc/' + encodeURIComponent(DOCUMENT_LIFETIME_CONTROL), {
    ...request.init, headers: { ...request.init.headers, ...foreign, 'x-cindy-ipc-document': 'b' },
    body: JSON.stringify({ owner, operation: 'open', born: Date.now() }),
  });
  assert.equal(second.status, 200);
  const { result: otherTicket } = await second.json();
  assert.equal(typeof otherTicket, 'string');
  assert.equal(await replay({}, { documentTicket: otherTicket }), 403);
  assert.equal(await replay({ ...foreign, 'x-cindy-ipc-document': 'b' }), 403);
  for (const change of [foreign, { 'x-cindy-ipc-document': 'b' }, { cookie: 'present' }, { origin: baseUrl }])
    assert.equal(await replay(change), 403);
  const { documentTicket } = JSON.parse(request.init.body);
  for (const operation of ['renew', 'release', 'retire'])
    assert.equal(await replay(foreign, { operation, ticket: documentTicket, sent: Date.now() }, DOCUMENT_LIFETIME_CONTROL), 403);
  assert.equal(await replay({}, { writableSelections: [] }), 403);
  assert.equal(await replay({}, { documentTicket: randomUUID() }), 403);
  assert.equal(calls, 1);
  assert.equal(frames.length, 1);
  assert.equal(await invoke('a'), true);
  assert.equal(registrations, 1);
  for (const reason of ['navigate', 'expire', 'disconnect', 'switch']) {
    pause = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
    const pending = invoke(reason);
    const registration = await Promise.race([pause.entered.promise, pending]);
    const original = writes;
    if (reason === 'navigate') {
      proxy.retireDocument(reason);
      assert.equal(await retired.promise, 200);
      assert.ok(registration.signal.aborted);
    } else if (reason === 'expire') offset += DOCUMENT_LIFETIME_MS + 1;
    else if (reason === 'disconnect') {
      const closed = Promise.withResolvers();
      registration.signal.addEventListener('abort', closed.resolve, { once: true });
      a.stop();
      await closed.promise;
      a = await subscribe();
    } else {
      active = { dataOwnerId: 'two', ownerGeneration: 3 };
      active = { ...owner, ownerGeneration: 4 };
    }
    pause.resume.resolve();
    await assert.rejects(pending);
    assert.equal(writes, original);
    pause = undefined;
    offset = 0;
    if (reason === 'switch') {
      const prior = { 'x-cindy-model-connection': a.id };
      assert.notEqual(await replay(prior, { owner: active }), 200);
      assert.equal(await replay({ ...prior, 'x-cindy-ipc-document': 'new-owner' },
        { owner: active, operation: 'open', born: Date.now() }, DOCUMENT_LIFETIME_CONTROL), 403);
      a = await subscribe();
    }
    assert.equal(await invoke(reason === 'disconnect' ? reason : randomUUID()), true);
  }
  const before = calls;
  lost = true;
  await assert.rejects(invoke('unknown'), /RESULT_UNKNOWN/);
  assert.equal(calls, before + 1);
});

test('unbound disconnected stream documents do not retain reopen records and reopenable stays bounded', () => {
  let time = 1_700_000_000_000;
  const registry = createHostDocumentRegistry(() => time);
  const uuid7At = (ts, seq) => {
    const hex = ts.toString(16).padStart(12, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(seq).padStart(12, '0')}`;
  };
  const makeStream = (id, boundRole) => {
    const abort = new AbortController();
    const windowAbort = new AbortController();
    return {
      id,
      signal: abort.signal,
      windowSignal: AbortSignal.any([abort.signal, windowAbort.signal]),
      isTransportDisconnectOnly: () => !windowAbort.signal.aborted,
      takeWindowBinding: boundRole ? () => ({ windowRole: boundRole, connectionGeneration: 1 }) : undefined,
      disconnect() { abort.abort(); },
    };
  };

  const leakedCandidate = uuid7At(time, 1);
  const unboundStream1 = makeStream('unbound-1');
  const ticket1 = registry.control(
    { instance: 'host', stream: unboundStream1, document: leakedCandidate, owner },
    'open',
    time,
    undefined,
    undefined,
  );
  assert.equal(typeof ticket1, 'string');
  unboundStream1.disconnect();

  time += 1000;
  for (let i = 0; i < 4097; i += 1) {
    time += 1;
    const doc = uuid7At(time, i + 2);
    const s = makeStream(`retire-${i}`);
    const t = registry.control({ instance: 'host', stream: s, document: doc, owner }, 'open', time, undefined, undefined);
    registry.control({ instance: 'host', stream: s, document: doc, owner }, 'retire', undefined, t, undefined);
  }
  time += 10;

  const unboundStream2 = makeStream('unbound-2');
  assert.throws(
    () => registry.control({ instance: 'host', stream: unboundStream2, document: leakedCandidate, owner }, 'open', time, undefined, undefined),
    /PERMISSION_DENIED/,
  );

  const freshUnbound = uuid7At(time, 9000);
  const freshStream1 = makeStream('fresh-1');
  registry.control({ instance: 'host', stream: freshStream1, document: freshUnbound, owner }, 'open', time, undefined, undefined);
  freshStream1.disconnect();
  const freshStream2 = makeStream('fresh-2');
  const freshReopened = registry.control({ instance: 'host', stream: freshStream2, document: freshUnbound, owner }, 'open', time, undefined, undefined);
  assert.equal(typeof freshReopened, 'string');
  freshStream2.disconnect();

  const boundDocs = [];
  for (let i = 0; i < 4097; i += 1) {
    time += 1;
    const doc = uuid7At(time, 10_000 + i);
    const s = makeStream(`bound-${i}`, 'main');
    registry.control({ instance: 'host', stream: s, document: doc, owner }, 'open', time, undefined, undefined);
    s.disconnect();
    boundDocs.push(doc);
  }
  time += 10;
  const checkStream = makeStream('bound-check', 'main');
  assert.throws(
    () => registry.control({ instance: 'host', stream: checkStream, document: boundDocs[0], owner }, 'open', time, undefined, undefined),
    /PERMISSION_DENIED/,
  );
  const newestTicket = registry.control(
    { instance: 'host', stream: checkStream, document: boundDocs.at(-1), owner },
    'open',
    time,
    undefined,
    undefined,
  );
  assert.equal(typeof newestTicket, 'string');
});

test('connected window lease recovers via reconnect after sleep clock jump or 403 renew while explicit retire stays blocked', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 });
  const boundEntry = {
    channel: 'maker:input:update-text',
    contractVersion: 1,
    access: 'write',
    documentScope: 'connection',
    nativeOnly: true,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'boolean' },
  };
  const createHarness = () => {
    const registry = createHostDocumentRegistry();
    let streamSeq = 0;
    let reconnects = 0;
    let onReconnect;
    let forceRenew403 = false;
    let stream;
    const connect = () => {
      stream?.abort.abort();
      const abort = new AbortController();
      const windowAbort = new AbortController();
      const generation = ++streamSeq;
      stream = {
        id: `stream-${generation}`,
        instance: 'host',
        owner: { ...owner },
        abort,
        signal: abort.signal,
        windowSignal: AbortSignal.any([abort.signal, windowAbort.signal]),
        isTransportDisconnectOnly: () => !windowAbort.signal.aborted,
        takeWindowBinding: () => ({ windowRole: 'main', connectionGeneration: generation }),
      };
    };
    connect();
    const proxy = createHostIpcProxy({
      instanceId: 'host',
      token: 'fixture',
      baseUrl: 'http://127.0.0.1',
      modelConnection: () => stream,
      reconnectModelStream: () => {
        reconnects += 1;
        connect();
        onReconnect?.();
      },
      documentPolicy: createHostIpcDocumentPolicy([boundEntry]),
      readOwner: () => ({ ...owner, canEnterApp: true }),
      applyAuthState() {},
      async fetch(url, init) {
        const pathname = decodeURIComponent(new URL(String(url)).pathname);
        if (pathname.endsWith('ipc-manifest')) {
          return Response.json({
            protocol: 1,
            instanceId: 'host',
            entries: [{ channel: boundEntry.channel, fingerprint: hostIpcFingerprint(boundEntry) }],
          });
        }
        const body = JSON.parse(String(init?.body));
        const documentId = new Headers(init?.headers).get('x-cindy-ipc-document');
        if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL) && body.operation === 'renew' && forceRenew403) {
          return Response.json({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'Expired' } }, { status: 403 });
        }
        const scope = { instance: 'host', stream, document: documentId, owner: body.owner };
        try {
          const result = pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)
            ? registry.control(scope, body.operation, body.born, body.ticket, body.sent)
            : (registry.bind({}, scope, body.documentTicket, () => true, false, []), true);
          return Response.json({ ok: true, result });
        } catch (error) {
          return Response.json({ ok: false, error: { code: error?.code ?? 'PERMISSION_DENIED', message: error?.message ?? 'Denied' } }, { status: 403 });
        }
      },
    });
    const newUuid7 = () => {
      const hex = Date.now().toString(16).padStart(12, '0');
      return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(streamSeq).padStart(12, '0')}`;
    };
    return {
      proxy,
      connect,
      newUuid7,
      reconnectCount: () => reconnects,
      streamId: () => stream.id,
      waitReconnect: () => new Promise(resolve => { onReconnect = resolve; }),
      setForceRenew403: next => { forceRenew403 = next; },
    };
  };

  const h = createHarness();
  const doc = { id: h.newUuid7(), signal: new AbortController().signal };
  assert.equal(await h.proxy.invoke(boundEntry, [], doc), true);
  const firstStream = h.streamId();
  t.mock.timers.setTime(Date.now() + 10 * 60_000);
  await assert.rejects(h.proxy.invoke(boundEntry, [], doc), err => err?.code === 'CONNECTION_CANCELLED');
  assert.equal(h.reconnectCount(), 1);
  assert.notEqual(h.streamId(), firstStream);
  assert.equal(await h.proxy.invoke(boundEntry, [], doc), true);

  h.proxy.retireDocument(doc.id);
  await new Promise(resolve => queueMicrotask(resolve));
  h.connect();
  await assert.rejects(h.proxy.invoke(boundEntry, [], doc), err => err?.code === 'PERMISSION_DENIED');

  const h2 = createHarness();
  const doc2 = { id: h2.newUuid7(), signal: new AbortController().signal };
  assert.equal(await h2.proxy.invoke(boundEntry, [], doc2), true);
  const stream2 = h2.streamId();
  h2.setForceRenew403(true);
  const reconnected = h2.waitReconnect();
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 3);
  await reconnected;
  assert.equal(h2.reconnectCount(), 1);
  assert.notEqual(h2.streamId(), stream2);
  h2.setForceRenew403(false);
  assert.equal(await h2.proxy.invoke(boundEntry, [], doc2), true);
});

test('consumed picker grants stay rejected across document disconnect, multi-reconnect and expiry reopen', async t => {
  let time = Date.now();
  const registry = createHostDocumentRegistry(() => time);
  const uuid7At = (ts, seq) => {
    const hex = ts.toString(16).padStart(12, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(seq).padStart(12, '0')}`;
  };
  const makeStream = (id, boundRole) => {
    const abort = new AbortController();
    const windowAbort = new AbortController();
    return {
      id,
      signal: abort.signal,
      windowSignal: AbortSignal.any([abort.signal, windowAbort.signal]),
      isTransportDisconnectOnly: () => !windowAbort.signal.aborted,
      takeWindowBinding: boundRole ? () => ({ windowRole: boundRole, connectionGeneration: 1 }) : undefined,
      disconnect() { abort.abort(); },
    };
  };

  const doc = uuid7At(time, 1);
  const { directory, selection: baseSelection } = await picked(t, doc);
  const makeSelection = (documentId, expiresAt) => ({
    ...baseSelection,
    document: documentId,
    id: randomUUID(),
    expiresAt,
  });
  const bindGrant = (stream, documentId, ticket, args, packet, writableFlag, relocateFlag) => {
    const ctx = { caller: 'local', callerDocument: documentId, signal: new AbortController().signal, owner };
    registry.bind(ctx, { instance: 'host', stream, document: documentId, owner }, ticket, () => true, writableFlag, args, packet, undefined, relocateFlag);
    return ctx;
  };

  const s1 = makeStream('s1', 'main');
  const t1 = registry.control({ instance: 'host', stream: s1, document: doc, owner }, 'open', time, undefined, undefined);
  const writeSelection1 = makeSelection(doc, time + PICKER_GRANT_TTL_MS);
  const relocateSelection1 = makeSelection(doc, time + PICKER_GRANT_TTL_MS);
  captureWritableGrant(
    bindGrant(s1, doc, t1, ['task', [directory]], [writeSelection1], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ).assertCurrent();
  capturePickedDirectory(
    bindGrant(s1, doc, t1, [{ sessionId: 'task', workingDir: directory }], [relocateSelection1], false, true),
    'task',
    directory,
  ).assertCurrent();

  s1.disconnect();
  time += 1000;
  const s2 = makeStream('s2', 'main');
  const t2 = registry.control({ instance: 'host', stream: s2, document: doc, owner }, 'open', time, undefined, undefined);
  assert.notEqual(t2, t1);
  assert.throws(() => captureWritableGrant(
    bindGrant(s2, doc, t2, ['task', [directory]], [writeSelection1], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ), /PERMISSION_DENIED/);
  assert.throws(() => capturePickedDirectory(
    bindGrant(s2, doc, t2, [{ sessionId: 'task', workingDir: directory }], [relocateSelection1], false, true),
    'task',
    directory,
  ), /PERMISSION_DENIED/);

  const writeSelection2 = makeSelection(doc, time + PICKER_GRANT_TTL_MS);
  captureWritableGrant(
    bindGrant(s2, doc, t2, ['task', [directory]], [writeSelection2], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ).assertCurrent();

  s2.disconnect();
  time += 1000;
  const s3 = makeStream('s3', 'main');
  const t3 = registry.control({ instance: 'host', stream: s3, document: doc, owner }, 'open', time, undefined, undefined);
  assert.throws(() => captureWritableGrant(
    bindGrant(s3, doc, t3, ['task', [directory]], [writeSelection1], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ), /PERMISSION_DENIED/);
  assert.throws(() => captureWritableGrant(
    bindGrant(s3, doc, t3, ['task', [directory]], [writeSelection2], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ), /PERMISSION_DENIED/);

  time += DOCUMENT_LIFETIME_MS + 1;
  const s4 = makeStream('s4', 'main');
  const t4 = registry.control({ instance: 'host', stream: s4, document: doc, owner }, 'open', time, undefined, undefined);
  assert.throws(() => captureWritableGrant(
    bindGrant(s4, doc, t4, ['task', [directory]], [writeSelection2], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ), /PERMISSION_DENIED/);
  s4.disconnect();

  const unboundDoc = uuid7At(time, 2);
  const u1 = makeStream('u1');
  const ut1 = registry.control({ instance: 'host', stream: u1, document: unboundDoc, owner }, 'open', time, undefined, undefined);
  const unboundSelection = makeSelection(unboundDoc, time + PICKER_GRANT_TTL_MS);
  captureWritableGrant(
    bindGrant(u1, unboundDoc, ut1, ['task', [directory]], [unboundSelection], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ).assertCurrent();
  u1.disconnect();
  const u2 = makeStream('u2');
  const ut2 = registry.control({ instance: 'host', stream: u2, document: unboundDoc, owner }, 'open', time, undefined, undefined);
  assert.throws(() => captureWritableGrant(
    bindGrant(u2, unboundDoc, ut2, ['task', [directory]], [unboundSelection], true, false),
    'task',
    { retained: [], workingDir: undefined },
  ), /PERMISSION_DENIED/);
  u2.disconnect();
});

test('document open, renew and directory picker grants tolerate 15ms forward clock skew without extending expiry, reject skew beyond 2s, and block replay across the skewed window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { directory, selection } = await picked(t);
  const f = fixture(t);

  assert.equal((await f.control('too-far', 'open', { born: f.now() + CROSS_PROCESS_CLOCK_SKEW_MS + 1 })).status, 403);
  assert.equal((await f.control('expired', 'open', { born: f.now() - DOCUMENT_LIFETIME_MS })).status, 403);

  const openSkewed = await f.control('skew-open', 'open', { born: f.now() + 15 });
  assert.equal(openSkewed.status, 200);
  await f.call('skew-open', lock, { args: ['open-lock', true], documentTicket: openSkewed.body.result });
  assert.deepEqual([...f.held], ['open-lock']);
  f.advance(DOCUMENT_LIFETIME_MS);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS);
  assert.equal(f.held.size, 0);

  const renewDoc = await f.open('skew-renew');
  await f.call('skew-renew', lock, { args: ['renew-lock', true], documentTicket: renewDoc });
  assert.equal((await f.control('skew-renew', 'renew', { ticket: renewDoc, sent: f.now() + CROSS_PROCESS_CLOCK_SKEW_MS + 1 })).status, 403);
  assert.equal((await f.control('skew-renew', 'renew', { ticket: renewDoc, sent: f.now() - DOCUMENT_LIFETIME_MS })).status, 403);
  f.advance(DOCUMENT_LIFETIME_MS / 2);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 2);
  assert.equal((await f.control('skew-renew', 'renew', { ticket: renewDoc, sent: f.now() + 15 })).status, 200);
  f.advance(DOCUMENT_LIFETIME_MS);
  t.mock.timers.tick(DOCUMENT_LIFETIME_MS);
  assert.equal(f.held.size, 0);

  const pickDoc = await f.open('page');
  const makePick = (expiresAt, id = randomUUID(), doc = 'page') => ({ ...selection, id, document: doc, expiresAt });
  assert.equal((await f.use('page', pickDoc, makePick(f.now() + PICKER_GRANT_TTL_MS + CROSS_PROCESS_CLOCK_SKEW_MS + 1))).status, 403);
  assert.equal((await f.use('page', pickDoc, makePick(f.now()))).status, 403);

  const acceptedPick = makePick(f.now() + PICKER_GRANT_TTL_MS + 15);
  assert.equal((await f.use('page', pickDoc, acceptedPick)).status, 200);
  assert.deepEqual(f.effects, [[directory]]);

  const renewAcrossPickerTtl = async (doc, ticket) => {
    for (let step = 0; step < 5; step++) {
      f.advance(DOCUMENT_LIFETIME_MS / 2);
      t.mock.timers.tick(DOCUMENT_LIFETIME_MS / 2);
      assert.equal((await f.control(doc, 'renew', { ticket, sent: f.now() })).status, 200);
    }
  };
  f.beforeApply(() => renewAcrossPickerTtl('page', pickDoc));
  const clampedPick = makePick(f.now() + PICKER_GRANT_TTL_MS + 15);
  assert.equal((await f.use('page', pickDoc, clampedPick)).status, 403);
  f.beforeApply(() => {});

  const replayDoc = await f.open('replay-page');
  const replayPick = makePick(f.now() + PICKER_GRANT_TTL_MS + 1_500, randomUUID(), 'replay-page');
  assert.equal((await f.use('replay-page', replayDoc, replayPick)).status, 200);
  await renewAcrossPickerTtl('replay-page', replayDoc);
  f.advance(500);
  assert.equal((await f.use('replay-page', replayDoc, replayPick)).status, 403);
});
