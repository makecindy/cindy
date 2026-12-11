import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_FAMILIES, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, checkHostIpcValue } from '@cindy/maker-shared/host-ipc-registry';
import { bindCloudDirectory, cloudDirectoryPorts, cloudInstanceDirectoryFamily, type DirectorySession } from './cloud-instance-directory.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { hostOutbound } from '../outbound.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { CloudClientFetch } from '../../../desktop/src/main/cloud-settings-client/transport.js';

const entries = HOST_IPC_FAMILIES['cloud-instance-directory']!;
const owner = { dataOwnerId: 'cloud-directory-fixture', ownerGeneration: 1 };
const owned = { instanceId: 'i-1', deviceId: 'd-1', customLabel: '工程', nameSequence: 1, status: {
  instanceId: 'i-1', deviceId: 'd-1', desiredState: 'stopped', runtimeState: 'sleeping', image: 'fixture:v1',
  readiness: { ready: false }, updateAvailable: false, latestReleaseTag: null, upgrade: { state: 'idle' },
} };
function fixture(fetcher?: typeof fetch) {
  const session: DirectorySession = { owner: owner.dataOwnerId, generation: owner.ownerGeneration,
    token: 'synthetic-access', device: 'fixture-desktop', realm: 'cn' };
  const bindings = bindCloudDirectory({ session: () => session, endpoint: () => 'https://directory.invalid' }, fetcher);
  const route = createHostIpcRoute({ entries, instanceId: 'fixture', bindings, readOwnerStamp: () => owner,
    assertWritable() { assert.fail('read entered write admission'); } });
  return { route, session, async call(key: string, input: unknown = {}, signal?: AbortSignal, native = true) {
    const entry = entries.find(e => e.channel.endsWith(':' + key))!;
    return route.handle({ channel: entry.channel, caller: 'local-api:desktop', trustedNativeClient: native, signal,
      body: { owner, args: [input] }, headers: { [HOST_INSTANCE_HEADER]: 'fixture', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
  } };
}

test('native directory returns access, list and maintenance for the unique owned device using GET only', async () => {
  const paths: string[] = [];
  let instances = [owned];
  const f = fixture(async (url, init) => {
    assert.equal(init?.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-access');
    const target = new URL(String(url));
    assert.equal(target.origin, 'https://directory.invalid');
    paths.push(target.pathname);
    if (target.pathname === '/client/access') return Response.json({ schemaVersion: 1, allowed: true });
    if (target.pathname === '/instance-login/api/manage/instances') return Response.json({ instances });
    assert.equal(target.pathname, '/instances/i-1/maintenance');
    return new Response(null, { status: 404 });
  });
  assert.ok(entries.every(entry => entry.sender === 'trusted-main-window-main-frame' && entry.audience.join() === 'local'));
  assert.equal((await f.call('instance-access', {}, undefined, false)).status, 403);
  assert.equal(paths.length, 0);
  assert.deepEqual((await f.call('instance-access')).body.result, { schemaVersion: 1, allowed: true });
  const list = await f.call('instance-list');
  const details = await f.call('instance-read', { deviceId: 'd-1' });
  assert.equal(checkHostIpcValue(entries.find(e => e.channel.endsWith(':instance-read'))!.result, details.body.result), null);
  assert.equal(details.body.result.name, '工程');
  assert.equal(details.body.result.maintenance, null);
  assert.deepEqual(list.body.result, [details.body.result]);
  assert.equal((await f.call('instance-read', { deviceId: 'elsewhere' })).body.error.code, 'CLOUD_SETTINGS_SCOPE_CHANGED');
  instances = [owned, owned];
  assert.equal((await f.call('instance-list')).body.error.code, 'CLOUD_SETTINGS_INVALID_RESPONSE');
  assert.equal((await f.call('instance-read', { deviceId: 'd-1' })).body.error.code, 'CLOUD_SETTINGS_SCOPE_CHANGED');
  assert.equal(paths.filter(p => p.endsWith('/maintenance')).length, 1);
});

test('Desktop negotiates the three directory contracts and reads the sleeping instance over loopback', async t => {
  const f = fixture(async url => {
    const p = new URL(String(url)).pathname;
    if (p === '/client/access') return Response.json({ schemaVersion: 1, allowed: true });
    if (p.endsWith('/maintenance')) return new Response(null, { status: 404 });
    return Response.json({ instances: [owned] });
  });
  const token = 'synthetic-loopback-token';
  const server = createHostServer({ service: {}, token, instanceId: 'fixture', probe: () => ({}),
    isOwnerReady: () => true, ipcRoute: f.route });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    token, instanceId: 'fixture', readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {} });
  for (const entry of entries) assert.equal(await proxy.supports(entry), true);
  const [access, list, read] = entries;
  assert.deepEqual(await proxy.invoke(access!, [{}]), { schemaVersion: 1, allowed: true });
  assert.deepEqual(await proxy.invoke(list!, [{}]), [await proxy.invoke(read!, [{ deviceId: 'd-1' }])]);
});

test('directory uses Host outbound transport and rechecks scope before dispatch after proxy resolution', async t => {
  const entered = Promise.withResolvers<void>();
  const proxyResolved = Promise.withResolvers<void>();
  let sent = 0;
  const resolveProxy: CloudClientFetch = async (url, init, beforeDispatch) => {
    assert.equal(url, 'https://directory.invalid/client/access');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    entered.resolve();
    await proxyResolved.promise;
    assert.ok(beforeDispatch);
    beforeDispatch();
    sent++;
    return Response.json({ schemaVersion: 1, allowed: true });
  };
  const outbound = t.mock.method(hostOutbound, 'outboundFetch', resolveProxy);
  const directory = fixture();
  const result = directory.call('instance-access');
  await Promise.race([entered.promise, result.then(() => assert.fail('request bypassed Host outbound transport'))]);
  directory.session.realm = 'global';
  proxyResolved.resolve();
  assert.equal((await result).body.error.code, 'owner_scope_changed');
  assert.equal(outbound.mock.callCount(), 1);
  assert.equal(sent, 0);
});

test('account, realm and cancellation each invalidate a pending directory read; delivery checks the original realm again', async () => {
  for (const change of ['account', 'realm', 'abort', 'after-read'] as const) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let dispatched: AbortSignal | null | undefined;
    const f = fixture(async (_url, init) => {
      dispatched = init?.signal;
      entered.resolve();
      await release.promise;
      return Response.json({ schemaVersion: 1, allowed: true });
    });
    const result = f.call('instance-access', {}, controller.signal);
    await entered.promise;
    if (change === 'account') f.session.owner = 'another-account';
    if (change === 'realm') f.session.realm = 'global';
    if (change === 'abort') { controller.abort(); assert.equal(dispatched?.aborted, true); }
    release.resolve();
    const reply = await result;
    if (change === 'after-read') {
      assert.equal(reply.status, 200);
      f.session.realm = 'global';
      assert.equal(((await reply.prepareReply())()).status, 409);
    } else {
      assert.equal(reply.body.ok, false);
      assert.equal(reply.body.error.code, change === 'abort' ? 'ABORTED' : 'owner_scope_changed');
    }
  }
});

test('cold account and device projection never initializes profile storage', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cloud-directory-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cloud-other-'));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  await fs.writeFile(path.join(other, 'host-device.json'), JSON.stringify({ version: 1, deviceId: 'foreign-device' }));
  await fs.symlink(other, path.join(profile, 'accounts'), process.platform === 'win32' ? 'junction' : 'dir');
  const manifests = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cloud-config-'));
  t.after(() => fs.rm(manifests, { recursive: true, force: true }));
  const prev = process.env.CINDY_HOST_ENDPOINT_DIR;
  process.env.CINDY_HOST_ENDPOINT_DIR = manifests;
  t.after(() => {
    if (prev === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = prev;
  });
  await fs.writeFile(path.join(manifests, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', cloudInstanceApiBaseUrl: 'https://directory.invalid',
  }));
  const beforeCold = await fs.readdir(profile);
  configureUserDataDir(profile);
  let device: string | null = null;
  const readAccountSnapshot = () => ({ accountOwner: owner.dataOwnerId, runtimeOwner: owner.dataOwnerId,
    authenticated: true, token: 'synthetic-access', realm: 'cn', device });
  const ports = cloudDirectoryPorts(readAccountSnapshot);
  assert.equal(ports.session(), null);
  assert.deepEqual(await fs.readdir(profile), beforeCold);
  const active = commitVolatileAppSession('cloud', owner.dataOwnerId);
  const before = await fs.readdir(profile, { recursive: true });
  assert.equal(ports.session(), null);
  device = 'memory-only-device';
  assert.equal(ports.session()?.generation, active.generation);
  assert.equal(ports.session()?.device, 'memory-only-device');
  t.mock.method(hostOutbound, 'outboundFetch', async () => Response.json({ schemaVersion: 1, allowed: true }));
  const bindings = cloudInstanceDirectoryFamily.bind(testAssemblyContext({ readAccountSnapshot }));
  const result = await bindings['cloud-settings-client:instance-access']!([{}], { caller: 'local',
    owner: { ...owner, ownerGeneration: active.generation }, signal: new AbortController().signal });
  assert.deepEqual(result, { schemaVersion: 1, allowed: true });
  assert.deepEqual(await fs.readdir(profile, { recursive: true }), before);
  assert.deepEqual(await fs.readdir(other), ['host-device.json']);
  assert.equal(JSON.parse(await fs.readFile(path.join(other, 'host-device.json'), 'utf8')).deviceId, 'foreign-device');
});
