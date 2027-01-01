import assert from 'node:assert/strict';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { request } from 'node:http';
import test from 'node:test';
import { createHostServer } from '../server.mjs';
import { createWebAuth } from '../web-auth.mjs';

test('both local-mode routes require a live native document, exact instance and loopback token', async t => {
  const webAuth = createWebAuth();
  const cookie = 'cindy_host_web=' + webAuth.exchange(webAuth.pair());
  const token = 'synthetic-local-mode-test';
  const instance = 'fixture-instance';
  let operations = 0;
  let live = true;
  const change = async check => { check(); operations++; return { mode: 'fixture' }; };
  const server = createHostServer({ token, instanceId: instance, webAuth, isStartupSettled: () => true,
    localMode: { enterLocal: change, exitLocal: change, captureDocument: document => ({
      assertCurrent() { if (!live || document !== 'native-doc') throw createIpcError('PERMISSION_DENIED', 'Document retired'); },
    }) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const native = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance };
  for (const route of ['enter-local', 'exit-local']) {
    const post = (headers, extra = {}) => new Promise((resolve, reject) => {
      const req = request(base + '/api/auth/' + route, { method: 'POST', headers }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', part => { text += part; });
        res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode === 200, body: JSON.parse(text) }));
      });
      req.once('error', reject).end(JSON.stringify({ document: 'native-doc', ...extra }));
    });
    const before = operations;
    for (const headers of [{ cookie }, { ...native, cookie }, { ...native, origin: base }, { ...native, host: 'external.invalid' },
      { ...native, 'x-cindy-host-instance': 'retired' }, { authorization: 'Bearer device-link-fixture' }])
      assert.equal((await post(headers)).ok, false);
    for (const extra of [{ owner: 'local-v1' }, { profile: 'somewhere' }, { db: 'other' }])
      assert.equal((await post(native, extra)).status, 400);
    live = false;
    assert.equal((await post(native)).ok, false);
    assert.equal(operations, before);
    live = true;
    const accepted = await post(native);
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { instance, document: 'native-doc', state: { mode: 'fixture' } });
    assert.equal(operations, before + 1);
  }
});

test('local mode opens while a Host started offline is trying again, but not before its first start ends', async t => {
  const starting = { settled: false, retrying: false };
  const server = createHostServer({ token: 'fixture-native', instanceId: 'fixture-host',
    isStartupSettled: () => starting.settled, isStartupRetrying: () => starting.retrying,
    localMode: { captureDocument: () => ({ assertCurrent() {} }), enterLocal: async check => { check(); return { mode: 'local' }; } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const enter = async () => (await fetch('http://127.0.0.1:' + server.address().port + '/api/auth/enter-local', {
    method: 'POST', headers: { authorization: 'Bearer fixture-native', 'x-cindy-host-instance': 'fixture-host' },
    body: JSON.stringify({ document: 'native-doc' }),
  })).status;
  assert.notEqual(await enter(), 200);
  starting.retrying = true;
  assert.equal(await enter(), 200);
});

test('an unmounted Host returns unsupported and a retired document cannot receive a transition receipt', async t => {
  for (const mounted of [false, true]) {
    const changed = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    let live = true;
    const localMode = mounted ? {
      captureDocument: () => ({ assertCurrent: () => { if (!live) throw createIpcError('PERMISSION_DENIED', 'Window retired'); } }),
      enterLocal: async () => { changed.resolve(); await deliver.promise; return { mode: 'local' }; },
    } : undefined;
    const server = createHostServer({ token: 'fixture-native', instanceId: 'fixture-host', localMode, isStartupSettled: () => true });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const pending = fetch('http://127.0.0.1:' + server.address().port + '/api/auth/enter-local', {
        method: 'POST', headers: { authorization: 'Bearer fixture-native', 'x-cindy-host-instance': 'fixture-host' },
        body: JSON.stringify({ document: 'native-doc' }),
      });
      if (mounted) {
        await Promise.race([changed.promise, pending.then(() => assert.fail('Document did not reach the handler'))]);
        live = false;
        deliver.resolve();
      }
      const receipt = await pending;
      assert.equal(receipt.status, mounted ? 403 : 501);
      assert.equal('state' in await receipt.json(), false);
    } finally { deliver.resolve(); await new Promise(resolve => server.close(resolve)); }
  }
});

test('a sign-out that starts and finishes during a local transition withholds its receipt', async t => {
  const draining = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const committed = [];
  const server = createHostServer({ token: 'fixture-native', instanceId: 'fixture-host', isStartupSettled: () => true,
    logout: async () => ({ ok: true }),
    localMode: {
      captureDocument: () => ({ assertCurrent: () => {} }),
      enterLocal: async check => {
        check();
        draining.resolve();
        await resume.promise;
        check();
        committed.push('local');
        return { mode: 'local' };
      },
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { authorization: 'Bearer fixture-native', 'x-cindy-host-instance': 'fixture-host' };
  const transition = fetch(base + '/api/auth/enter-local', { method: 'POST', headers, body: JSON.stringify({ document: 'native-doc' }) });
  await draining.promise;
  const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers, body: '{}' });
  assert.equal(logout.status, 200);
  resume.resolve();
  const receipt = await transition;
  assert.notEqual(receipt.status, 200);
  assert.equal('state' in await receipt.json(), false);
  assert.deepEqual(committed, []);
});
