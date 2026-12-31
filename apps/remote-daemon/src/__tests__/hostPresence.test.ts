import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPrivateNetwork, generateIdentity } from '@cindy/agent-net-relay';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { createRecoveryStore, grantPath } from '../credentials/recovery.js';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { RemoteDaemonEdgeManager } from '../edge/edgeManager.js';
import { createHostPresence, watchHostPresence } from '../service/hostPresence.js';

let profile: string;
beforeEach(async () => { profile = await mkdtemp(path.join(tmpdir(), 'host-presence-')); });
afterEach(async () => { await rm(profile, { recursive: true, force: true }); });

const publish = (value: unknown) => writeFile(path.join(profile, 'host-endpoint.json'), JSON.stringify(value));
const host = { pid: 4242, baseUrl: 'http://127.0.0.1:39999' };
const answers = (service: string, relay: unknown = true) => vi.fn(async () => new Response(JSON.stringify({ status: 'ok', service, relay })));

it('leaves the connection to Host only when the recorded process exists, answers as Cindy Host and owns it', async () => {
  const running = (options: Parameters<typeof createHostPresence>[1]) => createHostPresence(profile, options)();
  const alive = { processExists: () => true };
  expect(await running({ ...alive, fetchImpl: answers('cindy-host') })).toBe(false);
  await publish(host);
  expect(await running({ ...alive, fetchImpl: answers('cindy-host') })).toBe(true);
  expect(await running({ processExists: () => false, fetchImpl: answers('cindy-host') })).toBe(false);
  expect(await running({ ...alive, fetchImpl: answers('another-server') })).toBe(false);
  expect(await running({ ...alive, fetchImpl: answers('cindy-host', false) })).toBe(false);
  expect(await running({ ...alive, fetchImpl: async () => { throw new TypeError('ECONNREFUSED'); } })).toBe(false);
  const busy = { ...alive, timeout: () => AbortSignal.abort(), fetchImpl: async () => { throw new DOMException('', 'AbortError'); } };
  expect(await running(busy)).toBe(false);
  const elsewhere = answers('cindy-host');
  await publish({ ...host, baseUrl: 'http://192.0.2.10:39999' });
  expect(await running({ ...alive, fetchImpl: elsewhere })).toBe(false);
  expect(elsewhere).not.toHaveBeenCalled();
});

it('asks Host again after a while, and at once when another process takes over', async () => {
  let now = 0;
  const fetchImpl = answers('cindy-host');
  const running = createHostPresence(profile, { now: () => now, processExists: () => true, fetchImpl });
  await publish(host);
  await running();
  await running();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await publish({ ...host, pid: 4343 });
  await running();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  now = 30_000;
  await running();
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it('trusts a Host that is too busy to answer only when it owned the connection before', async () => {
  let now = 0;
  let busy = false;
  let relay = true;
  const ownsRelay = createHostPresence(profile, {
    now: () => now, processExists: () => true,
    timeout: () => busy ? AbortSignal.abort() : new AbortController().signal,
    fetchImpl: async () => { if (busy) throw new DOMException('', 'AbortError'); return answers('cindy-host', relay)(); },
  });
  const ask = (patch: { busy?: boolean; relay?: boolean }) => {
    now += 30_000;
    busy = patch.busy ?? false;
    relay = patch.relay ?? relay;
    return ownsRelay();
  };
  await publish(host);
  expect(await ask({ busy: true })).toBe(false);
  expect(await ask({ relay: true })).toBe(true);
  expect(await ask({ busy: true })).toBe(true);
  expect(await ask({ relay: false })).toBe(false);
  expect(await ask({ busy: true })).toBe(false);
  expect(await ask({ relay: true })).toBe(true);
  await publish({ ...host, pid: 4343 });
  expect(await ask({ busy: true })).toBe(false);
});

it('notices at the next check that a Host which could not sign in at first has taken the connection', async () => {
  let relay = false;
  const ownsRelay = createHostPresence(profile, {
    now: () => 0, processExists: () => true, fetchImpl: async () => answers('cindy-host', relay)(),
  });
  await publish(host);
  expect([await ownsRelay(), await ownsRelay()]).toEqual([false, false]);
  relay = true;
  expect(await ownsRelay()).toBe(true);
});

it('leaves the network to Host across service, bridge and Host restarts, and connects once Host is gone', async () => {
  const root = path.join(profile, 'remote-desktop-service');
  const identity = generateIdentity('this-computer');
  const { bootstrap } = createPrivateNetwork('test network', identity);
  const grant = { id: randomUUID(), scope: 'a'.repeat(64), installDir: profile, serviceName: 'cindy' };
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
  await mkdir(path.dirname(grantPath(root)), { recursive: true });
  await writeFile(grantPath(root), JSON.stringify(grant));
  await writeFile(path.join(profile, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
  await writeFile(path.join(profile, 'device-link-settings.json'), JSON.stringify(settings));
  const key = randomBytes(32);
  const credentialStore = createRecoveryStore(root, grant, async () => key);
  await credentialStore.write({
    mode: 'agent-net', deviceName: 'This computer', certificate: bootstrap.ownerCertificate,
    rootPublicKey: bootstrap.rootPublicKey, relayUrl: 'http://127.0.0.1:1',
    signingPrivateKey: identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    transportPrivateKey: identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const server = new RemoteDaemonServer({ rootDir: root, initialSettings: settings, adapter: {
    platform: 'darwin', canControl: async () => true, listDisplays: async () => [],
  } });
  const connect = vi.fn(async () => null);
  const manager = new RemoteDaemonEdgeManager({ daemon: server, credentialStore, openAgentNetSocket: connect });
  server.attachEdgeManager(manager);
  const bridge = new RemoteDaemonBridgeClient({
    rootDir: root, kind: 'desktop', desktopStandby: true, appVersion: 'test',
    onInvoke: async () => { throw new Error('DESKTOP_ONLY'); },
  });
  let hostRunning = true;
  let check!: () => void;
  const settle = async (running: boolean) => {
    hostRunning = running;
    check();
    await vi.waitFor(() => expect(manager.edge === null).toBe(running));
  };
  try {
    await server.start();
    await watchHostPresence({
      ownsRelay: async () => hostRunning,
      yieldNetwork: yielding => manager.yieldNetwork(yielding),
      every: run => { check = run; return () => {}; },
    });
    expect(await manager.startFromEnvOrStore()).toBe(true);
    expect(manager.edge).toBeNull();

    await bridge.connect();
    bridge.disconnect();
    await vi.waitFor(() => expect(server.getStatus().upstream.attached).toBe(false));
    expect(manager.edge).toBeNull();
    expect(connect).not.toHaveBeenCalled();

    await settle(false);
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    await settle(true);

    await bridge.connect();
    hostRunning = false;
    check();
    await Promise.resolve();
    expect(manager.edge).toBeNull();
    bridge.disconnect();
    await vi.waitFor(() => expect(manager.edge).not.toBeNull());
  } finally {
    bridge.disconnect();
    await server.close();
  }
});
