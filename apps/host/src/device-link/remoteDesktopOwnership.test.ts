import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createAgentNetNode, type AgentNetNodePorts } from '../../../desktop/src/main/device-link/agentNetNode.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { RemoteDaemonBridgeClient } from '../../../remote-daemon/src/bridgeClient.js';
import { RemoteDaemonServer } from '../../../remote-daemon/src/edge/daemonServer.js';
import { RemoteDaemonEdgeManager, type RevocableEdgeCredentialStore } from '../../../remote-daemon/src/edge/edgeManager.js';
import { createHostPresence, watchHostPresence } from '../../../remote-daemon/src/service/hostPresence.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { createHostRemoteDesktop, type HostRemoteDesktop, type HostRemoteDesktopLink, type HostRemoteDesktopPorts } from './remoteDesktopCore.js';

const OWNER = 'synthetic-remote-desktop-owner';
const display = { id: '1', name: 'Main', width: 1920, height: 1080, primary: true };

const unused = (): never => assert.fail('unexpected side effect');
const idlePorts = {
  disableShareAvailability: unused, send: unused, preparePiSkillRuntime: unused, createRuntimeSession: unused,
  closeRuntimeSession: unused, atContext: unused, abortRuntimeSession: unused, onProjectTaskStatus: unused,
  assertRemoteInputControlBoundary: unused, setExtraDirs: unused, publish() {},
  piSubagent: { control: unused, stopDetachedTask: unused, getLiveSession: () => undefined },
  isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
  isSessionClaimed: async () => false,
};

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

type AgentNet = Omit<AgentNetNodePorts, 'enabled' | 'current'>;
function agentNetPorts(enroll: AgentNet['enroll'], secrets = new Map<string, string>()): AgentNet {
  return {
    base: () => 'https://agent-net.example.test', subject: () => OWNER, deviceId: () => 'host', deviceName: () => 'Computer',
    readSecret: async key => secrets.get(key) ?? null,
    writeSecret: async (key, value) => { secrets.set(key, value); },
    enroll, fetch: async () => { throw new Error('NO_NETWORK'); }, createWebSocket: async () => { throw new Error('NO_NETWORK'); },
    workerFile: () => null, coreModule: async () => { throw new Error('NO_CORE'); }, log: { info() {}, warn() {} },
  };
}

