import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Server } from 'node:net';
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
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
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
import { createNativeOAuthSessions, type NativeOAuthPorts } from './nativeOAuthSessions.js';

type Registration = Parameters<NativeOAuthPorts['sender']>[0];
const entries = ['claudeLogin', 'claudeCancel', 'claudeLogout', 'xaiLogin', 'xaiCancel', 'xaiLogout'].map((channel): HostIpcEntry => ({
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
}));

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(fs.realpathSync.native(os.tmpdir()), 'oauth-')));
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
    remote: false, held: false, active: true, generation: 0, partition: {}, binding: 1, changed: false, sends: true, failRemove: false,
    onReply: undefined as (() => void) | undefined, before: undefined as (() => void) | undefined,
    committed: undefined as (() => void) | undefined, pause: false, requests: 0, cli: 0, writes: 0,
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
  db.exec('CREATE TABLE bindings(provider TEXT PRIMARY KEY)');
  const bound = (p: string) => !!db.prepare('SELECT 1 FROM bindings WHERE provider=?').get(p);
  function mutate(p: string, bind: boolean) {
    db.prepare(bind ? 'INSERT INTO bindings VALUES (?)' : 'DELETE FROM bindings WHERE provider=?').run(p);
    state.writes++;
    state.committed?.();
  }
  const mock = createServer((request, response) => {
    state.requests++;
    request.resume();
    const issuer = 'https://auth.x.ai';
    response.end(JSON.stringify(request.url === '/device'
      ? { device_code: 'local', user_code: 'CODE', verification_uri: issuer + '/verify', expires_in: 60, interval: 5 }
      : request.url === '/token' ? { access_token: 'local', expires_in: 3600 }
      : { authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', device_authorization_endpoint: issuer + '/device' }));
  });
  await once(mock.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(() => { mock.closeAllConnections(); mock.close(); });
  const endpoint = mock.address();
  assert.ok(endpoint && typeof endpoint !== 'string');
  const authority = new AbortController(), windows: Registration[] = [];
  const unexpected = (): never => assert.fail('Unexpected port');
  const effects: string[] = [], progress: string[] = [];
  const started = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  function push(document: Registration, phase: string) {
    ready[progress.length]?.resolve();
    progress.push(document.document + '/' + phase);
  }
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const sessions = createNativeOAuthSessions({
    captureDocument: ctx => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent }),
    accounts: { vault: { execute: unexpected }, quota: { source: unexpected, read: unexpected, bailian: unexpected, qianfan: unexpected } },
    sender(registration) {
      if (!windows.includes(registration)) windows.push(registration);
      return windows.indexOf(registration) + 1;
    },
    current(senderId) {
      const document = windows[senderId - 1];
      return document ? { profile, bindingGeneration: state.binding, document, partition: state.partition, senderId, owner: 'A',
        ownerGeneration: owner.ownerGeneration, held: state.held, holdGeneration: state.generation,
        signal: authority.signal, lease: state.changed ? { ...lease } : lease } : null;
    },
    claude: () => ({ configDir: dir, cli: {
      async runClaudeCliLogin(signal, config, options) {
        assert.equal(config, dir);
        started[state.cli++]?.resolve(signal);
        if (state.pause) await once(signal, 'abort');
        options?.assertCurrent?.();
        return { ok: true, status: { loggedIn: true } };
      },
    } }),
    xai: () => {
      state.before?.();
      return {
        outboundFetch: (url, init) => fetch('http://127.0.0.1:' + endpoint.port + new URL(String(url)).pathname, init),
        genericOAuthSecretIo: { read: unexpected, readStrict: unexpected, write: unexpected, remove: unexpected },
        getProviderSecretStore: () => ({
          get: () => null,
          set() { mutate('xai', true); return true; },
          remove() {
            if (state.failRemove) return { success: false };
            mutate('xai', false);
            return { success: true };
          },
        }),
      };
    },
    async open(document, url) {
      assert.equal(new URL(url).pathname, '/authorize');
      push(document, 'browser');
    },
    deviceCode(document, code) { push(document, code.userCode); return state.sends; },
    authorized: (_, p) => bound(p),
    effect(scope, p, effect, context) {
      context.assertCurrent();
      effects.push(effect);
      if (effect === 'resetCooldown' || effect === 'detachPool') state.before?.();
      if (effect === 'bind' || effect === 'unbind') mutate(p, effect === 'bind');
    },
  });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries(entries.map(({ channel }) => [channel, async (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
      const { value } = args[0] as { value?: 'device' | 'browser' };
      const action = channel as Exclude<keyof typeof sessions, 'close'>;
      const invoke = async () => action === 'xaiCancel' ? sessions.xaiCancel(ctx) : sessions[action](ctx, value);
      const result = await (state.remote ? runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel }, invoke) : invoke());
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
      call: (key: string, value?: unknown) => post(key, { documentTicket: opened.result, args: [{ value }] },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === key)!) }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  const hold = () => { state.held = true; state.generation++; };
  return { state, authority, ready, progress, started, effects, bound, mutate, hold, sessions, controllers,
    swap: () => setCurrentDbClient(client, 'A'), release: occupancy.release, profile,
    a: await window(), b: await window() };
}

test('Claude binds once and returns a plain result before logout', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.a.call('claudeLogin')).result, { ok: true, authorized: true });
  assert.deepEqual(f.effects, ['resetCooldown', 'bind', 'attachPool', 'probe', 'broadcast', 'syncUsage']);
  assert.equal((await f.a.call('claudeCancel')).result, false);
  assert.deepEqual((await f.a.call('claudeLogout', 'A')).result, { authorized: false });
  assert.equal(f.state.writes, 2);
});

