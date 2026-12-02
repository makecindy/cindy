import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createBrowserAttachmentInbox } from './browser-attachments.ts';
import { INGRESS_HEADER } from './public-web.mjs';
import { createWebAuth, PUBLIC_WEB_COOKIE, WEB_SESSION_SECONDS } from './web-auth.mjs';
import { httpResult, startPublicWebFixture } from './test-support/public-web-fixture.mjs';

async function signedIn(host) {
  const login = await host.login();
  assert.equal(login.status, 303);
  const [cookie] = login.headers['set-cookie'];
  assert.match(cookie, /^__Host-cindy_host_web=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  return cookie.split(';')[0];
}

function openEvents(host, cookie) {
  return new Promise((resolve, reject) => {
    http.get(host.base + '/events?protocol=2', { headers: { ...host.tunnel, cookie }, agent: false }, response => {
      assert.equal(response.statusCode, 200);
      response.on('error', () => {});
      response.once('data', () => resolve({ closed: new Promise(done => response.once('close', done)) }));
      response.resume();
    }).on('error', reject);
  });
}

function wsStatus(host, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(host.base.replace('http:', 'ws:') + '/control/platform/socket', { headers });
    ws.once('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode); });
    ws.once('open', () => { ws.close(); resolve(101); });
    ws.on('error', reject);
  });
}

test('one loopback port admits independent local and password sessions and preserves native audience', async t => {
  const host = await startPublicWebFixture(t, { deps: { runtimePluginSettings: () => ({ native: true }) } });
  const native = { authorization: 'Bearer ' + host.bearer, 'x-cindy-host-instance': 'fixture-host' };
  const pairing = await httpResult(host.base, '/web/pair', { method: 'POST', headers: native });
  const exchange = await httpResult(host.base, '/web/session', { method: 'POST', body: pairing.text });
  const localCookie = exchange.headers['set-cookie'][0].split(';')[0];
  assert.equal((await httpResult(host.base, '/api/runtime-plugins', { method: 'POST', headers: native })).status, 200);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  assert.equal((await httpResult(host.base, '/', { headers: host.tunnel, agent })).status, 200);
  assert.equal((await httpResult(host.base, '/api/runtime-plugins', { method: 'POST', headers: native, agent })).status, 403);
  for (const headers of [{ ...native, [INGRESS_HEADER]: '' }, { ...native, [INGRESS_HEADER]: host.secret },
    { ...native, forwarded: 'proto=https' }, { ...native, 'x-forwarded-host': host.tunnel.host }]) {
    assert.equal((await httpResult(host.base, '/api/runtime-plugins', { method: 'POST', headers })).status, 403);
    assert.equal(await wsStatus(host, headers), 403);
  }
  for (const headers of [{ host: host.tunnel.host }, { ...host.tunnel, [INGRESS_HEADER]: 'incorrect' },
    { ...host.tunnel, [INGRESS_HEADER]: [host.secret, host.secret] }, { ...host.tunnel, host: 'localhost' },
    { ...host.tunnel, origin: host.origin + '.other.test' }, { ...host.tunnel, 'sec-fetch-site': 'same-site' }]) {
    assert.equal((await httpResult(host.base, '/', { headers })).status, 403);
  }
  assert.equal((await host.login('wrong')).status, 401);
  const cookie = await signedIn(host);
  const page = await httpResult(host.base, '/', { headers: { ...host.tunnel, cookie } });
  assert.match(page.text, /fixture-owner/);
  for (const privateValue of [host.bearer, host.secret, host.password, cookie]) assert.ok(!page.text.includes(privateValue));
  assert.deepEqual(JSON.parse((await host.post('/api/sessions/list', {}, { cookie })).text), host.tasks);
  const local = { cookie: localCookie, origin: host.base };
  assert.deepEqual(JSON.parse((await httpResult(host.base, '/api/sessions/list', { method: 'POST', headers: local })).text), host.tasks);
  for (const [name, value] of [[PUBLIC_WEB_COOKIE, localCookie], ['cindy_host_web', cookie]]) {
    const headers = { ...(name === PUBLIC_WEB_COOKIE ? host.tunnel : {}), cookie: name + '=' + value.split('=')[1] };
    assert.equal((await httpResult(host.base, '/api/sessions/list', { method: 'POST', headers: { ...headers, origin: name === PUBLIC_WEB_COOKIE ? host.origin : host.base } })).status, 401);
  }
  assert.equal((await httpResult(host.base, '/api/me', { method: 'POST', headers: { ...host.tunnel, cookie } })).status, 403);
  assert.equal((await host.post('/api/runtime-plugins', {}, { cookie })).status, 403);
  const ipc = await host.post('/api/ipc/fixture', {}, { cookie });
  assert.equal(ipc.status, 403);
  assert.equal(JSON.parse(ipc.text).error.code, 'audience_denied');
  assert.equal((await host.post('/web/session', JSON.parse(pairing.text), { cookie })).status, 403);
  assert.equal((await host.post('/control/stop', {}, { cookie })).status, 401);
  assert.equal((await host.post('/control/stop', {}, { cookie, ...native })).status, 403);
  assert.equal(await wsStatus(host, { ...host.tunnel, origin: host.origin, cookie, ...native }), 403);
});

