import assert from 'node:assert/strict';
import { get } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createProviderOAuthSessions, type ProviderOAuthPorts } from './providerOAuthSessions.js';

type Registration = Parameters<ProviderOAuthPorts['sender']>[0];
type Ticket = Parameters<ProviderOAuthPorts['track']>[1];
const login = 'maker:provider:oauth:login', cancel = 'maker:provider:oauth:cancel', logout = 'maker:provider:oauth:logout';
const entries = [login, cancel, logout].map((channel): HostIpcEntry => ({
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
}));

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oauth-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  for (const dir of [profile, importSource]) await fs.promises.mkdir(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const state = {
    held: false, active: true, generation: 0, managed: false, allowed: true, changed: false,
    busy: ['task'], confirmed: true, wrongWindow: false, wrongNonce: false, confirmations: 0,
    discards: 0, writes: 0, removes: 0, clears: 0, releases: 0, finalize: 0, opens: 0, requests: 0,
    before: undefined as (() => void | Promise<void>) | undefined,
    onConfirm: undefined as (() => void) | undefined, onReply: undefined as (() => void) | undefined,
    onFetch: undefined as (() => void | Promise<void>) | undefined,
    onClear: undefined as (() => Promise<void>) | undefined, onRemove: undefined as (() => void) | undefined, onProgress: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  db.exec("CREATE TABLE vault(value TEXT); INSERT INTO vault VALUES ('fixture'); CREATE TABLE models(id); INSERT INTO models VALUES (1)");
  const authority = new AbortController();
  const windows: Registration[] = [];
  const unexpected = (): never => assert.fail('Unexpected port');
  const tickets: Ticket[] = [];
  const pushes: { document: string; phase: string; bytes: number }[] = [];
  const callbacks: Promise<number>[] = [];
  const partition = {};
  const clearing = Promise.withResolvers<void>();
  const progress = Promise.withResolvers<void>();
  cleanup.push(() => Promise.allSettled(callbacks));
  const ports: ProviderOAuthPorts = {
    native: { claude: unexpected, xai: unexpected, effect: unexpected, authorized: unexpected },
    accounts: { vault: { execute: unexpected }, quota: { source: unexpected, read: unexpected, bailian: unexpected, qianfan: unexpected } },
    sender(registration) {
      if (!windows.includes(registration)) windows.push(registration);
      return windows.indexOf(registration) + 1;
    },
    current(senderId) {
      const document = windows[senderId - 1];
      return document ? { profile, bindingGeneration: 1, document, partition, senderId, owner: 'A',
        ownerGeneration: owner.ownerGeneration, held: state.held, holdGeneration: state.generation,
        signal: authority.signal, lease: state.changed ? { ...lease } : lease } : null;
    },
    track(registration, ticket) {
      assert.ok(windows.includes(registration));
      tickets.push(ticket);
      return () => { state.releases++; };
    },
    progress(registration, event) {
      pushes.push({ document: registration.document, phase: event.phase, bytes: Buffer.byteLength(JSON.stringify(event)) });
      state.onProgress?.();
      progress.resolve();
      return state.allowed;
    },
    async open(registration, url, scope) {
      assert.equal(registration, scope.document);
      scope.assertCurrent();
      state.opens++;
      const auth = new URL(url);
      const callback = new URL(auth.searchParams.get('redirect_uri')!);
      assert.equal(callback.hostname, '127.0.0.1');
      assert.equal(callback.protocol, 'http:');
      callback.searchParams.set('state', auth.searchParams.get('state')!);
      callback.searchParams.set('code', 'fixture');
      callbacks.push(new Promise<number>((resolve, reject) => {
        get(callback, { agent: false }, r => { r.resume(); r.on('end', () => resolve(r.statusCode!)); }).on('error', reject);
      }));
    },
    async confirm(registration, request) {
      state.confirmations++;
      state.onConfirm?.();
      return { registration: state.wrongWindow ? { ...registration } : registration,
        nonce: state.wrongNonce ? randomUUID() : request.nonce, confirmed: state.confirmed };
    },
    route(_registration, id, method) {
      return {
        name: 'Fixture', get managed() { return state.managed; },
        descriptor: { clientId: 'fixture', tokenUrl: 'https://test.invalid/token', scopes: 'test',
          ...(method === 'device' ? { flow: 'device-code', deviceAuthorizationUrl: 'https://test.invalid/code' }
            : { authorizeUrl: 'https://test.invalid/auth' }) },
        assertCurrent() { assert.equal(id, 'fixture'); },
        busyCodexSessions: () => state.busy,
        async prepare() {
          await state.before?.();
          return { async finalize() { state.finalize++; }, cancel() { state.discards++; } };
        },
        async fetch(url) {
          state.requests++;
          await state.onFetch?.();
          if (String(url).endsWith('/code')) return Response.json({ device_code: 'fixture', user_code: 'test',
            verification_uri: 'https://test.invalid/verify', expires_in: 120 });
          return Response.json({ access_token: 'fixture', expires_in: 120 });
        },
        storage: {
          read: unexpected, readStrict: unexpected,
          write(key, value) {
            assert.equal(key, id);
            state.writes++;
            return db.prepare('UPDATE vault SET value = ?').run(value).changes === 1;
          },
          remove(key) {
            assert.equal(key, id);
            state.removes++;
            db.exec('DELETE FROM vault');
            state.onRemove?.();
            return true;
          },
        },
        async clearModelSources(check) {
          check();
          clearing.resolve();
          await state.onClear?.();
          check();
          state.clears++;
          db.exec('DELETE FROM models');
        },
      };
    },
  };
  const sessions = createProviderOAuthSessions(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries(entries.map(({ channel }) => [channel, async (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const call = sessions.forCall(ctx, document);
      const payload = args[0] as Ticket;
      const result = channel === login ? await call.login('fixture', payload)
        : channel === logout ? await call.logout('fixture', owner) : await call.cancel('fixture', payload);
      state.onReply?.();
      return result;
    }])),
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    sessions.close();
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entries[0]!), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: unexpected,
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: {code: string} } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      document, stop: stream.stop,
      call: (key: string, input: object = {}) => post(key, { documentTicket: opened.result, args: [input] },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === key)!) }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  return { state, db, client, controllers, sessions, authority, tickets, pushes, callbacks, clearing, progress,
    a: await window(), b: await window(), hold() { state.held = true; state.generation++; } };
}