async function computer(t: TestContext, initial: { remoteDesktopEnabled?: boolean; agentNetEnabled?: boolean } = {}, agentNet?: AgentNet) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-desktop-owner-'));
  const rootDir = path.join(profile, 'remote-desktop-service');
  const settingsFile = path.join(profile, 'device-link-settings.json');
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] as string[], ...initial };
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  fs.writeFileSync(settingsFile, JSON.stringify(settings));

  const announced: unknown[] = [];
  const relayOptions = {
    devices: ['host', 'phone'],
    dropFrame: (id: string, frame: { payload?: { remoteDesktopEnabled?: unknown } }) => {
      if (id === 'host' && frame.payload?.remoteDesktopEnabled !== undefined) announced.push(frame.payload.remoteDesktopEnabled);
      return false;
    },
  };
  const relay = await startClassicDeviceLinkRelay(relayOptions as unknown as Parameters<typeof startClassicDeviceLinkRelay>[0]);
  const connections: string[] = [];
  let withdrawn = 0;
  let kicked = 0;
  let current: WebSocket | undefined;
  relay.wss.on('connection', (socket, request) => {
    if (request.headers.authorization !== 'Bearer synthetic-host') return;
    connections.push(String(request.headers['x-test-from']));
    if (current?.readyState === WebSocket.OPEN) { kicked++; current.close(4409, 'replaced'); }
    current = socket;
  });
  let health: http.Server | null = null;
  const endpointFile = path.join(profile, 'host-endpoint.json');

  const credentials: RevocableEdgeCredentialStore = {
    async read() {
      return { mode: 'self-hosted-relay', deviceName: 'Computer', relayId: 'local', deviceId: 'host', ownerPublicKey: '',
        baseUrl: relay.url.replace('ws:', 'http:'), wsUrl: relay.url, credential: 'synthetic-host' };
    },
    async write() {},
    async clear() { withdrawn++; },
  };
  let server: RemoteDaemonServer | null = null;
  let edge: RemoteDaemonEdgeManager | null = null;
  let checkHost: () => void = () => {};
  let checks = 0;
  async function startService(knowsHost = true): Promise<void> {
    server = new RemoteDaemonServer({ rootDir, initialSettings: settings, adapter: {
      platform: 'darwin', canControl: async () => true, listDisplays: async () => [display],
    } });
    edge = new RemoteDaemonEdgeManager({ daemon: server, credentialStore: credentials,
      createWebSocket: address => new WebSocket(address, { headers: { authorization: 'Bearer synthetic-host', 'x-test-from': 'service' } }),
    });
    server.attachEdgeManager(edge);
    await server.start();
    const manager = edge;
    if (knowsHost) await watchHostPresence({
      ownsRelay: createHostPresence(profile, { timeout: () => busy ? AbortSignal.abort() : AbortSignal.timeout(1_500) }), yieldNetwork: yielding => { manager.yieldNetwork(yielding); checks++; },
      every: check => { checkHost = check; return () => {}; },
    });
    await edge.startFromEnvOrStore();
  }
  async function stopService(): Promise<void> {
    edge?.dispose();
    await server?.close();
    server = null;
  }

  let held: string | null = null;
  let busy = false;
  let accepted = true;
  let bridge: RemoteDaemonBridgeClient | null = null;
  let desktop: HostRemoteDesktop | null = null;
  let link: ReturnType<typeof createHostDeviceLink> | null = null;
  let joinService: () => Promise<void> = async () => {};
  let unlockWindow: ReturnType<HostRemoteDesktopPorts['unlockWindow']> = null;
  async function openHost(): Promise<void> {
    health = http.createServer((_request, response) =>
      response.end(JSON.stringify({ service: 'cindy-host', ...(link?.ownsRelayConnection() ? { relay: true } : {}) })));
    health.listen(0, '127.0.0.1');
    await once(health, 'listening');
    fs.writeFileSync(endpointFile, JSON.stringify({
      pid: process.pid, baseUrl: `http://127.0.0.1:${(health.address() as AddressInfo).port}`,
    }));
    checkHost();
  }
  async function signIn(): Promise<void> {
    desktop = createHostRemoteDesktop({
      profile, installDir: profile, serviceName: 'cindy',
      account: () => ({ ownerId: OWNER, deviceId: 'host', realm: 'global', agentNetBase: '' }),
      savedSettings: () => ({ ...settings, agentNetEnabled: false, agentNetOnlyEncrypted: false }),
      service: () => bridge?.isConnected ? bridge : null,
      serviceOwnsConnection: async () => server !== null,
      startStandby(options) {
        options.onChange(() => {
          const service = bridge;
          if (service && options.scope() === null) void service.revokeEdgeAndWait('disabled').finally(() => service.disconnect());
        });
        joinService = async () => {
          bridge = new RemoteDaemonBridgeClient({
            rootDir, kind: 'desktop', desktopStandby: true, appVersion: 'test',
            onInvoke: async () => { throw new Error('DESKTOP_ONLY'); },
            onDisconnected: () => { bridge = null; options.onActivity(); },
          });
          await bridge.connect();
          options.onActivity();
        };
        return Object.assign(() => { bridge?.disconnect(); bridge = null; }, { settled: async () => {} });
      },
      turn: () => ({ provision: async config => config, revoke: async () => {}, settled: async () => {} }),
      loadIce: async () => ({ kind: 'stun' }), unlockPlatform: 'darwin', unlockWindow: () => unlockWindow, stopCommands() {}, activityChanged() {}, permissionsNeeded() {},
    });
    link = createHostDeviceLink({
      ...idlePorts,
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', remoteDesktop: desktop, agentNet,
      getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => accepted,
      invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {}, profileHold: () => held,
      createWebSocket: (address, headers) => new WebSocket(address, { headers: { ...headers, 'x-test-from': 'host' } }),
    });
    checkHost();
    await Promise.resolve();
  }
  async function startHost(): Promise<void> {
    await openHost();
    await signIn();
  }
  async function stopHost(): Promise<void> {
    await desktop?.close(5_000);
    await link?.stop();
    fs.rmSync(endpointFile, { force: true });
    health?.closeAllConnections();
    health?.close();
    desktop = null;
    link = null;
    health = null;
  }

  const phone = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'Phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false, busy: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  phone.start();
  t.after(async () => {
    phone.stop();
    await stopHost();
    await stopService();
    await relay.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  return {
    openHost, signIn, startHost, stopHost, startService, stopService, connections, announced,
    joinService: () => joinService(),
    async settle(): Promise<void> {
      const before = checks;
      checkHost();
      await until('the service has looked for Host', () => checks > before);
    },
    get kicked() { return kicked; },
    removeFromAccount() { current!.close(4410, 'device removed'); },
    unlock(window: NonNullable<typeof unlockWindow>) {
      unlockWindow = window;
      return desktop!.request('phone', { op: 'credential', version: 1, kind: 'prepare' });
    },
    set held(reason: string | null) { held = reason; },
    set busy(value: boolean) { busy = value; },
    set accepted(value: boolean) { accepted = value; },
    get hostStatus() { return link?.state().status; },
    get removedOnSpareConnection() {
      const state = link?.state() as { agentNet?: { compatibilityIssue?: string } } | undefined;
      return state?.agentNet?.compatibilityIssue === 'device-removed';
    },
    get withdrawn() { return withdrawn; },
    get serviceOnline() { return edge?.edge != null; },
    save(patch: Partial<typeof settings>) {
      Object.assign(settings, patch);
      fs.writeFileSync(settingsFile, JSON.stringify(settings));
      return link!.setEnabled(settings.remoteControlEnabled);
    },
    async see(request: object = { op: 'capabilities' }): Promise<{ ok: boolean; enabled?: boolean; error?: string }> {
      await phone.openLink('host', { controllerName: 'Phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
      const reply = await phone.invoke('host', { channel: REMOTE_DESKTOP_CHANNEL, args: [request] }, undefined,
        { noResultCache: true }) as { ok: boolean; result?: { enabled?: boolean }; error?: { message?: string } };
      return { ok: reply.ok, enabled: reply.result?.enabled, error: reply.error?.message };
    },
  };
}

test('Host keeps its connection while the service, Host itself and the gap between them come and go', async t => {
  const c = await computer(t);
  await c.startService();
  await until('the service is online on its own', () => c.connections.length === 1);
  assert.deepEqual(c.connections, ['service']);

  await c.startHost();
  await c.settle();
  assert.equal(c.hostStatus, 'stopped');
  assert.equal((await c.see()).enabled, true, 'the service keeps answering while Host waits for it');
  c.busy = true;
  await c.settle();
  assert.equal((await c.see()).enabled, true, 'a Host too busy to answer has not taken the connection yet');
  c.busy = false;
  await c.joinService();
  await until('Host is online', () => c.hostStatus === 'online');
  await c.settle();
  assert.equal(c.serviceOnline, false);
  assert.deepEqual(c.connections, ['service', 'host']);
  assert.deepEqual(await c.see(), { ok: true, enabled: true, error: undefined });

  await c.stopService();
  await c.startService();
  assert.equal(c.serviceOnline, false);
  assert.equal(c.hostStatus, 'online');
  await c.joinService();
  assert.equal((await c.see()).enabled, true);
  assert.deepEqual(c.connections, ['service', 'host']);

  await c.stopHost();
  await c.startHost();
  await c.joinService();
  await until('the restarted Host is online', () => c.hostStatus === 'online');
  assert.equal(c.serviceOnline, false);
  assert.equal((await c.see()).enabled, true);
  assert.equal(c.connections.at(-1), 'host');
  assert.equal(c.kicked, 0);
});

test('a Host that cannot sign in leaves the computer reachable through the service until it can', async t => {
  const c = await computer(t);
  await c.startService();
  await until('the service is online on its own', () => c.connections.length === 1);
  await c.openHost();
  await c.settle();
  assert.equal(c.serviceOnline, true);
  assert.equal((await c.see()).enabled, true);

  await c.stopService();
  await c.startService();
  await until('the restarted service is online', () => c.connections.length === 2);
  assert.equal((await c.see()).enabled, true);

  c.accepted = false;
  await c.signIn();
  await c.settle();
  assert.equal(c.serviceOnline, true, 'an account that was not accepted does not take the connection');
  assert.equal((await c.see()).enabled, true);
  c.accepted = true;
  await c.joinService();
  await until('Host is online', () => c.hostStatus === 'online');
  assert.equal((await c.see()).enabled, true);
  assert.deepEqual(c.connections, ['service', 'service', 'host']);
  assert.equal(c.kicked, 0);
});

test('a service from before the switch keeps serving until it joins Host, and neither pushes the other off', async t => {
  const c = await computer(t);
  await c.startService(false);
  await until('the older service is online', () => c.connections.length === 1);
  await c.startHost();
  assert.equal((await c.see()).enabled, true);
  assert.equal(c.hostStatus, 'stopped');
  await c.joinService();
  await until('Host is online', () => c.hostStatus === 'online');
  assert.equal(c.serviceOnline, false);
  assert.equal((await c.see()).enabled, true);
  assert.deepEqual(c.connections, ['service', 'host']);
  assert.equal(c.kicked, 0);
});

test('other devices are told whether remote desktop is on, and lose it the moment it is turned off or they are removed', async t => {
  const c = await computer(t);
  await c.startService();
  await c.startHost();
  await c.joinService();
  await until('Host is online', () => c.hostStatus === 'online');
  assert.equal(c.announced.at(-1), true);
  assert.equal((await c.see()).enabled, true);
  assert.match((await c.see({ op: 'credential', version: 1, kind: 'prepare' })).error ?? '', /CREDENTIAL_UNLOCK_UNAVAILABLE/);
  assert.match((await c.see({ op: 'start', displayId: 'x', screen: { plugin: 'plugin', id: 'screen' } })).error ?? '', /DESKTOP_SCREEN_UNAVAILABLE/);

  await c.save({ remoteDesktopEnabled: false });
  await until('the change is announced', () => c.announced.at(-1) === false);
  assert.deepEqual(await c.see(), { ok: true, enabled: false, error: undefined });
  await c.save({ remoteDesktopEnabled: true });
  await until('the change is announced again', () => c.announced.at(-1) === true);
  assert.equal((await c.see()).enabled, true);

  c.held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held for this test';
  assert.equal((await c.see()).ok, false);
  c.held = null;
  assert.equal((await c.see()).enabled, true);

  await c.save({ revokedControllers: ['phone'] });
  await assert.rejects(c.see());
  assert.deepEqual(c.connections.filter(from => from === 'host'), ['host']);
  assert.equal(c.kicked, 0);
});

test('updating Cindy keeps the computer reachable throughout, and turning it off or removing a device still works at once', async t => {
  const c = await computer(t);
  await c.startService();
  await c.startHost();
  await c.joinService();
  await until('Host is online', () => c.hostStatus === 'online');
  assert.equal((await c.see()).enabled, true);

  await c.stopHost();
  await c.settle();
  await until('the service takes over while Cindy is replaced', () => c.serviceOnline);
  assert.equal((await c.see()).enabled, true);

  await c.startHost();
  assert.equal((await c.see()).enabled, true);
  await c.joinService();
  await until('the updated Host is online', () => c.hostStatus === 'online');
  await c.stopService();
  await c.startService();
  await c.joinService();
  assert.equal(c.serviceOnline, false);
  assert.equal((await c.see()).enabled, true);
  assert.equal(c.kicked, 0);

  await c.save({ remoteDesktopEnabled: false });
  assert.equal((await c.see()).enabled, false);
  await c.save({ remoteDesktopEnabled: true });
  assert.equal((await c.see()).enabled, true);
  await c.save({ revokedControllers: ['phone'] });
  await assert.rejects(c.see());
  assert.equal(c.kicked, 0);
});

test('turning remote desktop on for the first time after the switch needs no restart', async t => {
  const c = await computer(t, { remoteDesktopEnabled: false });
  await c.startHost();
  await until('Host is online', () => c.hostStatus === 'online');
  assert.equal(c.announced.at(-1), false);
  await c.save({ remoteDesktopEnabled: true });
  await c.startService();
  await c.joinService();
  await until('the change is announced', () => c.announced.at(-1) === true);
  assert.equal((await c.see()).enabled, true);
  assert.deepEqual(c.connections, ['host']);
});

test('a computer whose identity was refused does not offer remote desktop to other devices', async t => {
  const c = await computer(t, { agentNetEnabled: true }, agentNetPorts(async () => {
    throw Object.assign(new Error('refused for this test'), { code: 'DEVICE_REVOKED' });
  }));
  await c.startHost();
  await until('Host is online without Agent-Net', () => c.hostStatus === 'online');
  assert.equal(c.announced.at(-1), false);
});

test('the service gets a renewed identity without the account token, and nothing after a sign-out', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-desktop-credential-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), JSON.stringify({
    remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [], agentNetEnabled: true,
  }));
  const { root, bootstrap } = createPrivateNetwork('Test network', generateIdentity('test-root'));
  let signedIn = true;
  let claimed = false;
  let lifetimeMs = 60 * 60_000;
  let bound!: HostRemoteDesktopLink;
  const agentNet = agentNetPorts(async (_base, body) => ({
    rootPublicKey: bootstrap.rootPublicKey,
    certificate: issueCertificate(root, { networkId: 'account:test', subject: OWNER, role: 'member', lifetimeMs,
      identity: body as { deviceId: string; signingKey: string; transportKey: string } }),
  }));
  const host = createHostDeviceLink({
    ...idlePorts,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
    getWsUrl: () => 'ws://127.0.0.1:1', getToken: async () => 'synthetic-account-token', canRegister: () => signedIn,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createWebSocket: () => assert.fail('unexpected connection'),
    remoteDesktop: {
      bind: link => { bound = link; }, mayConnect: () => false, claimsConnection: () => claimed, request: async () => assert.fail(), settingsChanged() {},
      signalingLost() {}, stop: async () => {},
    },
    agentNet,
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  assert.equal(host.ownsRelayConnection(), false);
  claimed = true;
  assert.equal(host.ownsRelayConnection(), true);
  assert.equal(await bound.edgeConfig(), null);
  await createAgentNetNode({ ...agentNet, enabled: () => true, current: () => true }).member();
  lifetimeMs = 7 * 24 * 60 * 60_000;
  const renewed = await bound.edgeConfig();
  assert.equal(renewed?.mode, 'agent-net');
  assert.ok(renewed.mode === 'agent-net' && renewed.certificate.expiresAt - Date.now() > 6 * 24 * 60 * 60_000);
  assert.equal(JSON.stringify(renewed).includes('synthetic-account-token'), false);
  assert.equal('fallbackWsUrl' in renewed, false);
  signedIn = false;
  assert.equal(await bound.edgeConfig(), null);
  assert.equal(host.ownsRelayConnection(), false);
});

test('a password unlock ends the moment this computer is removed from the account', { timeout: 30_000 }, async t => {
  const f = await computer(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  await f.startHost();
  await until('Host is online', () => f.hostStatus === 'online');
  const asked: unknown[] = [];
  let ended = '';
  f.unlock(silentWindow(asked))
    .catch((error: Error) => { ended = error.message; });
  f.removeFromAccount();
  await until('the unlock has ended', () => ended !== '');
  assert.equal(ended, 'CREDENTIAL_CANCELLED');
  assert.deepEqual(asked, ['request', 'close']);
});

function silentWindow(asked: unknown[]): NonNullable<ReturnType<HostRemoteDesktopPorts['unlockWindow']>> {
  return {
    async call({ action }, signal) {
      asked.push(action);
      if (action !== 'close') await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
      return true;
    },
  };
}

function noAgentNet(): AgentNet {
  return agentNetPorts(async () => { throw new Error('NO_NETWORK'); });
}

test('a password unlock ends when only the spare connection hears of the removal, and works again once it is back', { timeout: 30_000 }, async t => {
  const c = await computer(t, { agentNetEnabled: true }, noAgentNet());
  t.mock.timers.enable({ apis: ['setInterval'] });
  await c.startHost();
  await until('the spare connection is up', () => c.connections.length === 1);
  const asked: unknown[] = [];
  let ended = '';
  const unlock = () => {
    ended = '';
    c.unlock(silentWindow(asked))
      .catch((error: Error) => { ended = error.message; });
  };
  unlock();
  c.removeFromAccount();
  await until('the unlock has ended', () => ended !== '');
  assert.equal(ended, 'CREDENTIAL_CANCELLED');
  unlock();
  await until('a new unlock is refused', () => ended !== '');
  assert.equal(ended, 'DESKTOP_UNAVAILABLE');
  await c.save({ remoteControlEnabled: false });
  await c.save({ remoteControlEnabled: true });
  await until('the spare connection is back', () => c.connections.length === 2 && !c.removedOnSpareConnection);
  unlock();
  await until('the window is asked again', () => asked.length === 3);
  assert.deepEqual(asked, ['request', 'close', 'request']);
  assert.equal(ended, '');
});

test('a removal that only the spare connection heard of no longer counts once Agent-Net is turned off and the computer is online', { timeout: 30_000 }, async t => {
  const c = await computer(t, { agentNetEnabled: true }, noAgentNet());
  t.mock.timers.enable({ apis: ['setInterval'] });
  await c.startHost();
  await until('the spare connection is up', () => c.connections.length === 1);
  c.removeFromAccount();
  await until('the spare connection hears of the removal', () => c.removedOnSpareConnection);
  await c.save({ agentNetEnabled: false });
  await until('Host is online without Agent-Net', () => c.hostStatus === 'online');
  const asked: unknown[] = [];
  c.unlock(silentWindow(asked)).catch(() => {});
  await until('the window is asked', () => asked.length === 1);
  assert.equal(c.announced.at(-1), true);
});

test('remote desktop is withdrawn when only the spare connection hears of the removal, and works again once it is back', { timeout: 30_000 }, async t => {
  const c = await computer(t, { agentNetEnabled: true }, noAgentNet());
  t.mock.timers.enable({ apis: ['setInterval'] });
  await c.startService();
  await until('the service is online on its own', () => c.connections.length === 1);
  await c.startHost();
  await c.settle();
  await c.joinService();
  await until('the spare connection is up', () => c.connections.length === 2);
  await c.settle();
  assert.equal((await c.see()).enabled, true);
  assert.equal(c.withdrawn, 0);
  c.removeFromAccount();
  await until('the service has lost its permission', () => c.withdrawn > 0);
  await c.settle();
  assert.equal(c.serviceOnline, false);
  await c.save({ remoteControlEnabled: false });
  await c.save({ remoteControlEnabled: true });
  await until('the spare connection is back', () => c.connections.length === 3 && !c.removedOnSpareConnection);
  await c.joinService();
  assert.equal((await c.see()).enabled, true);
  assert.deepEqual(c.connections, ['service', 'host', 'host']);
});
