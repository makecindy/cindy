import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { WAVE4_ACCOUNT_SAFETY_IPC as entries } from '../../../../packages/maker-shared/src/hostIpcEntries/wave4AccountSafety.ts';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.ts';
import { wireWave4AccountSafety } from './wiring/wave4-account-safety.ts';
import { wave4AccountSafetyFamily } from './wave4-account-safety.ts';

test('native account availability reads use the issuing document, admitted profile and saved passport', { timeout: 30000 }, async t => {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'account-safety-')));
  const profile = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(root, 'source');
  const prior = { CINDY_HOST_APP_DATA_DIR: process.env.CINDY_HOST_APP_DATA_DIR, CINDY_HOST_ENDPOINT_DIR: process.env.CINDY_HOST_ENDPOINT_DIR };
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  process.env.CINDY_HOST_ENDPOINT_DIR = root;
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  await mkdir(profile, { recursive: true });
  await mkdir(source);
  await writeFile(join(root, 'endpoint.global.json'), JSON.stringify({ authApiBaseUrl: 'https://127.0.0.1:1' }));
  let held = false, hold = 0, deviceRead, onAuthGet;
  let token = 'test-token';
  let owner = { dataOwnerId: 'account', ownerGeneration: 1 };
  const occupied = await admitHostProfile(profile, root, { target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async path => ({ profile: path, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held);
  cleanup.push(occupied.release);
  const session = createSessionControlAdmission(occupied.admission, () => owner, () => () => {});
  cleanup.push(session.dispose);
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  const vault = 'cindy_auth_accounts_v1', tombstones = 'cindy_auth_account_logout_tombstones_v1';
  credentials.write(vault, JSON.stringify({ version: 2, resources: {}, passports: {
    '["global","passport"]': { realm: 'global', passportId: 'passport', accountRefreshToken: 'test', memberships: [] },
  } }));
  const live = createLiveRuntimePorts({ lease: () => occupied.admission, holdGeneration: () => hold,
    assertWritable: () => occupied.admission.assertCurrent() });
  live.beginStartup()({ credentials, current: () => true });
  const controllers = createHostConfirmations({ current: () => true });
  cleanup.push(controllers.close);
  const ports = wireWave4AccountSafety({ ...live.ports, captureDocument: ctx => held ? null :
    controllers.captureDocument(ctx, () => owner, session.current()), hostWriteRefusal: () => held ? 'held' : null,
    account: { realm: 'global', authenticated: true }, sessionControlAdmission: session,
    get accountUser() { return { id: owner.dataOwnerId, passportId: 'passport' }; },
    get runtime() { return { state: 'ready', owner: owner.dataOwnerId }; },
    inputQueue: { profileHoldGeneration: () => hold }, get currentSessionToken() { return token; },
    get currentDeviceId() { deviceRead?.(); return 'test-device'; },
  });
  const route = createHostIpcRoute({ entries, instanceId: 'host', readOwnerStamp: () => owner,
    assertWritable: () => occupied.admission.assertCurrent(), bindings: wave4AccountSafetyFamily.bind(ports) });
  const access = randomUUID();
  const http = createHostServer({ instanceId: 'host', token: access, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: () => owner, isOwnerReady: () => true,
    connectController(caller, send) {
      const connection = controllers.connect(caller, send);
      return Object.assign(() => connection(), {
        registerDocument: (id, deliver) => connection.registerDocument(id, owner, deliver),
      });
    },
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); });
  const baseUrl = 'http://127.0.0.1:' + http.address().port;
  const received = [];
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === 'https://127.0.0.1:1/api/auth/account/deletion') {
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.Authorization, 'Bearer test-token');
      received.push(url);
      await onAuthGet?.();
      return Response.json({ available: true, manualAppleRevocationRequired: false });
    }
    assert.equal(new URL(String(url)).origin, baseUrl);
    return localFetch(url, init);
  });
  const id = randomUUID(), ready = Promise.withResolvers();
  let signal;
  const stream = startHostEventStream({ confirmations: true, open(query, s) {
    signal = s;
    return fetch(baseUrl + '/events' + query, { signal: s, headers: { authorization: 'Bearer ' + access,
      'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id, 'x-cindy-host-owner': owner.dataOwnerId,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) } });
  }, onState(s) { if (s.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  cleanup.push(stream.stop);
  await ready.promise;
  const connection = { id, signal, instance: 'host', owner };
  let active = connection;
  const proxy = createHostIpcProxy({ baseUrl, token: access, instanceId: 'host', documentPolicy: route.documentPolicy,
    modelConnection: () => active, readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {} });
  const doc = { id: randomUUID(), signal: new AbortController().signal };
  const entry = channel => entries.find(candidate => candidate.channel === channel);
  const deletion = () => proxy.invoke(entry('auth:account-deletion:get-availability'), [], doc);
  const contact = () => proxy.invoke(entry('auth:contact-change:get-availability'), [], doc);
  assert.deepEqual(await deletion(), { success: true, value: { available: true, manualAppleRevocationRequired: false } });
  assert.deepEqual(await contact(), { available: true, type: 'email' });
  credentials.write(tombstones, JSON.stringify({ version: 1, accountKeys: ['["global","account"]'] }));
  assert.deepEqual(await contact(), { available: false, type: null });
  credentials.remove(tombstones);
  active = null;
  await assert.rejects(deletion);
  active = connection;
  deviceRead = () => queueMicrotask(() => { hold++; });
  await assert.rejects(deletion);
  deviceRead = undefined;
  assert.equal(received.length, 1);
  const navigation = new AbortController();
  const retiredDoc = { id: randomUUID(), signal: navigation.signal };
  const secondWindow = () => proxy.invoke(entry('auth:account-deletion:get-availability'), [], retiredDoc);
  onAuthGet = async () => { navigation.abort(); await proxy.retireDocument(retiredDoc.id); };
  await assert.rejects(secondWindow);
  onAuthGet = undefined;
  assert.deepEqual(await contact(), { available: true, type: 'email' });
  held = true;
  await assert.rejects(contact);
  held = false;
  onAuthGet = () => { token = null; };
  await assert.rejects(deletion);
  token = 'test-token';
  onAuthGet = () => { owner = { dataOwnerId: 'another', ownerGeneration: 2 }; };
  await assert.rejects(deletion);
  assert.equal(received.length, 4);
  owner = connection.owner;
  assert.deepEqual(await contact(), { available: true, type: 'email' });
  occupied.release();
  await assert.rejects(contact);
  const slow = globalThis[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow.first.some(delay => delay > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});
