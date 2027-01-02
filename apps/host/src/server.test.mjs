import { releaseFailure } from './agent/profile-hold.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createWebAuth } from './web-auth.mjs';
import { createEventHub } from './events.mjs';
import { WebSocket } from 'ws';
import { createPlatformClientBridge } from './platform/client-bridge.ts';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';

import { createHostServer } from './server.mjs';
import { HOST_IM_STATUS_INVALIDATED } from '../../desktop/src/shared/imClientControl.ts';
import { pinMaintenanceControl, publishHostEndpoint, readHostProcessStatus } from './control.mjs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createOwnerBoundaryStop, runOwnerBoundary } from './agent/owner-boundary.ts';
import { markSessionTurnEnded, drainSessionActiveTurnWrites } from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';

const TOKEN = 'test-token-value';

test('platform socket pins Host and owner and never replays a lost operation', async t => {
  let ownerCurrent = true;
  const bridge = createPlatformClientBridge({ ownerId: 'fixture-owner',
    assertCurrent() { if (!ownerCurrent) throw Error('OWNER_CHANGED'); } });
  const server = createHostServer({ token: TOKEN, instanceId: 'fixture-host', platformClient: () => bridge,
    probe: () => ({}), isOwnerReady: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { bridge.close(); server.close(); });
  const url = `ws://127.0.0.1:${server.address().port}/control/platform/socket`;
  const refused = headers => new Promise(resolve => {
    const socket = new WebSocket(url, { headers });
    socket.on('unexpected-response', (_request, response) => { response.resume(); socket.terminate(); resolve(response.statusCode); });
    socket.on('error', () => {});
  });
  assert.equal(await refused({ authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'old-host' }), 403);
  assert.equal(await refused({ cookie: 'cindy_host_web=fixture', 'x-cindy-host-instance': 'fixture-host' }), 403);
  assert.equal(await refused({ authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host', origin: 'http://127.0.0.1' }), 403);
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host' } });
  let dispatched = 0, finish, received;
  let seen = new Promise(resolve => { received = resolve; });
  const rpc = createHostPlatformRpc(socket, { assertCurrent() {}, execute: async operation => {
    if (operation.method === 'identity') { assert.equal(operation.ownerId, 'fixture-owner'); return { id: 'fixture-client', pid: process.pid, protocol: 1 }; }
    if (operation.method === 'freeze' || operation.method === 'resume') return true;
    dispatched++; received(); return new Promise(resolve => { finish = resolve; });
  } });
  t.after(() => { rpc.close(); socket.terminate(); });
  const work = bridge.call({ method: 'computer.call', name: 'click' });
  await seen;
  await assert.rejects(bridge.control('prepare', { id: 'fixture-client', pid: process.pid }), /BUSY/);
  finish('clicked'); assert.equal(await work, 'clicked'); assert.equal(dispatched, 1);
  await bridge.control('prepare', { id: 'fixture-client', pid: process.pid });
  seen = new Promise(resolve => { received = resolve; });
  const waiting = bridge.call({ method: 'computer.call', name: 'submit' });
  assert.equal(bridge.status().waiting, 1);
  await bridge.control('cancel', { id: 'fixture-client', pid: process.pid });
  await seen;
  const uncertain = assert.rejects(waiting, /UNCERTAIN/);
  socket.terminate(); await uncertain;
  assert.equal(dispatched, 2);
  ownerCurrent = false;
  await assert.rejects(bridge.call({ method: 'computer.call' }), /OWNER_CHANGED/);
});

async function withServer(t, deps) {
  const server = createHostServer({
    token: TOKEN,
    probe: () => ({ status: 'ok' }),
    me: () => ({ owner: 'owner-1', authenticated: true, realm: 'global' }),
    listSessions: () => [{ id: 's1', title: 'task', agentKind: 'claude-code', model: 'm', workDir: '/w', updatedAt: 1 }],
    logout: () => ({ signedOut: true, serverRevoked: true }),
    listPlugins: () => ({ plugins: [], namespace: 'canonical', legacyNamespacePresent: false }),
    history: (sessionId, limit) => [{ id: 'm1', sessionId, limit }],
    ...deps,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return async (path, { method = 'GET', headers = {}, body } = {}) => {
    return new Promise((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${port}${path}`, { method, headers }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode,
          body: response.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text,
          headers: new Headers(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value])),
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}

test('maintenance control is opt-in, rejects web or unpinned senders and keeps the original endpoint', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-maintenance-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), TOKEN);
  const route = '/control/maintenance-restart';
  const headers = { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'H0' };
  const opts = { method: 'POST', headers, body: '{}' };
  const closed = await withServer(t, { instanceId: 'H0' });
  assert.equal((await closed(route, opts)).status, 404);
  let calls = 0;
  const deps = { instanceId: 'H0', token: TOKEN, probe: () => ({}),
    readOwnerStamp: () => ({ dataOwnerId: 'alice', ownerGeneration: 1 }),
    maintenanceControl: () => { calls++; return { status: 200, body: { host: 'H0' } }; },
  };
  const request = await withServer(t, deps);
  for (const extra of [{ origin: 'http://localhost' }, { authorization: '' }, { 'x-cindy-host-instance': '' }]) {
    assert.ok((await request(route, { ...opts, headers: { ...headers, ...extra } })).status >= 400);
  }
  assert.equal((await request(route, { ...opts, headers: { authorization: `Bearer ${TOKEN}` } })).status, 403);
  assert.equal(calls, 0);
  const pinnedServer = createHostServer(deps);
  await new Promise(resolve => pinnedServer.listen(0, '127.0.0.1', resolve));
  t.after(() => pinnedServer.close());
  publishHostEndpoint(profile, `http://127.0.0.1:${pinnedServer.address().port}`, 'H0');
  const invoke = pinMaintenanceControl(profile, 'H0');
  publishHostEndpoint(profile, 'http://127.0.0.1:1', 'H1');
  assert.throws(() => pinMaintenanceControl(profile, 'H0'));
  assert.deepEqual(await invoke({ action: 'prepare' }), { host: 'H0' });
  assert.equal(calls, 1);
});

test('health is public while task data requires the profile bearer', async (t) => {
  const request = await withServer(t);
  assert.equal((await request('/health')).status, 200);

  const denied = await request('/sessions');
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer');

  const allowed = await request('/sessions', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body.sessions.map((s) => s.id), ['s1']);
  assert.equal((await request('/sessions', { headers: { authorization: 'Bearer wrong' } })).status, 401);
});

test('Host status carries the legacy plugin census without exposing it to paired browsers', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-status-legacy-'));
  const webAuth = createWebAuth();
  const cookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const report = { count: 1, installIds: ['legacy-fixture'] };
  const chromium = { available: false, code: 'CHROMIUM_SYSTEM_LIBRARIES_MISSING',
    message: 'Chromium is missing system libraries: libgbm.so.1.', missingLibraries: ['libgbm.so.1'] };
  const instanceId = 'status-fixture';
  const server = createHostServer({ token: TOKEN, instanceId, webAuth,
    probe: () => ({ status: 'ok', clientProtocol: 1, pid: process.pid, instanceId }),
    legacyPluginApprovals: () => report, pluginChromium: () => chromium });
  let removeEndpoint;
  t.after(() => { removeEndpoint?.(); server.close(); fs.rmSync(profile, { recursive: true, force: true }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(profile, 'host-api-token'), TOKEN);
  removeEndpoint = publishHostEndpoint(profile, baseUrl, instanceId);
  const status = await readHostProcessStatus(profile);
  assert.deepEqual(status.legacyPluginApprovals, report);
  assert.deepEqual(status.pluginChromium, chromium);
  for (const headers of [{}, { cookie }, { authorization: `Bearer ${TOKEN}`, origin: baseUrl }]) {
    const response = await fetch(`${baseUrl}/health`, { headers });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(Object.hasOwn(health, 'legacyPluginApprovals'), false);
    assert.equal(Object.hasOwn(health, 'pluginChromium'), false);
  }
});

test('model-access retry performs synchronization and Codex route reads the actual runtime', async t => {
  let retries = 0;
  const ready = { state: 'ok', source: 'server', endpoint: 'https://fixture.invalid', accountTier: null };
  const request = await withServer(t, {
    modelAccess: () => ({ ...ready, state: 'failed' }),
    retryModelAccess: async () => { retries++; return ready; },
    codexRuntimeRoute: () => ({ authInjection: 'provider-oauth' }),
  });
  const options = { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await request('/api/model-access/retry', { method: 'POST' })).status, 401);
  assert.equal(retries, 0);
  assert.equal((await request('/api/model-access', options)).body.state, 'failed');
  assert.equal(retries, 0);
  assert.deepEqual((await request('/api/model-access/retry', options)).body, ready);
  assert.equal(retries, 1);
  assert.deepEqual((await request('/api/agents/codex-runtime-route', options)).body, { authInjection: 'provider-oauth' });
});

test('plugin confirmation replies use the authenticated controller, never a caller supplied in JSON', async t => {
  const auth = createWebAuth();
  const cookie = `cindy_host_web=${auth.exchange(auth.pair())}`;
  const authenticated = auth.caller(cookie);
  const replies = [];
  const request = await withServer(t, { webAuth: auth,
    resolvePluginConfirmation: (caller, kind, requestId, confirmed) => {
      replies.push({ caller, kind, requestId, confirmed }); return caller === authenticated;
    },
  });
  const body = JSON.stringify({ requestId: 'pending', confirmed: true, caller: 'web:forged' });
  const headers = { cookie, 'content-type': 'application/json' };
  assert.equal((await request('/api/ghosts/confirm/resolve', { method: 'POST', body })).status, 401);
  assert.deepEqual((await request('/api/ghosts/confirm/resolve', { method: 'POST', headers, body })).body, { handled: true });
  assert.deepEqual(replies, [{ caller: authenticated, kind: 'confirm', requestId: 'pending', confirmed: true }]);
  assert.equal((await request('/api/ghosts/confirm/resolve', { method: 'POST', headers,
    body: JSON.stringify({ requestId: 'pending', confirmed: 'yes' }) })).status, 400);
  assert.equal(replies.length, 1);
  assert.equal((await request('/api/ghosts/request-task-approval', { method: 'POST', headers,
    body: JSON.stringify({ id: 'demo', capability: 'host-tools:terminal' }) })).status, 404);
});

test('managed stop requires the profile bearer and the current instance, never a browser cookie', async (t) => {
  let stopped = 0;
  const webAuth = createWebAuth();
  const cookie = webAuth.exchange(webAuth.pair());
  const request = await withServer(t, { webAuth, instanceId: 'current', claimStop: () => ({ status: 'accepted', start: () => stopped++, withdraw() {} }) });
  const init = { method: 'POST', body: JSON.stringify({ instanceId: 'current' }) };
  assert.equal((await request('/control/stop', init)).status, 401);
  assert.equal((await request('/control/stop', { ...init, headers: { cookie: `cindy_host_web=${cookie}` } })).status, 401);
  assert.equal((await request('/control/stop', { ...init, headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ instanceId: 'old' }) })).status, 409);
  assert.equal(stopped, 0);
  const result = await request('/control/stop', { ...init, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(result.status, 202);
  assert.deepEqual(result.body, { stopping: true });
  assert.equal(stopped, 1);
});

test('an attach request declares startup resume only with the capability in its body, and the Host advertises it only when wired', async t => {
  const declared = [];
  const probe = () => ({ pid: 42, runtime: { state: 'ready' }, remote: { status: 'online' } });
  const request = await withServer(t, { instanceId: 'current', probe, declareStartupResume: () => declared.push('declared') });
  const headers = { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'current' };
  const attach = body => request('/control/attachment', { method: 'POST', headers, ...(body === undefined ? {} : { body }) });

  for (const body of [undefined, 'null', '{ not json', JSON.stringify({ capabilities: 'startup-resume-v1' }), JSON.stringify({ capabilities: ['other'] })]) {
    const reply = await attach(body);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.capabilities, ['ghosts-mirrors', 'ghosts-composer-list', 'ghosts-roster-sync', 'remote-target:device', 'remote-target:share', 'startup-resume-v1']);
  }
  assert.deepEqual(declared, []);
  assert.equal((await attach(JSON.stringify({ capabilities: ['startup-resume-v1'] }))).status, 200);
  assert.deepEqual(declared, ['declared']);
  assert.equal((await attach(undefined)).status, 200);
  assert.deepEqual(declared, ['declared']);

  const unwired = await withServer(t, { instanceId: 'current', probe });
  const reply = await unwired('/control/attachment', { method: 'POST', headers, body: JSON.stringify({ capabilities: ['startup-resume-v1'] }) });
  assert.deepEqual(reply.body.capabilities, ['ghosts-mirrors', 'ghosts-composer-list', 'ghosts-roster-sync', 'remote-target:device', 'remote-target:share']);
});

test('a pinned client can inspect its Host but cannot write to or subscribe to a replacement', async t => {
  let writes = 0;
  const request = await withServer(t, { instanceId: 'current',
    probe: () => ({ pid: 42, runtime: { state: 'ready' }, remote: { status: 'online' } }),
    input: { enqueue: () => { writes++; return {}; } } });
  const headers = { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'current' };
  const current = await request('/control/attachment', { method: 'POST', headers });
  assert.deepEqual(current.body, { protocol: 1, instanceId: 'current', pid: 42, ready: true, remoteReady: true, clientHandoffReady: false,
    capabilities: ['ghosts-mirrors', 'ghosts-composer-list', 'ghosts-roster-sync', 'remote-target:device', 'remote-target:share'] });
  assert.equal((await request('/control/attachment', { method: 'POST' })).status, 401);
  for (const pathname of ['/api/input/enqueue', '/events']) {
    const response = await request(pathname, { method: pathname === '/events' ? 'GET' : 'POST',
      headers: { ...headers, 'x-cindy-host-instance': 'previous' }, body: '{}' });
    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'host_instance_changed');
  }
  assert.equal(writes, 0);
});

test('idle shutdown stops listening immediately and awaits authentication cancellation once', async t => {
  const auth = Promise.withResolvers();
  const cancelPendingAuth = t.mock.fn(() => auth.promise);
  const server = createHostServer({ token: TOKEN, cancelPendingAuth });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const stop = server.stopAccepting();
  let stopped = false;
  void stop.then(() => { stopped = true; });
  assert.equal(server.listening, false);
  assert.equal(server.stopAccepting(), stop);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(cancelPendingAuth.mock.callCount(), 1);
  auth.resolve();
  await stop;
});

test('shutdown stops listening and waits for in-flight storage work before disposal', async (t) => {
  let entered;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const server = createHostServer({ token: TOKEN, listSessions: async () => { entered(); await pending; return []; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const response = fetch(`http://127.0.0.1:${port}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await started;
  let drained = false;
  const drain = server.stopAccepting().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(server.listening, false);
  assert.equal(drained, false);
  release();
  assert.deepEqual(await (await response).json(), { sessions: [] });
  await drain;
  assert.equal(drained, true);
  assert.deepEqual(await server.stopAccepting(), { drained: true });
});

test('shutdown reaches owner disposal while an admitted request is still pending', async t => {
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const server = createHostServer({ token: TOKEN, listSessions: () => {
    entered.resolve();
    return pending.promise;
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const response = fetch(`http://127.0.0.1:${server.address().port}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
  t.after(async () => {
    pending.resolve([]);
    server.closeAllConnections();
    server.close();
    await Promise.allSettled([response]);
  });
  await entered.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let disposed = false;
  const boundary = runOwnerBoundary(createOwnerBoundaryStop({ beginStop() {} }), {
    beforeDispose: () => server.stopAccepting(),
    dispose: async () => { disposed = true; },
  });
  assert.equal(server.listening, false);
  t.mock.timers.tick(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, false);
  const repeated = server.stopAccepting();
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, true);
  await boundary;
  assert.deepEqual(await repeated, { drained: false });
  t.mock.timers.reset();
  pending.reject(new Error('late failure'));
  assert.equal((await response).status, 500);
});

test('logout requires the bearer and reports server revocation', async (t) => {
  const request = await withServer(t);
  assert.equal((await request('/logout', { method: 'POST' })).status, 401);
  const signedOut = await request('/logout', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual(signedOut.body, { signedOut: true, serverRevoked: true });
});

test('logout cancels an admitted login before waiting for the request drain', async t => {
  let enter, complete;
  const entered = new Promise(resolve => { enter = resolve; });
  let cancelled = 0;
  let signedOut = false;
  const request = await withServer(t, {
    agentAuthInvoke: async () => { enter(); return new Promise(resolve => { complete = resolve; }); },
    cancelPendingAuth: async () => { cancelled++; complete({ authenticated: false, errorReason: 'login_cancelled' }); },
    logout: () => { signedOut = true; return { signedOut: true }; },
  });
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const login = request('/api/agents/login', { method: 'POST', headers, body: JSON.stringify({ agentKind: 'codex' }) });
  await entered;
  const logout = await request('/logout', { method: 'POST', headers });
  assert.equal((await login).body.authenticated, false);
  assert.equal(cancelled, 1);
  assert.equal(signedOut, true);
  assert.equal(logout.body.signedOut, true);
});

test('expired browser sessions release only their own authenticated controller', () => {
  let now = 0;
  const auth = createWebAuth({ now: () => now });
  const released = [];
  auth.onSessionRevoke(caller => released.push(caller));
  const first = auth.exchange(auth.pair());
  const firstCaller = auth.caller(`cindy_host_web=${first}`);
  now = 1_000;
  const second = auth.exchange(auth.pair());
  const secondCaller = auth.caller(`cindy_host_web=${second}`);
  now = 12 * 60 * 60_000;
  assert.equal(auth.accepts(`cindy_host_web=${first}`), false);
  assert.equal(auth.accepts(`cindy_host_web=${second}`), true);
  assert.deepEqual(released, [firstCaller]);
  assert.ok(!firstCaller.includes(first));
  auth.clear();
  assert.deepEqual(released, [firstCaller, secondCaller]);
});

for (const failure of ['cancelPendingAuth rejects', 'platformClient.close throws', 'webAuth.clear throws']) {
  test(`logout, when ${failure}: the stop begins before the platform client closes, every other step still runs, the logout still reaches dispose, and the stop is released`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-logout-boundary-'));
    const sqlite = new Database(path.join(root, 'markers.sqlite'));
    sqlite.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER); INSERT INTO sessions(id) VALUES (\'after\')');
    setCurrentDbClient({ drizzle: drizzle(sqlite) }, 'logout-boundary-test');
    t.after(() => { clearCurrentDbClient(); sqlite.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const order = [];
    let stopping = false;
    const boundary = createOwnerBoundaryStop({ beginStop: () => { stopping = true; order.push('begin'); } });
    const webAuth = createWebAuth();
    const clear = webAuth.clear;
    webAuth.clear = () => {
      clear();
      if (failure === 'webAuth.clear throws') throw new Error('revoke failed: secret-detail');
    };
    let cancels = 0;
    const warnings = [];
    const request = await withServer(t, {
      webAuth,
      serverLog: { warn: (message, fields) => warnings.push({ message, fields }) },
      beginOwnerBoundaryStop: () => boundary.begin(),
      platformClient: () => ({ close: () => {
        order.push('close');
        if (failure === 'platformClient.close throws') throw new Error('platform close failed: secret-detail');
      } }),
      cancelPendingAuth: async () => {
        cancels++;
        if (failure === 'cancelPendingAuth rejects') throw new Error('login cancel failed: secret-detail');
      },
      logout: async () => {
        const { errors } = await runOwnerBoundary(boundary, { dispose: async () => { order.push('dispose'); stopping = false; } });
        if (errors.length) throw errors[0];
        return { signedOut: true };
      },
    });
    const response = await request('/logout', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(response.status, 200);
    assert.equal(response.body.signedOut, true, 'signed out cleanly');
    assert.deepEqual(order, ['begin', 'close', 'begin', 'dispose']);
    assert.equal(cancels, 1, 'the pending sign-in was cancelled');
    const step = { 'cancelPendingAuth rejects': 'cancel pending sign-in', 'platformClient.close throws': 'close platform client',
      'webAuth.clear throws': 'revoke web sessions' }[failure];
    assert.deepEqual(warnings.map(w => w.fields), [{ step, error: 'Error' }], 'one warning, with the step and the error name');
    assert.ok(!JSON.stringify(warnings).includes('secret-detail'), 'no error message in the log');
    assert.equal(stopping, false, 'the stopped input runtime was replaced');
    markSessionTurnEnded('after');
    await drainSessionActiveTurnWrites('after');
    assert.equal(typeof sqlite.prepare('SELECT last_turn_ended_at AS endedAt FROM sessions WHERE id = ?').get('after').endedAt, 'number');
  });
}

test('logout drains owner requests, revokes streams and serializes concurrent callers', async (t) => {
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let signOuts = 0;
  let revoked;
  const revocation = new Promise(resolve => { revoked = resolve; });
  const webAuth = createWebAuth();
  webAuth.onRevoke(revoked);
  const request = await withServer(t, {
    webAuth,
    listSessions: async () => { enter(); await blocked; return []; },
    logout: () => { signOuts++; return { signedOut: true }; },
  });
  t.after(release);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const pending = request('/sessions', { headers });
  await entered;
  const first = request('/logout', { method: 'POST', headers });
  await revocation;
  const second = request('/logout', { method: 'POST', headers });
  assert.equal((await request('/sessions', { headers })).status, 409);
  assert.equal(signOuts, 0);
  assert.equal((await request('/web/pair', { method: 'POST', headers })).status, 409);
  assert.equal((await request('/web/session', { method: 'POST', body: JSON.stringify({ code: 'old-code' }) })).status, 409);
  release();
  await pending;
  assert.equal((await first).body.signedOut, true);
  assert.equal((await second).body.signedOut, true);
  assert.equal(signOuts, 1);
});

test('history requires the bearer and returns the requested page', async (t) => {
  const request = await withServer(t);
  assert.equal((await request('/sessions/s1/messages')).status, 401);
  const page = await request('/sessions/s1/messages?limit=5', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual(page.body.messages, [{ id: 'm1', sessionId: 's1', limit: 5 }]);
});

test('input projection awaits recovery and steer includes the authoritative state', async (t) => {
  const projection = { sessionId: 's', pendingQueue: [{ clientId: 'saved' }], queuePaused: true };
  const request = await withServer(t, { input: {
    projection: async () => projection,
    steer: async () => projection,
  } });
  const init = { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ sessionId: 's' }) };
  assert.deepEqual((await request('/api/input/projection', init)).body, projection);
  assert.deepEqual((await request('/api/input/steer', init)).body, { ok: true, projection });
});

test('steer forwards the remote steer options to the input queue', async (t) => {
  const calls = [];
  const request = await withServer(t, { input: {
    steer: async (...args) => { calls.push(args); return true; },
  } });
  const body = { sessionId: 's', item: { clientId: 'c' }, options: { removeFromQueue: true, expectedClearBoundaryMs: null } };
  const init = { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) };
  assert.deepEqual((await request('/api/input/steer', init)).body, { ok: true });
  assert.deepEqual(calls, [['s', { clientId: 'c' }, undefined, { removeFromQueue: true, expectedClearBoundaryMs: null }]]);
});

test('me reports the bound owner without leaking credentials', async (t) => {
  const request = await withServer(t);
  const me = await request('/me', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual(me.body, { owner: 'owner-1', authenticated: true, realm: 'global' });
  assert.equal(JSON.stringify(me.body).includes('token'), false);
});

test('api auth endpoints report state and allow refreshing without leaking tokens', async (t) => {
  let refreshed = false;
  const request = await withServer(t, {
    getAuthState: () => ({ authenticated: true, owner: 'owner-1', realm: 'global', user: { id: 'u1' } }),
    refreshAuth: () => {
      refreshed = true;
      return { ok: true, authenticated: true, user: { id: 'u1' } };
    },
  });

  const state = await request('/api/auth/state', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(state.status, 200);
  assert.deepEqual(state.body, { authenticated: true, owner: 'owner-1', realm: 'global', user: { id: 'u1' } });

  const refresh = await request('/api/auth/refresh', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(refresh.status, 200);
  assert.deepEqual(refresh.body, { ok: true, authenticated: true, user: { id: 'u1' } });
  assert.equal(refreshed, true);
});

test('unknown routes and internal failures stay JSON', async (t) => {
  const request = await withServer(t, {
    listSessions: () => { throw new Error('storage offline'); },
  });
  assert.equal((await request('/nope')).status, 404);
  const failed = await request('/sessions', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, 'internal_error');
  assert.equal(failed.body.message, 'storage offline');
});

test('typed errors from /api entries answer with their table status; anything else stays 500', async (t) => {
  const typed = (code, text = `[${code}] refused`) => Object.assign(new Error(text), { code });
  let failure;
  const request = await withServer(t, { updateSession: () => { throw failure; } });
  const call = () => request('/api/sessions/update', { method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's', patch: { model: 'small' } }) });
  for (const [code, status] of [['MODEL_WINDOW_PROTECTION_UNAVAILABLE', 409], ['PRECONDITION_FAILED', 409],
    ['INVALID_PARAMS', 400], ['HOOK_ENDPOINT_UNAVAILABLE', 503], ['UNSUPPORTED_CAPABILITY', 501]]) {
    failure = typed(code);
    const answer = await call();
    assert.equal(answer.status, status, code);
    assert.deepEqual(answer.body, { error: code, message: `[${code}] refused` });
  }
  for (const reason of ['HOST_PROFILE_RELEASE_FAILED', 'FUTURE_REASON']) {
    failure = Object.assign(typed('PRECONDITION_FAILED', '[PRECONDITION_FAILED] ' +
      (reason === 'FUTURE_REASON' ? 'unrelated refusal' : '/private/fixture.db')), { reason });
    const answer = await call();
    const release = releaseFailure();
    assert.equal(answer.status, 409);
    assert.deepEqual(answer.body, reason === release.reason
      ? { error: release.code, reason, message: `[${release.code}] ${release.message}` }
      : { error: release.code, message: '[PRECONDITION_FAILED] unrelated refusal' });
  }
  for (const untyped of [typed('NOT_IN_TABLE'), typed('INVALID_PARAMS', '[NOT_FOUND] mismatch'),
    new Error('[INVALID_PARAMS] no code property')]) {
    failure = untyped;
    const answer = await call();
    assert.equal(answer.status, 500, untyped.message);
    assert.deepEqual(answer.body, { error: 'internal_error', message: untyped.message });
  }
});

test('thrown values that are not errors are never serialised to the client', async (t) => {
  const raw = { toString: () => 'boom\n    at internal (/private/host/internal.js:1:1)' };
  const request = await withServer(t, {
    listSessions: () => { throw raw; },
    capabilities: () => { throw raw; },
  });
  const headers = { authorization: `Bearer ${TOKEN}` };
  const failed = await request('/sessions', { headers });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: 'internal_error', message: 'Unexpected error' });
  const capabilities = await request('/api/capabilities', { method: 'POST', headers, body: JSON.stringify({ agentKind: 'codex' }) });
  assert.equal(capabilities.status, 404);
  assert.deepEqual(capabilities.body, { error: 'agent_not_registered', message: 'Unexpected error' });
});

test('effort, Fast mode, thinking, permission and Plan routes pass the desktop IPC arguments to their entries', async (t) => {
  const calls = [];
  const request = await withServer(t, {
    setSessionEffort: (...args) => { calls.push(['effort', ...args]); return { deferred: true, superseded: false, pendingUntilSend: true }; },
    setSessionFastMode: (...args) => { calls.push(['fast', ...args]); return undefined; },
    setSessionThinkingEnabled: (...args) => { calls.push(['thinking', ...args]); return undefined; },
    setSessionPermissionMode: (...args) => { calls.push(['permission', ...args]); return true; },
    setSessionPlanMode: (...args) => { calls.push(['plan', ...args]); return undefined; },
  });
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const post = (path, body) => request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  const effort = await post('/api/sessions/set-effort', { sessionId: 's1', effort: 'low' });
  assert.equal(effort.status, 200);
  assert.deepEqual(effort.body, { deferred: true, superseded: false, pendingUntilSend: true });
  assert.equal((await post('/api/sessions/set-fast-mode', { sessionId: 's1', fastMode: 'ultrafast' })).status, 200);
  assert.equal((await post('/api/sessions/set-thinking-enabled', { sessionId: 's1', enabled: false })).status, 200);
  const permission = await post('/api/sessions/set-permission-mode', { sessionId: 's1', mode: 'auto' });
  assert.equal(permission.status, 200);
  assert.equal(permission.body, true);
  assert.equal((await post('/api/sessions/set-plan-mode', { sessionId: 's1', enabled: true })).status, 200);
  assert.deepEqual(calls, [['effort', 's1', 'low'], ['fast', 's1', 'ultrafast'], ['thinking', 's1', false],
    ['permission', 's1', 'auto'], ['plan', 's1', true]]);
});

test('cross-engine switch returns a deferred intent and exposes it for the renderer', async (t) => {
  let intent = null;
  let forwarded = null;
  const request = await withServer(t, {
    switchSessionAgent: (...args) => {
      forwarded = args;
      const [, targetAgentKind, model, providerId] = args;
      intent = { targetAgentKind, model, providerId };
      return { switched: false, agentKind: targetAgentKind, model, engineReady: true, deferred: true };
    },
    getSessionAgentSwitchIntent: () => intent,
  });
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

  const switched = await request('/api/sessions/switch-agent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'group/deepseek',
      providerId: 'magpie-debian',
      effort: 'high',
      options: { confirmedContextWindow: 128_000 },
      thinking: false,
    }),
  });
  assert.equal(switched.status, 200);
  assert.deepEqual(forwarded, ['s1', 'pi', 'group/deepseek', 'magpie-debian', 'high', undefined, { confirmedContextWindow: 128_000 }, false]);
  assert.equal(switched.body.deferred, true);
  assert.equal(switched.body.switched, false);
  assert.equal(switched.body.agentKind, 'pi');

  const read = await request('/api/sessions/agent-switch-intent', {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionId: 's1' }),
  });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, {
    targetAgentKind: 'pi',
    model: 'group/deepseek',
    providerId: 'magpie-debian',
  });
});

test('browser pairing gates boot data, cookies and API access', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-web-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head></html>');
  const request = await withServer(t, { webDir: dir, bootValues: () => ({ title: '</script><script>bad()</script>', owner: 'private-owner' }) });
  const home = await request('/');
  assert.equal(home.headers.get('set-cookie'), null);
  assert.equal(home.body.includes('private-owner'), false);
  assert.match(home.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal((home.headers.get('content-security-policy') ?? '').includes('unsafe-inline'), false);
  assert.equal((await request('/boot.js')).status, 401);
  assert.equal((await request('/web/pair', { method: 'POST' })).status, 401);
  const paired = await request('/web/pair', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
  const exchange = { method: 'POST', body: JSON.stringify({ code: paired.body.code }) };
  const connected = await request('/web/session', exchange);
  const cookie = connected.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/web/session', exchange)).status, 401);
  const app = await request('/', { headers: { cookie } });
  assert.equal(app.body.includes('<script src="/boot.js"></script><script src="/shim.js"></script>'), true);
  assert.equal(app.body.includes('private-owner'), false);
  assert.equal(app.body.includes('window.__cindyBoot='), false);
  const csp = app.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /script-src-attr 'none'/);
  assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false);
  assert.equal((await request('/boot.js', { headers: { cookie } })).status, 403);
  assert.equal((await request('/boot.js', { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await request('/boot.js', { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await request('/boot.js', { headers: { cookie, 'sec-fetch-site': 'none' } })).status, 403);
  const boot = await request('/boot.js', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
  assert.equal(boot.status, 200);
  assert.match(boot.headers.get('content-type') ?? '', /javascript/);
  assert.equal(boot.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(boot.body.includes('private-owner'), true);
  assert.equal(boot.body.includes('</script><script>bad()'), false);
  const bearerBoot = await request('/boot.js', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(bearerBoot.status, 200);
  assert.equal(bearerBoot.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(bearerBoot.body.includes('private-owner'), true);
  assert.equal((await request('/boot.js', { headers: { authorization: `Bearer ${TOKEN}`, 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await request('/api/sessions/list', { method: 'POST', headers: { cookie } })).status, 200);
  assert.equal((await request('/api/sessions/list', { method: 'POST', headers: { cookie, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request('/sessions', { headers: { host: 'evil.example', authorization: `Bearer ${TOKEN}` } })).status, 403);
  await request('/logout', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal((await request('/boot.js', { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 401);
  assert.equal((await request('/api/sessions/list', { method: 'POST', headers: { cookie } })).status, 401);
});

test('task plugin settings require the pinned desktop client and obey the profile hold', async t => {
  const calls = [];
  let held = false;
  const auth = createWebAuth();
  const cookie = `cindy_host_web=${auth.exchange(auth.pair())}`;
  const request = await withServer(t, { webAuth: auth, instanceId: 'live',
    runtimePluginSettings: (id, settings) => { calls.push([id, settings]); return settings ?? {}; },
    profileHold: () => held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture hold' : null,
  });
  const invoke = (headers, settings) => request('/api/runtime-plugins',
    { method: 'POST', headers, body: JSON.stringify({ sessionId: 'task', value: settings }) });
  const trusted = { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'live' };
  assert.equal((await invoke({ cookie })).status, 403);
  assert.equal((await invoke({ authorization: trusted.authorization })).status, 403);
  assert.equal((await invoke(trusted)).status, 200);
  assert.equal((await invoke(trusted, {})).status, 200);
  held = true;
  assert.equal((await invoke(trusted)).status, 409);
  assert.equal((await invoke(trusted, {})).status, 409);
  assert.deepEqual(calls, [['task', undefined], ['task', {}]]);
});

test('expired pairing codes and browser sessions cannot authorize a client', () => {
  let now = 0;
  const auth = createWebAuth({ now: () => now });
  const expired = auth.pair();
  now = 60_000;
  assert.equal(auth.exchange(expired), null);
  const session = auth.exchange(auth.pair());
  assert.equal(auth.accepts(`cindy_host_web=${session}`), true);
  now += 12 * 60 * 60_000;
  assert.equal(auth.accepts(`cindy_host_web=${session}`), false);
});

test('remote control changes require the local profile bearer and current instance', async t => {
  let called = 0;
  const request = await withServer(t, { instanceId: 'live', remoteControl: async (action, body) => { called++; return { action, deviceId: body.deviceId }; } });
  const body = JSON.stringify({ instanceId: 'live', action: 'enable' });
  assert.equal((await request('/control/remote', { method: 'POST', body })).status, 401);
  assert.equal((await request('/control/remote', { method: 'POST', body: JSON.stringify({ instanceId: 'old', action: 'enable' }), headers: { authorization: `Bearer ${TOKEN}` } })).status, 409);
  assert.equal(called, 0);
  const reply = await request('/control/remote', { method: 'POST', body, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(reply.status, 200); assert.equal(reply.body.action, 'enable'); assert.equal(called, 1);
});

test('expired-account boundary revokes browser access and drains admitted writes', async t => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const webAuth = createWebAuth();
  const cookie = webAuth.exchange(webAuth.pair());
  const server = createHostServer({ token: TOKEN, webAuth,
    listSessions: async () => { entered(); await gate; return []; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const first = fetch(`${base}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await started;
  let drained = false;
  const pause = server.pauseOwnerRequests().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  assert.equal(webAuth.accepts(`cindy_host_web=${cookie}`), false);
  assert.equal((await fetch(`${base}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 409);
  assert.equal((await fetch(`${base}/web/pair`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } })).status, 409);
  release(); await first; await pause;
  assert.equal(drained, true);
});

for (const boundary of ['logout', 'expired-owner', 'stop']) {
  test(`${boundary} cancels platform waits before draining HTTP`, { timeout: 5000 }, async t => {
    const bridge = createPlatformClientBridge({ ownerId: 'fixture-owner', assertCurrent() {} });
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const server = createHostServer({ token: TOKEN, instanceId: 'fixture-host', platformClient: () => bridge,
      browserBackend: () => { entered(); return bridge.call({ method: 'browser.probe' }); },
      logout: async () => { assert.equal(bridge.status().waiting, 0); return { authenticated: false }; },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { bridge.close(); server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' };
    const pending = fetch(`${base}/api/browser-backend/get-health`, { method: 'POST', headers, body: '{}' });
    await started;
    assert.equal(bridge.status().waiting, 1);
    if (boundary === 'logout') {
      const response = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers, body: '{}' });
      assert.equal(response.status, 200);
    } else if (boundary === 'expired-owner') await server.pauseOwnerRequests();
    else await server.stopAccepting();
    assert.equal((await pending).status, 500);
    assert.equal(bridge.status().waiting, 0);
  });
}

test('a refused owner request says why when the Host knows, and stays a bare error otherwise', async t => {
  const reason = { reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Quit the desktop app, then restart the Host.' };
  const ask = async ownerUnavailableReason => {
    const server = createHostServer({ token: TOKEN, instanceId: 'fixture-host', probe: () => ({}), isOwnerReady: () => false,
      ...(ownerUnavailableReason ? { ownerUnavailableReason } : {}) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sessions/list`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(await ask(() => reason), { status: 409, body: { error: 'owner_runtime_unavailable', ...reason } });
  assert.deepEqual(await ask(() => null), { status: 409, body: { error: 'owner_runtime_unavailable' } });
  assert.deepEqual(await ask(undefined), { status: 409, body: { error: 'owner_runtime_unavailable' } });
});

test('owner runtime refusals before admission log fixed stage and reason codes', async t => {
  const warnings = [];
  const serverLog = { warn: (message, fields) => warnings.push({ message, fields }), info() {}, debug() {}, error() {} };
  const start = async deps => {
    const server = createHostServer({ token: TOKEN, instanceId: 'fixture-host', probe: () => ({}), serverLog, ...deps });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async pathname => {
      const response = await fetch(base + pathname, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`,
        'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' }, body: '{}' });
      return { status: response.status, body: await response.json() };
    };
    return { server, call };
  };
  const expected = async (call, pathname, stage, reason) => {
    warnings.length = 0;
    const reply = await call(pathname);
    assert.equal(reply.status, 409);
    assert.deepEqual(warnings, [{ message: 'request rejected before admission', fields: { stage, reason } }]);
  };

  const profileInUse = 'private profile message';
  const unready = await start({ isOwnerReady: () => false,
    ownerUnavailableReason: () => ({ reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: profileInUse }) });
  warnings.length = 0;
  const refused = await unready.call('/api/ipc/maker:session:enable-orca');
  assert.deepEqual(refused, { status: 409, body: { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: profileInUse } });
  assert.deepEqual(warnings, [{ message: 'request rejected before admission', fields: { stage: 'owner_admission', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' } }]);
  assert.ok(!JSON.stringify(warnings).includes(profileInUse));

  const bare = await start({ isOwnerReady: () => false });
  await expected(bare.call, '/api/ipc/create-project-from-task:create', 'owner_admission', 'OWNER_NOT_READY');
  await expected(bare.call, '/api/relaunch/status', 'owner_admission', 'HOST_RUNTIME_TRANSITIONING');

  const unknown = await start({ isOwnerReady: () => false,
    ownerUnavailableReason: () => ({ reason: 'PRIVATE_UNLISTED_REASON', message: 'private detail' }) });
  warnings.length = 0;
  assert.equal((await unknown.call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.deepEqual(warnings, [{ message: 'request rejected before admission', fields: { stage: 'owner_admission', reason: 'OWNER_NOT_READY' } }]);
  assert.ok(!JSON.stringify(warnings).includes('PRIVATE_UNLISTED_REASON'));
  assert.ok(!JSON.stringify(warnings).includes('private detail'));

  const draining = await start({ isOwnerReady: () => false, isNativeSkillDraining: () => true,
    ipcRoute: { deletionReplies: false, handle() { throw new Error('must not admit'); } } });
  warnings.length = 0;
  assert.equal((await draining.call('/api/ipc/' + encodeURIComponent('skillhub:uninstall'))).status, 409);
  assert.deepEqual(warnings, [{ message: 'request rejected before admission', fields: { stage: 'ipc_uninstall_drain', reason: 'OWNER_NOT_READY' } }]);

  const paused = await start({});
  paused.server.freezeOwnerRequests();
  await expected(paused.call, '/api/ipc/maker:session:enable-orca', 'owner_admission', 'OWNER_PAUSED');

  let releaseLogout, logoutStarted;
  const started = new Promise(resolve => { logoutStarted = resolve; });
  const blocked = new Promise(resolve => { releaseLogout = resolve; });
  const loggingOut = await start({ logout: () => { logoutStarted(); return blocked.then(() => ({ signedOut: true })); } });
  const pending = loggingOut.call('/api/auth/logout');
  await started;
  await expected(loggingOut.call, '/api/ipc/maker:session:enable-orca', 'owner_admission', 'LOGOUT_IN_PROGRESS');
  releaseLogout();
  assert.equal((await pending).status, 200);
});

test('pre-admission refusal warnings are rate-limited per stage and reason with suppressed count', async t => {
  const warnings = [];
  let nowMs = 1_000_000;
  const serverLog = { warn: (message, fields) => warnings.push({ message, fields }), info() {}, debug() {}, error() {} };
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'fixture-host',
    probe: () => ({}),
    serverLog,
    isOwnerReady: () => false,
    now: () => nowMs,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = pathname => fetch(base + pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' },
    body: '{}',
  });

  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal((await call('/api/relaunch/status')).status, 409);
  assert.deepEqual(warnings, [
    { message: 'request rejected before admission', fields: { stage: 'owner_admission', reason: 'OWNER_NOT_READY' } },
    { message: 'request rejected before admission', fields: { stage: 'owner_admission', reason: 'HOST_RUNTIME_TRANSITIONING' } },
  ]);

  nowMs += 30_000;
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.deepEqual(warnings.at(-1), {
    message: 'request rejected before admission',
    fields: { stage: 'owner_admission', reason: 'OWNER_NOT_READY', suppressed: 2 },
  });
});

test('pre-admission refusal warning table prunes expired entries and preserves recently active limits', async t => {
  const warnings = [];
  let nowMs = 2_000_000;
  let unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  const serverLog = { warn: (message, fields) => warnings.push({ message, fields }), info() {}, debug() {}, error() {} };
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'fixture-host',
    probe: () => ({}),
    serverLog,
    isOwnerReady: () => false,
    ownerUnavailableReason: () => unavailableReason,
    now: () => nowMs,
    preAdmissionWarnMaxEntries: 2,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = pathname => fetch(base + pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' },
    body: '{}',
  });

  unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  nowMs += 10_000;
  unavailableReason = { reason: 'HOST_START_FAILED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  nowMs += 5_000;
  unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  unavailableReason = { reason: 'HOST_RUNTIME_TRANSITIONING' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal(warnings.length, 3);

  unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal(warnings.length, 3);

  nowMs += 15_000;
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.deepEqual(warnings.at(-1), {
    message: 'request rejected before admission',
    fields: { stage: 'owner_admission', reason: 'HOST_DATABASE_LOCKED', suppressed: 2 },
  });

  nowMs += 20_000;
  unavailableReason = { reason: 'HOST_START_FAILED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  unavailableReason = { reason: 'HOST_DATABASE_LOCKED' };
  assert.equal((await call('/api/ipc/maker:session:enable-orca')).status, 409);
  assert.equal(warnings.length, 5);
});

test('private Host pushes are native-only in live SSE and both replay modes', async t => {
  const instanceId = 'fixture-host';
  const events = createEventHub();
  const webAuth = createWebAuth();
  const server = createHostServer({ token: TOKEN, instanceId, events, webAuth, probe: () => ({}) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const webHeaders = { cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) };
  const nativeHeaders = { authorization: 'Bearer ' + TOKEN, 'x-cindy-host-instance': instanceId };

  async function open(query, headers) {
    const response = await fetch(base + '/events?' + query, { headers, signal: AbortSignal.timeout(4_000) });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return {
      cancel: () => reader.cancel(),
      async through(predicate) {
        const received = [];
        for (;;) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary < 0) {
            const chunk = await reader.read();
            assert.equal(chunk.done, false, 'SSE closed before the expected frame');
            buffer += decoder.decode(chunk.value, { stream: true });
            continue;
          }
          const lines = buffer.slice(0, boundary).split('\n');
          buffer = buffer.slice(boundary + 2);
          const data = lines.find(line => line.startsWith('data: '));
          if (!data) continue;
          const frame = JSON.parse(data.slice(6));
          received.push(frame);
          if (predicate(frame)) return received;
        }
      },
    };
  }

  const web = await open('protocol=2', webHeaders);
  const native = await open('protocol=2', nativeHeaders);
  const ready = frame => frame.type === 'host_stream' && frame.phase === 'ready';
  const [start] = await web.through(ready);
  await native.through(ready);
  const channels = ['ghosts:recommendations-changed', 'ghosts:unread-snapshot', 'ghosts:badge',
    'ghosts:recent-usage-changed', 'ghosts:workdir-prefs-changed', 'ghosts:errand-prefs-changed',
    HOST_IM_STATUS_INVALIDATED, 'maker:goal:status-changed', 'worktree:create-progress'];
  const full = channels.map(channel => events.publish({ type: 'plugin_push', channel,
    payload: { privateFixture: channel }, ownerStamp: { dataOwnerId: 'fixture-owner', ownerGeneration: 1 } }));
  const fence = events.publish({ type: 'done', sessionId: 'public-task' });
  const end = frame => frame.type === 'done';
  const hidden = [...full.map(({ seq }) => ({ type: 'host_event_hidden', seq })), fence];
  assert.deepEqual(await web.through(end), hidden);
  assert.deepEqual(await native.through(end), [...full, fence]);
  await Promise.all([web.cancel(), native.cancel()]);

  for (const query of ['protocol=2&since=0&runtime=' + start.runtime, 'since=0']) {
    const replay = await open(query, webHeaders);
    assert.deepEqual((await replay.through(end)).filter(event => event.type !== 'host_stream'), hidden);
    await replay.cancel();
  }
  const replay = await open('protocol=2&since=0&runtime=' + start.runtime, nativeHeaders);
  assert.deepEqual((await replay.through(end)).filter(event => event.type !== 'host_stream'), [...full, fence]);
  await replay.cancel();
});

test('credential switch pushes strip ownerStamp for matching web SSE and hide mismatched owners without affecting scoped events', async t => {
  const instanceId = 'fixture-host';
  const events = createEventHub();
  const webAuth = createWebAuth();
  const currentOwner = { dataOwnerId: 'owner-a', ownerGeneration: 2 };
  const wrongOwner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  const staleGen = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let activeOwner = currentOwner;
  const server = createHostServer({
    token: TOKEN, instanceId, events, webAuth, probe: () => ({}),
    readSessionOwnerStamp: () => activeOwner,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const webHeaders = { cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) };
  const nativeHeadersFor = (stamp) => ({
    authorization: 'Bearer ' + TOKEN,
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': stamp.dataOwnerId,
    'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
  });

  async function open(query, headers, ownerAtSubscribe = currentOwner) {
    const previous = activeOwner;
    activeOwner = ownerAtSubscribe;
    let response;
    try {
      response = await fetch(base + '/events?' + query, { headers, signal: AbortSignal.timeout(4_000) });
    } finally {
      activeOwner = previous;
    }
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return {
      cancel: () => reader.cancel(),
      async through(predicate) {
        const received = [];
        for (;;) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary < 0) {
            const chunk = await reader.read();
            if (chunk.done) return received;
            buffer += decoder.decode(chunk.value, { stream: true });
            continue;
          }
          const lines = buffer.slice(0, boundary).split('\n');
          buffer = buffer.slice(boundary + 2);
          const data = lines.find(line => line.startsWith('data: '));
          if (!data) continue;
          const frame = JSON.parse(data.slice(6));
          received.push(frame);
          if (predicate(frame)) return received;
        }
      },
    };
  }

  const webMatched = await open('protocol=2', webHeaders, currentOwner);
  const webWrong = await open('since=0', webHeaders, wrongOwner);
  const webStale = await open('since=0', webHeaders, staleGen);
  const nativeMatched = await open('protocol=2', nativeHeadersFor(currentOwner), currentOwner);
  const nativeStale = await open('protocol=2', nativeHeadersFor(staleGen), currentOwner);
  const ready = frame => frame.type === 'host_stream' && frame.phase === 'ready';
  const [start] = await webMatched.through(ready);
  await nativeMatched.through(ready);
  await nativeStale.through(ready);

  const applied = events.publish({
    type: 'plugin_push', channel: 'maker:session-credential-switch-applied',
    payload: { sessionId: 's1', model: 'm1', providerId: 'p1' }, ownerStamp: currentOwner,
  });
  const failed = events.publish({
    type: 'plugin_push', channel: 'maker:session-credential-switch-failed',
    payload: { sessionId: 's1', reason: 'apply-failed' }, ownerStamp: currentOwner,
  });
  const wrongEvt = events.publish({
    type: 'plugin_push', channel: 'maker:session-credential-switch-applied',
    payload: { sessionId: 's1', model: 'm2', providerId: 'p2' }, ownerStamp: wrongOwner,
  });
  const staleEvt = events.publish({
    type: 'plugin_push', channel: 'maker:session-credential-switch-failed',
    payload: { sessionId: 's1', reason: 'stale' }, ownerStamp: staleGen,
  });
  const unstampedEvt = events.publish({
    type: 'plugin_push', channel: 'maker:session-credential-switch-applied',
    payload: { sessionId: 's1', model: 'm3', providerId: 'p3' },
  });
  const scopedEvents = [
    events.publish({ type: 'input_projection', sessionId: 's1', projection: { count: 1 }, ownerStamp: currentOwner }),
    events.publish({ type: 'message_created', sessionId: 's1', message: { id: 'msg1' }, ownerStamp: currentOwner }),
    events.publish({ type: 'error', sessionId: 's1', message: 'boom', ownerStamp: currentOwner }),
  ];
  const unstampedExisting = [
    events.publish({ type: 'input_projection', sessionId: 's1', projection: { count: 2 } }),
    events.publish({ type: 'message_created', sessionId: 's1', message: { id: 'msg2' } }),
    events.publish({ type: 'error', sessionId: 's1', message: 'public' }),
  ];
  const fence = events.publish({ type: 'done', sessionId: 's1' });
  const end = frame => frame.type === 'done' && frame.seq === fence.seq;

  const stripOwner = ({ ownerStamp: _ownerStamp, ...rest }) => rest;
  const expectedWebMatched = [
    stripOwner(applied),
    stripOwner(failed),
    { type: 'host_event_hidden', seq: wrongEvt.seq },
    { type: 'host_event_hidden', seq: staleEvt.seq },
    { type: 'host_event_hidden', seq: unstampedEvt.seq },
    ...scopedEvents.map(stripOwner),
    ...unstampedExisting,
    fence,
  ];
  const matchedFrames = await webMatched.through(end);
  assert.deepEqual(matchedFrames, expectedWebMatched);
  for (const frame of matchedFrames) {
    assert.equal(Object.hasOwn(frame, 'ownerStamp'), false);
  }

  const expectedHidden = [
    applied, failed, wrongEvt, staleEvt, unstampedEvt, ...scopedEvents,
  ].map(({ seq }) => ({ type: 'host_event_hidden', seq }));
  assert.deepEqual(await webWrong.through(end), [...expectedHidden, ...unstampedExisting, fence]);
  assert.deepEqual(await webStale.through(end), [...expectedHidden, ...unstampedExisting, fence]);
  assert.deepEqual(await nativeMatched.through(end), [
    applied,
    failed,
    { type: 'host_event_hidden', seq: wrongEvt.seq },
    { type: 'host_event_hidden', seq: staleEvt.seq },
    { type: 'host_event_hidden', seq: unstampedEvt.seq },
    ...scopedEvents,
    ...unstampedExisting,
    fence,
  ]);
  assert.deepEqual(await nativeStale.through(end), []);
  await Promise.all([webMatched.cancel(), webWrong.cancel(), webStale.cancel(), nativeMatched.cancel(), nativeStale.cancel()]);

  const replayMatched = await open('protocol=2&since=0&runtime=' + start.runtime, webHeaders, currentOwner);
  assert.deepEqual(
    (await replayMatched.through(end)).filter(e => e.type !== 'host_stream'),
    expectedWebMatched,
  );
  await replayMatched.cancel();

  const replayWrong = await open('protocol=2&since=0&runtime=' + start.runtime, webHeaders, wrongOwner);
  assert.deepEqual(
    (await replayWrong.through(end)).filter(e => e.type !== 'host_stream'),
    [
      { type: 'host_event_hidden', seq: applied.seq },
      { type: 'host_event_hidden', seq: failed.seq },
      stripOwner(wrongEvt),
      { type: 'host_event_hidden', seq: staleEvt.seq },
      { type: 'host_event_hidden', seq: unstampedEvt.seq },
      ...scopedEvents.map(({ seq }) => ({ type: 'host_event_hidden', seq })),
      ...unstampedExisting,
      fence,
    ],
  );
  await replayWrong.cancel();

  const replayStale = await open('protocol=2&since=0&runtime=' + start.runtime, webHeaders, staleGen);
  assert.deepEqual(
    (await replayStale.through(end)).filter(e => e.type !== 'host_stream'),
    [
      { type: 'host_event_hidden', seq: applied.seq },
      { type: 'host_event_hidden', seq: failed.seq },
      { type: 'host_event_hidden', seq: wrongEvt.seq },
      stripOwner(staleEvt),
      { type: 'host_event_hidden', seq: unstampedEvt.seq },
      ...scopedEvents.map(({ seq }) => ({ type: 'host_event_hidden', seq })),
      ...unstampedExisting,
      fence,
    ],
  );
  await replayStale.cancel();
});

test('loopback server configures keepAliveTimeout above synchronous helper pauses', () => {
  const server = createHostServer({ token: TOKEN, probe: () => ({ status: 'ok' }) });
  assert.ok(server.keepAliveTimeout >= 65_000);
  assert.ok(server.headersTimeout > server.keepAliveTimeout);
});

test('health checks skip webDir resolution while web routes still evaluate it', async (t) => {
  let webDirCalls = 0;
  const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-web-lazy-'));
  t.after(() => fs.rmSync(webRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>fixture</title>');
  const request = await withServer(t, {
    webDir: () => { webDirCalls += 1; return webRoot; },
  });
  assert.equal((await request('/health')).status, 200);
  assert.equal(webDirCalls, 0);
  assert.equal((await request('/', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  assert.equal(webDirCalls, 1);
  assert.equal((await request('/boot.js', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  assert.equal(webDirCalls, 2);
});

test('hasNativeClient tracks connected native event streams and ignores web streams', async (t) => {
  const events = createEventHub();
  const webAuth = createWebAuth();
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'fixture-host',
    events,
    webAuth,
    probe: () => ({ status: 'ok' }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(server.hasNativeClient(), false);

  const openSse = (headers) => new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${port}/events`, { headers }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`unexpected SSE status ${response.statusCode}`));
        return;
      }
      response.once('data', () => resolve({ req, response }));
    });
    req.on('error', reject);
    req.end();
  });

  const webCookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const web = await openSse({ cookie: webCookie });
  t.after(() => { web.req.destroy(); web.response.destroy(); });
  assert.equal(server.hasNativeClient(), false);

  let onNativeClosed;
  const nativeClosed = new Promise(resolve => { onNativeClosed = resolve; });
  const rawSubscribe = events.subscribe.bind(events);
  events.subscribe = (listener) => {
    const off = rawSubscribe(listener);
    events.subscribe = rawSubscribe;
    return () => { off(); onNativeClosed(); };
  };

  const native = await openSse({ authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': 'fixture-host' });
  t.after(() => { native.req.destroy(); native.response.destroy(); });
  assert.equal(server.hasNativeClient(), true);

  native.req.destroy();
  native.response.destroy();
  await nativeClosed;
  assert.equal(server.hasNativeClient(), false);
});

test('ipc onReplyFinished waits for HTTP reply finish and marks delivered false on flush error or timeout', async (t) => {
  const outcomes = [];
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'fixture-host',
    replyFlushTimeoutMs: 40,
    probe: () => ({ status: 'ok' }),
    ipcRoute: {
      deletionReplies: false,
      handle({ onReplyFinished }) {
        onReplyFinished((outcome) => {
          outcomes.push({ ...outcome });
        });
        return { status: 200, body: { ok: true, result: 'ok' } };
      },
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const { port } = server.address();

  const okRes = await fetch(`http://127.0.0.1:${port}/api/ipc/${encodeURIComponent('workspace-migration:schedule')}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ args: [] }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true, result: 'ok' });
  assert.deepEqual(outcomes, [{ delivered: true }]);

  const runSyntheticIpc = (mode) => new Promise((resolve) => {
    const modeOutcomes = [];
    const synthServer = createHostServer({
      token: TOKEN,
      instanceId: 'fixture-host',
      replyFlushTimeoutMs: 40,
      probe: () => ({ status: 'ok' }),
      ipcRoute: {
        deletionReplies: false,
        handle({ onReplyFinished }) {
          onReplyFinished((outcome) => {
            modeOutcomes.push({ ...outcome });
            queueMicrotask(() => resolve({ modeOutcomes, destroyed: fakeRes.destroyed }));
          });
          return { status: 200, body: { ok: true, result: 'ok' } };
        },
      },
    });
    const bodyBuf = Buffer.from(JSON.stringify({ args: [] }));
    const fakeReq = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: `/api/ipc/${encodeURIComponent('workspace-migration:schedule')}`,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        host: '127.0.0.1',
      },
      aborted: false,
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () { yield bodyBuf; },
    });
    const fakeSocket = Object.assign(new EventEmitter(), { destroyed: false, errored: null });
    const fakeRes = Object.assign(new EventEmitter(), {
      socket: fakeSocket,
      destroyed: false,
      closed: false,
      errored: null,
      headersSent: false,
      writableEnded: false,
      writableFinished: false,
      setHeader() {},
      writeHead() { this.headersSent = true; },
      end() {
        this.writableEnded = true;
        assert.equal(modeOutcomes.length, 0);
        if (mode === 'finish') {
          queueMicrotask(() => {
            this.writableFinished = true;
            this.emit('finish');
          });
        } else if (mode === 'socket-error') {
          queueMicrotask(() => {
            fakeSocket.errored = new Error('ECONNRESET');
            fakeSocket.destroyed = true;
            fakeSocket.emit('error', fakeSocket.errored);
          });
        }
      },
      destroy() {
        this.destroyed = true;
        this.closed = true;
        this.emit('close');
      },
    });
    synthServer.emit('request', fakeReq, fakeRes);
  });

  const finished = await runSyntheticIpc('finish');
  assert.deepEqual(finished.modeOutcomes, [{ delivered: true }]);
  const errored = await runSyntheticIpc('socket-error');
  assert.deepEqual(errored.modeOutcomes, [{ delivered: false }]);
  const timedOut = await runSyntheticIpc('timeout');
  assert.deepEqual(timedOut.modeOutcomes, [{ delivered: false }]);
  assert.equal(timedOut.destroyed, true);
});

test('ipc onReplyFinished isolates throwing finalizers and logs a safe throttled warning', async (t) => {
  const warnings = [];
  let secondCalls = 0;
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'fixture-host',
    serverLog: { warn: (message, fields) => warnings.push({ message, fields }) },
    probe: () => ({ status: 'ok' }),
    ipcRoute: {
      deletionReplies: false,
      handle({ onReplyFinished }) {
        onReplyFinished(() => {
          const err = Object.assign(new Error('sensitive secret path /Users/private/token'), { code: 'E_FINALIZE_BOOM' });
          throw err;
        });
        onReplyFinished((outcome) => {
          if (outcome?.delivered === true) secondCalls += 1;
        });
        return { status: 200, body: { ok: true, result: 'ok' } };
      },
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const { port } = server.address();

  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(`http://127.0.0.1:${port}/api/ipc/${encodeURIComponent('workspace-migration:schedule')}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ args: [] }),
    });
    assert.equal(res.status, 200);
    await res.json();
  }
  assert.equal(secondCalls, 2);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.code, 'E_FINALIZE_BOOM');
  assert.equal(warnings[0].fields.delivered, true);
  assert.ok(!JSON.stringify(warnings).includes('sensitive secret path'));
});
