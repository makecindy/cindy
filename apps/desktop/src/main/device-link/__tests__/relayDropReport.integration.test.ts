import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { routeSessionPeers, type AgentNetSessionLinks } from '@cindy/agent-net';
import { RoutedDeviceLinkClient, issueRelayDeviceCert, sharedTaskHostPeer, type DeviceLinkClientOptions } from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { createDeviceCredential, initializeRelay, startRelayServer } from '@cindy/device-link-relay';
import { StructuredDiagnosticsReporter } from '@cindy/maker-shared/diagnostic-events';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { setStructuredDiagnosticRecorder } from '../../log-upload/diagnosticSink';
import type { DeviceLinkIpcDeps } from '../ipc';
import { createDeviceLinkIpcDiagnostics } from '../ipcDiagnostics';
import { observePrimaryRelay } from '../relayDropObservation';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function startRelay() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-drop-'));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const owner = createDeviceCredential(), relayId = randomUUID();
  await initializeRelay({
    dataDir, name: 'Unit relay', relayId, ownerUserId: 'unit-user', ownerDeviceId: 'unit-device', ownerDeviceName: 'Unit',
    ownerCredentialHash: owner.credentialHash, ownerPublicKey: jwk.x!,
    ownerCert: issueRelayDeviceCert(nodeRelayAuthCrypto, jwk.d!,
      { relayId, deviceId: 'unit-device', publicKey: jwk.x!, role: 'owner', issuedAt: 1 }),
  });
  const relay = await startRelayServer({ dataDir, port: 0 });
  cleanup.push(() => relay.close());
  return { relay, credential: owner.credential };
}

function connect(url: string, credential: string) {
  const options: DeviceLinkClientOptions = {
    getWsUrl: () => `${url.replace(/^http/, 'ws')}/api/device-link/ws`,
    getToken: async () => credential,
    authorizationScheme: 'CindyRelay',
    getHello: () => ({ deviceName: 'Unit', platform: 'test', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    timing: { reconnectBaseMs: 60_000, reconnectMaxMs: 60_000 },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const client = new RoutedDeviceLinkClient(options, { active: () => false, options });
  cleanup.push(() => client.stop());
  return { client };
}

const noSessions = { ownsOutbound: () => false, knows: () => false, ownsGeneration: () => false } as unknown as AgentNetSessionLinks;

async function report(client: RoutedDeviceLinkClient, peer: string) {
  const reporter = new StructuredDiagnosticsReporter({
    storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
    getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
    now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
  });
  await reporter.start();
  setStructuredDiagnosticRecorder(input => reporter.record(input));
  const primary = routeSessionPeers(client, noSessions);
  const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), undefined, deviceId => observePrimaryRelay(primary, deviceId, () => null));
  cleanup.push(() => diagnostics.flush());
  const channel = 'maker:remote-resources:list';
  const observed = diagnostics.forWindow({
    invoke: (deviceId: string, name: string, args: unknown[]) => client.invoke(deviceId, { channel: name, args }),
  } as unknown as DeviceLinkIpcDeps, 1);
  await expect(observed.invoke(peer, channel, [{ collectionId: 'teammates' }])).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  return reporter.peekQueue().map(({ event }) => event);
}

const RELAY_FIELDS = ['code', 'connection', 'stage', 'transport'];

it('reports a connection taken over by a second program with the same identity', async () => {
  const { relay, credential } = await startRelay();
  const { client } = connect(relay.localUrl, credential);
  client.start();
  await client.waitUntilOnline(3_000);
  const second = connect(relay.localUrl, credential).client;
  second.start();
  await second.waitUntilOnline(3_000);
  await vi.waitFor(() => expect(client.getStatus()).not.toBe('online'));
  const [event] = await report(client, 'peer-device');
  expect(event).toMatchObject({ code: 'SYNC_NOT_CONNECTED',
    meta: { reason: 'NOT_CONNECTED', code: 'RELAY_REPLACED', connection: 'CLOSE_4409', stage: 'ONLINE_UNDER_10S', transport: 'relay' } });
});

it('leaves the relay fields out for a shared task that uses its own connection', async () => {
  const { relay, credential } = await startRelay();
  const { client } = connect(relay.localUrl, credential);
  const scoped = connect(relay.localUrl, credential).client;
  client.registerScopedConnection({ kind: 'shared-task', resourceId: 'unit-task' }, scoped);
  client.start();
  await client.waitUntilOnline(3_000);
  await client.connectionFor(sharedTaskHostPeer('unit-task', 'peer-device')).waitUntilOnline(3_000);
  await relay.close();
  await vi.waitFor(() => expect([client.getStatus(), scoped.getStatus()]).not.toContain('online'));
  const [event] = await report(client, sharedTaskHostPeer('unit-task', 'peer-device'));
  expect(event).toMatchObject({ code: 'SYNC_NOT_CONNECTED', meta: { reason: 'NOT_CONNECTED' } });
  for (const field of RELAY_FIELDS) expect(event?.meta).not.toHaveProperty(field);
  const [primary] = await report(client, 'peer-device');
  expect(Object.keys(primary?.meta ?? {})).toEqual(expect.arrayContaining(RELAY_FIELDS));
});

it('reports a removed device as stopped, without a close code', async () => {
  const { relay, credential } = await startRelay();
  const { client } = connect(relay.localUrl, credential);
  client.start();
  await client.waitUntilOnline(3_000);
  await relay.close({ retire: true });
  await vi.waitFor(() => expect(client.getStatus()).toBe('stopped'));
  const [event] = await report(client, 'peer-device');
  expect(event?.meta).toMatchObject({ code: 'RELAY_STOPPED' });
  expect(event?.meta).not.toHaveProperty('connection');
});
