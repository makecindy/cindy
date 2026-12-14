import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from './ipc-route.mjs';
import { createHostServer } from './server.mjs';
import { createWebAuth } from './web-auth.mjs';
import { createEventHub } from './events.mjs';
import { personalizationAssembly } from './assembly/personalization.ts';
import { createPersonalizationStore } from '../../desktop/src/main/host-settings/personalization-store.ts';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';

test('paired browser migrates and saves through the owner-scoped Host store', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-prompt-web-'));
  const owner = { dataOwnerId: 'alice', ownerGeneration: 1 };
  const events = [];
  const ctx = { profileDir: root, publish: event => events.push(event), localDbAdmission: {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } };
  const ipcRoute = createHostIpcRoute({ instanceId: 'host', entries: HOST_IPC_FAMILIES.personalization,
    bindings: personalizationAssembly.bind(ctx), readOwnerStamp: () => owner, assertWritable() {} });
  const webAuth = createWebAuth();
  const cookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const server = createHostServer({ token: 'secret', instanceId: 'host', webAuth, ipcRoute, probe: () => ({}) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const post = async (op, args, credentials = cookie) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/personalization/${op}`, {
      method: 'POST', headers: { cookie: credentials, 'content-type': 'application/json' }, body: JSON.stringify({ owner, args: [owner, ...args] }),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await post('get', [], '')).status, 401);
  const initial = await post('get', []);
  assert.equal(initial.body.result.initialized, false);
  const provisional = await post('migrate', [null]);
  assert.equal(provisional.body.result.userPrompt, '');
  const migrated = await post('migrate', ['legacy']);
  assert.equal(migrated.body.result.userPrompt, 'legacy');
  const saved = await post('save', ['new', migrated.body.result.revision]);
  assert.equal(saved.body.result.userPrompt, 'new');
  assert.equal((await post('migrate', ['late old value'])).body.result.userPrompt, 'new');
  assert.equal((await post('save', ['stale', migrated.body.result.revision])).status, 409);
  assert.equal(events.length, 3);
  webAuth.clear();
  assert.equal((await post('get', [])).status, 401);
});

test('signed-out browser receives only its own personalization notifications', async t => {
  let owner = { dataOwnerId: null, ownerGeneration: 1 };
  const events = createEventHub();
  const webAuth = createWebAuth();
  const cookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const server = createHostServer({ token: 'secret', instanceId: 'host', webAuth, events,
    readSessionOwnerStamp: () => owner, probe: () => ({}) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/events?protocol=2`, {
    headers: { cookie }, signal: AbortSignal.timeout(4000),
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function next() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }
  }
  assert.equal((await next()).type, 'host_stream');
  const published = events.publish({ type: 'plugin_push', channel: 'personalization:changed', payload: null, ownerStamp: owner });
  let received = await next();
  while (received.type === 'host_stream') received = await next();
  assert.equal(received.type, 'plugin_push');
  assert.equal(received.seq, published.seq);
  owner = { dataOwnerId: 'another-account', ownerGeneration: 2 };
  events.publish({ type: 'plugin_push', channel: 'personalization:changed', payload: null, ownerStamp: owner });
  assert.equal((await reader.read()).done, true);
  await reader.cancel();
});

test('revoking a paired browser in another process while its save waits prevents the write and notification', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-prompt-revoke-'));
  const owner = { dataOwnerId: 'alice', ownerGeneration: 1 };
  const events = [];
  const ctx = { profileDir: root, publish: event => events.push(event), localDbAdmission: {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } };
  const bindings = personalizationAssembly.bind(ctx);
  let entered;
  const incoming = new Promise(resolve => { entered = resolve; });
  const save = bindings['personalization:save'];
  bindings['personalization:save'] = (...args) => { entered(); return save(...args); };
  const ipcRoute = createHostIpcRoute({ instanceId: 'host', entries: HOST_IPC_FAMILIES.personalization,
    bindings, readOwnerStamp: () => owner, assertWritable() {} });
  const webAuth = createWebAuth();
  const cookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  const server = createHostServer({ token: 'secret', instanceId: 'host', webAuth, ipcRoute, probe: () => ({}) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const post = (op, args) => fetch(`http://127.0.0.1:${server.address().port}/api/personalization/${op}`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ owner, args: [owner, ...args] }),
  });
  const initial = await (await post('migrate', ['legacy'])).json();
  const store = createPersonalizationStore(() => ownerScopedPath(root, 'alice', 'personalization.json'), () => 'alice:1');
  let unblock;
  let locked;
  const wait = new Promise(resolve => { unblock = resolve; });
  const held = new Promise(resolve => { locked = resolve; });
  const blocker = store.save('legacy', { expectedRevision: initial.result.revision, beforePublish: async () => { locked(); await wait; } });
  await held;
  const child = spawn(process.execPath, ['-e', `
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', async () => {
      try {
        const { url, cookie, body } = JSON.parse(input);
        const response = await fetch(url, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        process.stdout.write(String(response.status));
      } catch { process.exitCode = 1; }
    });
  `], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let status = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { status += chunk; });
  const childDone = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Browser process failed')));
  });
  t.after(() => { unblock(); if (child.exitCode === null) child.kill(); });
  child.stdin.end(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/api/personalization/save`, cookie,
    body: { owner, args: [owner, 'replacement', initial.result.revision] } }));
  await incoming;
  webAuth.clear();
  unblock();
  await blocker;
  await childDone;
  assert.match(status, /^[45]\d\d$/);
  assert.notEqual(Number(status), 200);
  assert.equal(store.inspect().value.userPrompt, 'legacy');
  assert.equal(events.length, 1);
});