test('Claude cancellation is private and matches the supplied key', async t => {
  const f = await fixture(t);
  f.state.pause = true;
  const result = f.a.call('claudeLogin', 'first');
  const signal = await f.started[0]!.promise;
  assert.equal((await f.b.call('claudeCancel', 'first')).result, false);
  assert.equal((await f.a.call('claudeCancel', 'other')).result, false);
  assert.equal(signal.aborted, false);
  assert.equal((await f.a.call('claudeCancel', 'first')).result, true);
  assert.notEqual((await result).status, 200);
  assert.equal(signal.aborted, true);
  assert.equal(f.state.writes, 0);
});

for (const same of [true, false]) {
  test('Claude replacement keeps its private ticket, same window ' + same, async t => {
    const f = await fixture(t);
    f.state.pause = true;
    const next = same ? f.a : f.b;
    const previous = f.a.call('claudeLogin', 'key');
    const old = await f.started[0]!.promise;
    const pending = next.call('claudeLogin', 'key');
    const signal = await f.started[1]!.promise;
    assert.equal(old.aborted, true);
    assert.notEqual((await previous).status, 200);
    if (!same) assert.equal((await f.a.call('claudeCancel')).result, false);
    assert.equal(signal.aborted, false);
    assert.equal((await next.call('claudeCancel')).result, true);
    assert.notEqual((await pending).status, 200);
  });
}

test('xAI method must be a supported literal before dispatch', async t => {
  const f = await fixture(t);
  for (const invalid of [null, 'cli', 1, {}]) {
    assert.equal((await f.a.call('xaiLogin', invalid)).error?.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.state.requests, 0);
});

test('xAI routes browser and device progress to their issuing windows only', async t => {
  const f = await fixture(t);
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function(this: Server, ...args: unknown[]) {
    if (args[0] === 56121) args[0] = 0;
    return Reflect.apply(listen, this, args);
  });
  assert.equal((await f.a.call('claudeCancel')).result, false);
  const first = f.b.call('xaiLogin', 'browser');
  await f.ready[0]!.promise;
  assert.deepEqual(f.progress, [f.b.document + '/browser']);
  assert.equal((await f.a.call('xaiCancel')).result, false);
  const second = f.a.call('xaiLogin', 'device');
  await f.ready[1]!.promise;
  assert.notEqual((await first).status, 200);
  assert.deepEqual(f.progress, [f.b.document + '/browser', f.a.document + '/CODE']);
  assert.equal((await f.b.call('xaiCancel')).result, false);
  assert.equal((await f.a.call('xaiCancel')).result, true);
  assert.notEqual((await second).status, 200);
  assert.equal(f.state.writes, 0);
});

test('xAI device binds once across hold and logs out under its original owner', async t => {
  const f = await fixture(t);
  f.state.committed = f.hold;
  const response = await f.b.call('xaiLogin', 'device');
  assert.deepEqual(response.result, { ok: true, authorized: true });
  assert.deepEqual(f.progress, [f.b.document + '/CODE']);
  assert.equal(f.state.requests, 3);
  assert.equal(f.state.writes, 1);
  assert.equal(f.effects.at(-1), 'refreshModels');
  f.state.held = false;
  assert.deepEqual((await f.b.call('xaiLogout', 'A')).result, { authorized: false });
  assert.equal(f.state.writes, 2);
  assert.equal(f.effects.at(-1), 'broadcast');
});

