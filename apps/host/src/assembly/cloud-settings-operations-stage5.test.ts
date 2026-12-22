import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostCloudSettingsOperations } from './cloud-settings-operations-stage5.js';
import { CLOUD_CLIENT_CHANNELS as channels } from '../../../desktop/src/shared/cloudSettingsChannels.js';

test('document handles cannot cross connections, navigation or an expired admission', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cloud-dispatch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'dispatch.ndjson'), lifetime = new AbortController();
  const first = new AbortController(), other = new AbortController();
  let admitted = true, stops = 0;
  const service = createHostCloudSettingsOperations({
    identity: () => ({ key: 'a', generation: 1, accessToken: 'fixture', baseUrl: 'https://cloud.example.test' }),
    lifetime: lifetime.signal,
    admission: { signal: new AbortController().signal, assertCurrent() { if (!admitted) throw Error('retired'); } },
    keepAlive: () => () => { stops++; },
    createCallback() { throw Error('unexpected callback'); },
    http: { async request(_identity, endpoint, method, _body, _signal, check) {
      check();
      await appendFile(ledger, JSON.stringify({ endpoint, method }) + '\n');
      if (method === 'GET') return { instances: [{ instanceId: 'i', deviceId: 'device' }] };
      return { instanceId: 'i', deviceId: 'device', sessionId: randomUUID(), runtimeId: randomUUID(), domains: ['memory'] };
    } },
  });
  const a = service.attach({ signal: first.signal, assertCurrent() {} });
  const b = service.attach({ signal: other.signal, assertCurrent() {} });
  const session = await a(channels.open, { deviceId: 'device' });
  assert.ok(session && 'handle' in session);
  const read = { handle: session.handle, domains: ['memory'] };
  await assert.rejects(b(channels.read, read), /SCOPE_CHANGED/);
  admitted = false;
  await assert.rejects(a(channels.read, read), /SCOPE_CHANGED/);
  admitted = true;
  first.abort();
  await assert.rejects(a(channels.read, read), /SCOPE_CHANGED/);
  const replacement = service.attach({ signal: new AbortController().signal, assertCurrent() {} });
  await assert.rejects(replacement(channels.read, read), /SCOPE_CHANGED/);
  lifetime.abort();
  await assert.rejects(b(channels.open, { deviceId: 'device' }), /SCOPE_CHANGED/);
  assert.equal(stops, 1);
  const rows = (await readFile(ledger, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows, [
    { endpoint: '/instance-login/api/manage/instances', method: 'GET' },
    { endpoint: '/client/instances/i/settings/sessions', method: 'POST' },
  ]);
});

test('an account switch while the directory or issued session is in flight prevents delivery', async () => {
  for (const pauseAt of ['GET', 'POST']) {
    let owner = 'initial', started!: () => void, resume!: () => void, timers = 0;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const methods: string[] = [], document = new AbortController();
    const service = createHostCloudSettingsOperations({
      identity: () => ({ key: owner, generation: 1, accessToken: 'fixture', baseUrl: 'https://cloud.example.test' }),
      lifetime: document.signal, admission: { signal: new AbortController().signal, assertCurrent() {} },
      keepAlive() { timers++; return () => {}; }, createCallback() { throw Error('unexpected callback'); },
      http: { async request(_identity, _path, method) {
        methods.push(method);
        if (method === pauseAt) { started(); await gate; }
        return method === 'GET' ? { instances: [{ instanceId: 'i', deviceId: 'd' }] } :
          { instanceId: 'i', deviceId: 'd', sessionId: randomUUID(), runtimeId: randomUUID(), domains: ['memory'] };
      } },
    });
    const attach = () => service.attach({ signal: document.signal, assertCurrent() {} });
    const stale = attach()(channels.open, { deviceId: 'd' });
    await pending;
    owner = 'replacement'; resume();
    await assert.rejects(stale, /SCOPE_CHANGED/);
    assert.deepEqual(methods, pauseAt === 'GET' ? ['GET'] : ['GET', 'POST']);
    assert.equal(timers, 0);
    const current = await attach()(channels.open, { deviceId: 'd' });
    assert.ok(current && 'handle' in current);
    document.abort();
  }
});

test('lease revocation aborts the active transport and a missing lease cannot attach', async () => {
  const lease = new AbortController(), lifetime = new AbortController();
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { entered = resolve; });
  const ports: Parameters<typeof createHostCloudSettingsOperations>[0] = {
    lifetime: lifetime.signal, admission: { signal: lease.signal, assertCurrent() {} },
    identity: () => ({ key: 'owner', generation: 1, accessToken: 'fixture', baseUrl: 'https://cloud.example.test' }),
    createCallback() { throw Error('unexpected callback'); },
    keepAlive() { throw Error('unexpected timer'); },
    http: { async request(_identity, _path, _method, _body, signal) {
      entered();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { instances: [{ instanceId: 'i', deviceId: 'd' }] };
    } },
  };
  const doc = { signal: lifetime.signal, assertCurrent() {} };
  assert.throws(() => createHostCloudSettingsOperations({ ...ports, admission: null }).attach(doc), /SCOPE_CHANGED/);
  const open = createHostCloudSettingsOperations(ports).attach(doc)(channels.open, { deviceId: 'd' });
  await pending;
  lease.abort();
  await assert.rejects(open, /SCOPE_CHANGED/);
});