const options = { ownerId: 'original', loginKey: 'key', method: 'browser' };

test('browser waits for the original result and clears model sources once', async t => {
  const f = await fixture(t);
  const reply = await f.a.call(login, options);
  assert.deepEqual(reply.result, { ok: true });
  assert.deepEqual(await Promise.all(f.callbacks), [200]);
  assert.deepEqual(f.pushes.map(p => [p.document, p.phase]), [[f.a.document, 'browser-url']]);
  assert.deepEqual([f.state.opens, f.state.requests, f.state.writes, f.state.clears, f.state.releases], [1, 1, 1, 1, 1]);
  assert.equal((await f.a.call(cancel, f.tickets[0]!)).result, false);
  t.diagnostic('browser bytes=' + f.pushes[0]!.bytes + ' vault bytes=' + dbBytes(f.db));
  const slow = (globalThis as typeof globalThis & { [key: symbol]: { first: number[] } })[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow?.first.some(ms => ms > 0));
    t.diagnostic('slow fs peak ms=' + Math.max(...slow.first));
  }
});

function dbBytes(db: Database.Database) {
  return db.prepare('SELECT length(CAST(value AS BLOB)) FROM vault').pluck().get();
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function startDevice(f: Fixture) {
  const response = f.a.call(login, { ...options, method: 'device' });
  await Promise.race([f.progress.promise, response.then(() => assert.fail('device login finished before progress'))]);
  return { response, ticket: f.tickets[0]! };
}

test('device cancellation requires the same window, key, generation and owner', async t => {
  const f = await fixture(t);
  assert.equal((await f.a.call(cancel)).result, false);
  const { response, ticket } = await startDevice(f);
  assert.deepEqual(f.pushes.map(p => [p.document, p.phase]), [[f.a.document, 'device-code']]);
  t.diagnostic('device bytes=' + f.pushes[0]!.bytes);
  assert.notEqual((await f.b.call(login, options)).status, 200);
  assert.equal((await f.b.call(cancel, ticket)).result, false);
  for (const invalid of [{ loginKey: 'wrong' }, { loginGeneration: 'old' }, { ownerId: 'wrong' }])
    assert.equal((await f.a.call(cancel, { ...ticket, ...invalid })).result, false);
  assert.equal((await f.a.call(cancel, { ...ticket, releaseOwner: true })).result, true);
  assert.notEqual((await response).status, 200);
  assert.equal((await f.a.call(cancel, ticket)).result, false);
  assert.deepEqual([f.state.writes, f.state.releases], [0, 1]);
  assert.deepEqual((await f.b.call(login, options)).result, { ok: true });
});

test('replacement drains previous generation before opening a browser', async t => {
  const f = await fixture(t);
  const { response } = await startDevice(f);
  f.state.before = () => assert.equal(f.state.releases, 1);
  assert.deepEqual((await f.b.call(login, { ...options, ownerId: 'next' })).result, { ok: true });
  assert.notEqual((await response).status, 200);
  assert.deepEqual(f.pushes.map(p => p.document), [f.a.document, f.b.document]);
  assert.deepEqual([f.state.writes, f.state.releases], [1, 2]);
});

test('logout drains login before removing credentials and model sources', async t => {
  const f = await fixture(t);
  const { response } = await startDevice(f);
  f.state.onRemove = () => assert.equal(f.state.releases, 1);
  assert.deepEqual((await f.b.call(logout)).result, { ok: true });
  assert.notEqual((await response).status, 200);
  assert.deepEqual([f.state.confirmations, f.state.removes, f.state.clears, f.state.finalize], [1, 1, 1, 1]);
  assert.equal(dbBytes(f.db), undefined);
  assert.equal(f.db.prepare('SELECT id FROM models').get(), undefined);
});

test('managed providers cannot initiate login or logout', async t => {
  const f = await fixture(t);
  f.state.managed = true;
  for (const key of [login, logout]) assert.notEqual((await f.a.call(key, options)).status, 200);
  assert.deepEqual([f.tickets.length, f.state.opens, f.state.confirmations, f.state.removes], [0, 0, 0, 0]);
});

const changes: Record<string, (f: Fixture) => void> = {
  hold: f => f.hold(),
  cycle: f => { f.state.generation++; },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  lease: f => { f.state.changed = true; },
  database: f => setCurrentDbClient(f.client, 'A'),
  retired: f => f.controllers.retireDocuments(),
  signal: f => f.authority.abort(),
};
for (const [name, change] of Object.entries(changes)) {
  test('no open after ' + name, async t => {
    const f = await fixture(t);
    f.state.before = () => change(f);
    assert.notEqual((await f.a.call(login, options)).status, 200);
    assert.deepEqual([f.pushes.length, f.state.opens, f.state.writes, f.state.clears], [0, 0, 0, 0]);
  });
  test('no logout during confirmation on ' + name, async t => {
    const f = await fixture(t);
    f.state.onConfirm = () => change(f);
    assert.notEqual((await f.a.call(logout)).status, 200);
    assert.deepEqual([f.state.removes, f.state.clears], [0, 0]);
  });
  test('receipt on ' + name, async t => {
    const f = await fixture(t);
    if (name === 'hold') f.state.onRemove = f.hold;
    else f.state.onReply = () => change(f);
    const response = await f.a.call(logout);
    assert.deepEqual([f.state.removes, f.state.clears], [1, 1]);
    if (name === 'hold' || name === 'cycle') assert.deepEqual(response.result, { ok: true });
    else assert.notEqual(response.status, 200);
  });
}

for (const invalid of ['denied', 'window', 'nonce', 'tasks']) {
  test('reject Codex confirmation on ' + invalid, async t => {
    const f = await fixture(t);
    f.state.confirmed = invalid !== 'denied';
    f.state.wrongWindow = invalid === 'window';
    f.state.wrongNonce = invalid === 'nonce';
    if (invalid === 'tasks') f.state.onConfirm = () => f.state.busy.push('new');
    assert.notEqual((await f.a.call(logout)).status, 200);
    assert.deepEqual([f.state.removes, f.state.clears], [0, 0]);
  });
}

test('navigation while awaiting device code prevents progress and persistence', async t => {
  const f = await fixture(t);
  f.state.onFetch = async () => { assert.equal((await f.a.retire()).status, 200); };
  assert.notEqual((await f.a.call(login, { ...options, method: 'device' })).status, 200);
  assert.deepEqual([f.state.requests, f.pushes.length, f.state.writes], [1, 0, 0]);
});

test('retired browser during token exchange cannot persist', async t => {
  const f = await fixture(t);
  f.state.onFetch = () => { setCurrentDbClient(f.client, 'A'); };
  assert.notEqual((await f.a.call(login, options)).status, 200);
  assert.deepEqual([f.state.opens, f.state.writes, f.state.clears], [1, 0, 0]);
});

test('stream teardown cancels device polling', async t => {
  const f = await fixture(t);
  const { response } = await startDevice(f);
  f.a.stop();
  assert.notEqual((await response).status, 200);
  assert.deepEqual([f.state.requests, f.state.writes, f.state.releases], [1, 0, 1]);
});

test('owner release cannot cancel an accepted credential during model cleanup', async t => {
  const f = await fixture(t);
  const barrier = Promise.withResolvers<void>();
  f.state.onClear = () => barrier.promise;
  const loginReply = f.a.call(login, options);
  await Promise.race([f.clearing.promise, loginReply.then(() => assert.fail('returned before cleanup'))]);
  const release = f.a.call(cancel, { ...f.tickets[0], releaseOwner: true });
  try { assert.equal((await release).result, false); }
  finally { barrier.resolve(); }
  assert.deepEqual((await loginReply).result, { ok: true });
  assert.equal(f.state.clears, 1);
});

test('undeliverable progress prevents external open', async t => {
  const f = await fixture(t);
  f.state.allowed = false;
  assert.notEqual((await f.a.call(login, options)).status, 200);
  assert.deepEqual([f.state.opens, f.state.writes, f.state.discards], [0, 0, 1]);
});

test('retirement at progress prevents external open', async t => {
  const f = await fixture(t);
  f.state.onProgress = () => f.controllers.retireDocuments();
  assert.notEqual((await f.a.call(login, options)).status, 200);
  assert.deepEqual([f.state.opens, f.state.writes], [0, 0]);
});