test('xAI refuses undeliverable device codes and failed storage removal', async t => {
  const f = await fixture(t);
  f.state.sends = false;
  assert.deepEqual((await f.a.call('xaiLogin', 'device')).result, { ok: false, authorized: false });
  assert.equal(f.state.requests, 2);
  f.state.failRemove = true;
  assert.notEqual((await f.a.call('xaiLogout')).status, 200);
  assert.equal(f.state.writes, 0);
});

for (const family of ['claude', 'xai']) {
  test(family + ' logout rejects a foreign owner', async t => {
    const f = await fixture(t);
    f.mutate(family, true);
    assert.notEqual((await f.a.call(family + 'Logout', 'B')).status, 200);
    assert.ok(f.bound(family));
    assert.deepEqual(f.effects, []);
    assert.equal(f.state.writes, 1);
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function changes(f: Fixture) {
  return {
    hold: f.hold, resumed() { f.hold(); f.state.held = false; },
    partition() { f.state.partition = {}; }, binding() { f.state.binding++; },
    authority: () => f.authority.abort(), lease: f.release, replaced() { f.state.changed = true; },
    database: f.swap, owner: () => commitVolatileAppSession('cloud', 'B', true),
    generation: () => { commitVolatileAppSession('cloud', 'B', true); commitVolatileAppSession('cloud', 'A', true); },
    retired: () => f.controllers.retireDocuments(), closed: f.sessions.close,
    profile: () => configureUserDataDir(path.dirname(f.profile)),
  };
}

for (const cause of ['authority', 'lease', 'database', 'owner', 'closed', 'navigation', 'disconnected'] as const) {
  test('active CLI aborted on ' + cause, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    f.state.pause = true;
    const result = f.a.call('claudeLogin');
    const signal = await f.started[0]!.promise;
    if (cause === 'navigation') await f.a.retire();
    else if (cause === 'disconnected') f.a.stop();
    else changes(f)[cause]();
    if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(3000) });
    assert.notEqual((await result).status, 200);
    assert.equal(f.state.writes, 0);
  });
}

for (const cause of ['hold', 'resumed', 'binding', 'partition', 'database', 'generation', 'replaced', 'profile'] as const) {
  test('before mutation checks ' + cause, async t => {
    const f = await fixture(t);
    const logout = ['binding', 'partition', 'generation', 'hold'].includes(cause);
    if (logout) f.mutate('claude', true);
    f.state.before = changes(f)[cause];
    const result = await f.a.call(logout ? 'claudeLogout' : 'claudeLogin');
    assert.notEqual(result.status, 200);
    assert.equal(f.state.writes, Number(logout));
    assert.equal(f.bound('claude'), logout);
  });
}

test('Claude bind and unbind survive a hold inside the committed effect only', async t => {
  const f = await fixture(t);
  f.state.committed = f.hold;
  assert.deepEqual((await f.a.call('claudeLogin')).result, { ok: true, authorized: true });
  assert.notEqual((await f.a.call('claudeLogout')).status, 200);
  f.state.held = false;
  assert.deepEqual((await f.a.call('claudeLogout')).result, { authorized: false });
  assert.equal(f.state.writes, 2);
});

for (const cause of ['hold', 'generation', 'owner', 'lease', 'replaced', 'database', 'partition', 'binding', 'retired', 'closed', 'authority', 'profile'] as const) {
  test('reply checks ' + cause, async t => {
    const f = await fixture(t);
    f.state.onReply = changes(f)[cause];
    const response = await f.a.call('claudeLogin');
    assert.equal(response.status === 200, cause === 'hold');
    assert.equal(f.state.writes, 1);
    assert.ok(f.bound('claude'));
  });
}

test('device link cannot start native login from a forwarded request', async t => {
  const f = await fixture(t);
  f.state.remote = true;
  assert.notEqual((await f.a.call('claudeLogin')).status, 200);
  assert.equal(f.state.cli, 0);
});

test('xAI cannot delete a successor after authority changes while acquiring storage', async t => {
  const f = await fixture(t);
  f.mutate('xai', true);
  f.state.before = changes(f).binding;
  assert.notEqual((await f.a.call('xaiLogout', 'A')).status, 200);
  assert.equal(f.state.writes, 1);
  assert.ok(f.bound('xai'));
});

test('navigation revokes xAI polling before the next request', async t => {
  const f = await fixture(t);
  const login = f.a.call('xaiLogin', 'device');
  await f.ready[0]!.promise;
  await f.a.retire();
  assert.notEqual((await login).status, 200);
  assert.equal(f.state.requests, 2);
  assert.equal(f.state.writes, 0);
});
