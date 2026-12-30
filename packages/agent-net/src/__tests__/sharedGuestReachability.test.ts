import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { DeviceLinkClient, PROTOCOL_VERSION, REQUEST_NOT_SENT, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';

type GrantKind = 'shared-task' | 'provider-share';

async function openGuest(kind: GrantKind) {
  vi.useFakeTimers();
  const host = generateIdentity('m-host'), guest = generateIdentity('a-phone');
  const { bootstrap } = createPrivateNetwork('Shared', host);
  const grant = createDelegation(host, bootstrap.ownerCertificate, { kind, resourceId: 'resource', guest,
    scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 } });
  const device = { certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: true, capabilities: [] };
  const makeUplink = () => Object.assign(new EventEmitter(), { kind: 'agent-net' as const, devices: [device], delegations: [grant],
    send() {}, presence() {}, onDatagram() {}, close() {} });
  let uplink = makeUplink(), relayReachable = true;
  const dials: Array<(error: Error) => void> = [];
  const hello = { deviceName: 'Phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false };
  const client = new DeviceLinkClient({
    scopedPeersOnly: true, getHello: () => hello, getWsUrl: () => 'wss://relay.example.test', getToken: async () => 'guest',
    createWebSocket: () => AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', identity: guest, certificate: bootstrap.ownerCertificate,
        rootPublicKey: bootstrap.rootPublicKey, delegation: grant,
        connect: async () => { if (!relayReachable) throw new Error('offline'); return uplink = makeUplink(); } },
      userId: 'guest-account', scoped: true,
      bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
        connect: () => new Promise((_resolve, reject) => { dials.push(reject); }) }) },
    }),
  });
  const routes: string[] = [];
  client.onPeerRouteStateChanged(change => { routes.push(change.state); });
  client.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(client.getStatus()).toBe('online');
  const peer = kind === 'shared-task' ? sharedTaskHostPeer('resource', host.deviceId) : providerShareHostPeer('resource', host.deviceId);
  return {
    client, routes,
    loseOwnLink: () => { relayReachable = false; uplink.emit('close', 1006); },
    restoreOwnLink: () => { relayReachable = true; },
    listHost: (online: boolean) => { device.online = online; uplink.emit('directory'); },
    async open(rejectDialAfterMs = 0) {
      let code: unknown, message = '';
      void client.openLink(peer, { controllerName: 'Phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' })
        .then(() => { code = 'opened'; }, (error: { code?: unknown; message: string }) => { code = error.code; message = error.message; });
      await vi.advanceTimersByTimeAsync(rejectDialAfterMs);
      return async () => {
        for (let i = 0; i < 40 && code === undefined; i++) {
          for (const reject of dials.splice(0)) reject(new Error('NATIVE_CONNECT_TIMEOUT'));
          await vi.advanceTimersByTimeAsync(1_000);
        }
        expect(message.includes(REQUEST_NOT_SENT)).toBe(code === 'NOT_CONNECTED');
        return code;
      };
    },
    dispose: () => { client.stop(); vi.useRealTimers(); },
  };
}

it.each([
  ['shared-task', 'own link down', 'NOT_CONNECTED'],
  ['shared-task', 'dial times out', 'NOT_CONNECTED'],
  ['shared-task', 'host listed offline', 'DEVICE_OFFLINE'],
  ['provider-share', 'own link down', 'DEVICE_OFFLINE'],
  ['provider-share', 'dial times out', 'DEVICE_OFFLINE'],
  ['provider-share', 'host listed offline', 'DEVICE_OFFLINE'],
] as const)('%s guest with %s fails its request as %s', async (kind, situation, expected) => {
  const h = await openGuest(kind);
  try {
    const result = await h.open();
    if (situation === 'own link down') h.loseOwnLink();
    if (situation === 'host listed offline') h.listHost(false);
    expect(await result()).toBe(expected);
    expect(h.routes.includes('offline')).toBe(expected === 'DEVICE_OFFLINE');
  } finally { h.dispose(); }
});

it('reports the host as offline once the guest is connected again and the directory says so', async () => {
  const h = await openGuest('shared-task');
  try {
    const first = await h.open();
    h.loseOwnLink();
    expect(await first()).toBe('NOT_CONNECTED');
    h.restoreOwnLink();
    await vi.advanceTimersByTimeAsync(60_000);
    h.listHost(false);
    expect(await (await h.open())()).toBe('DEVICE_OFFLINE');
    h.listHost(true);
    expect(await (await h.open())()).toBe('NOT_CONNECTED');
  } finally { h.dispose(); }
});

it('still knows the request was not sent when a slow dial fails after the open was repeated', async () => {
  const h = await openGuest('shared-task');
  try { expect(await (await h.open(6_000))()).toBe('NOT_CONNECTED'); } finally { h.dispose(); }
});