test('renderer assets, task settings, attachment and event URLs require a password session', async t => {
  let profileDir;
  const inbox = createBrowserAttachmentInbox(() => profileDir);
  const host = await startPublicWebFixture(t, { configure: ({ record }) => { profileDir = record.profile; }, deps: {
    receiveBrowserAttachment: (req, check) => {
      assert.equal(req.headers[INGRESS_HEADER], undefined);
      return inbox.receive(req, 'fixture-owner', check, async () => {});
    },
    serveBrowserAttachmentImage: (query, response, check) => { check(); response.end('image for ' + query.get('sessionId')); },
  } });
  const guest = await httpResult(host.base, '/', { headers: host.tunnel });
  assert.match(guest.text, /type="password"/);
  assert.doesNotMatch(guest.text, /__cindyBoot|fixture-owner/);
  const image = '/api/attachments/image?sessionId=task-1&hash=' + '1'.repeat(64);
  for (const pathname of ['/shim.js', '/assets/fixture.txt', '/events', '/health', image]) {
    assert.equal((await httpResult(host.base, pathname, { headers: host.tunnel })).status, 401, pathname);
  }
  for (const pathname of ['/api/sessions/list', '/api/settings/appearance/set', '/api/attachments/upload', '/chat']) {
    assert.equal((await host.post(pathname, {}, {})).status, 401, pathname);
  }
  const cookie = await signedIn(host);
  const headers = { ...host.tunnel, origin: host.origin, cookie };
  assert.equal((await httpResult(host.base, '/assets/fixture.txt', { headers })).text, 'private fixture asset');
  fs.symlinkSync(host.ingressPath, host.webDir + '/assets/outside');
  assert.equal((await httpResult(host.base, '/assets/outside', { headers })).status, 404);
  assert.equal((await httpResult(host.base, image, { headers })).text, 'image for task-1');
  const upload = await httpResult(host.base, '/api/attachments/upload', { method: 'POST', body: 'demo', headers: { ...headers,
    'content-type': 'application/octet-stream', 'x-cindy-attachment-name': 'example.txt', 'x-cindy-attachment-type': 'text/plain',
    'x-cindy-attachment-size': '4', 'x-cindy-attachment-session': 'task-1' } });
  assert.equal(upload.status, 200);
  assert.ok(JSON.parse(upload.text).ref);
  assert.deepEqual(JSON.parse((await host.post('/api/settings/appearance/set', { patch: { locale: 'en' } }, { cookie })).text), { locale: 'en' });
  const stream = await openEvents(host, cookie);
  const logout = await host.post('/api/auth/logout', {}, { cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  await stream.closed;
  assert.equal((await host.post('/api/me', {}, { cookie })).status, 401);
});

test('expiry, owner change and credential removal close public sessions and streams', async t => {
  let now = 1000;
  const host = await startPublicWebFixture(t, { deps: { webAuth: createWebAuth({ now: () => now }) } });
  const cookie = await signedIn(host);
  const stream = await openEvents(host, cookie);
  now += WEB_SESSION_SECONDS * 1000;
  assert.equal((await host.post('/api/sessions/list', {}, { cookie })).status, 401);
  await stream.closed;
  const second = await signedIn(host);
  host.owner.ownerGeneration++;
  assert.equal((await host.post('/api/me', {}, { cookie: second })).status, 401);
  host.owner.dataOwnerId = 'other-fixture-owner';
  assert.equal((await host.login()).status, 503);
  host.owner.dataOwnerId = 'fixture-owner';
  const last = await signedIn(host);
  const lastStream = await openEvents(host, last);
  fs.unlinkSync(host.ingressPath);
  await lastStream.closed;
  assert.equal((await host.post('/api/me', {}, { cookie: last })).status, 503);
  assert.equal((await httpResult(host.base, '/sessions', { headers: { authorization: 'Bearer ' + host.bearer } })).status, 200);
});

test('missing, insecure and mismatched private configuration fail closed for tunnel traffic only', async t => {
  for (const configure of [({ env }) => { delete env.CINDY_HOST_PUBLIC_WEB_PASSWORD_FILE; delete env.CINDY_HOST_PUBLIC_WEB_INGRESS_FILE; },
    ({ env }) => { delete env.CINDY_HOST_PUBLIC_WEB_INGRESS_FILE; }, ({ recordPath }) => fs.chmodSync(recordPath, 0o644),
    ({ ingressPath }) => fs.writeFileSync(ingressPath, 'short'), ({ record, recordPath }) => fs.writeFileSync(recordPath, JSON.stringify({ ...record, publicOrigin: 'http://cindy-web.test' })),
    ({ record, recordPath }) => fs.writeFileSync(recordPath, JSON.stringify({ ...record, profile: record.profile + '-other' }))]) {
    const host = await startPublicWebFixture(t, { configure });
    assert.equal((await httpResult(host.base, '/', { headers: host.tunnel })).status, 403);
    assert.equal((await httpResult(host.base, '/web/pair', { method: 'POST', headers: { authorization: 'Bearer ' + host.bearer } })).status, 200);
  }
});

test('a pending login cannot cross a revoke and the attempt budget is independent of forwarded IP', async t => {
  const webAuth = createWebAuth();
  const host = await startPublicWebFixture(t, { deps: { webAuth } });
  const form = { ...host.tunnel, origin: host.origin, 'content-type': 'application/x-www-form-urlencoded' };
  const admitted = once(host.server, 'request');
  const pending = http.request(host.base + '/web/login', { method: 'POST', headers: form });
  const finished = once(pending, 'response');
  pending.flushHeaders();
  await admitted;
  assert.equal((await host.login()).status, 429);
  webAuth.clear();
  pending.end(new URLSearchParams({ password: host.password }).toString());
  const [denied] = await finished;
  denied.resume();
  assert.equal(denied.statusCode, 503);
  assert.equal(denied.headers['set-cookie'], undefined);
  for (let attempt = 1; attempt < 8; attempt++) {
    assert.equal((await httpResult(host.base, '/web/login', { method: 'POST', headers: { ...form, 'x-forwarded-for': '192.0.2.' + attempt }, body: 'password=' })).status, 400);
  }
  const limited = await host.login();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
});
