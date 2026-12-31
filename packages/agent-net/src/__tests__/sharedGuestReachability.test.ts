import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DeviceLinkClient, makeTransportAck, PEER_NOT_REACHED_UNSENT_MESSAGE, PROTOCOL_VERSION, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import type { PeerChannel } from '../types.js';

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
  const dials: Array<{ resolve(channel: PeerChannel): void; reject(error: Error): void }> = [];
  const written: string[] = [];
  let dialFailsAfterMs: number | null = null;
  const hostChannel = () => {
    const receive: Array<(bytes: Uint8Array) => void> = [], drops: Array<() => void> = [];
    const channel: PeerChannel = {
      remoteId: Buffer.from(host.transportKey, 'base64url').toString('hex'), path: () => 'relay', close() {},
      onData: handler => { receive.push(handler); }, onClose: handler => { drops.push(handler); },
      onStreamReset: handler => { drops.push(() => handler([])); },
      send(bytes) {
        const frame = JSON.parse(Buffer.from(bytes.subarray(4)).toString()) as { kind: string; id?: string };
        written.push(frame.id?.startsWith('other-') ? 'other' : frame.kind);
        const reply = frame.kind === 'link-open'
          ? { kind: 'link-accept', payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'host-stream' } }
          : frame.id?.startsWith('other-') ? { kind: 'invoke-result', payload: { ok: true } } : null;
        if (!reply) return;
        const body = Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, dst: guest.deviceId,
          sharedTask: { sharedTaskId: 'resource', target: { role: 'guest', memberId: 'member' } }, ...reply }));
        const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
        queueMicrotask(() => { for (const deliver of receive) deliver(Buffer.concat([head, body])); });
      },
    };
    return { channel, drop: () => { for (const drop of drops) drop(); } };
  };
  const hello = { deviceName: 'Phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false };
  let socket: AgentNetSocket | null = null;
  const client = new DeviceLinkClient({
    scopedPeersOnly: true, getHello: () => hello, getWsUrl: () => 'wss://relay.example.test', getToken: async () => 'guest',
    createWebSocket: async () => socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', identity: guest, certificate: bootstrap.ownerCertificate,
        rootPublicKey: bootstrap.rootPublicKey, delegation: grant,
        connect: async () => { if (!relayReachable) throw new Error('offline'); return uplink = makeUplink(); } },
      userId: 'guest-account', scoped: true,
      bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({ id: 'local', dial: {}, close: async () => undefined,
        connect: () => new Promise((resolve, reject) => {
          dials.push({ resolve, reject });
          if (dialFailsAfterMs !== null) setTimeout(() => reject(new Error('NATIVE_CONNECT_TIMEOUT')), dialFailsAfterMs);
        }) }) },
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
          for (const { reject } of dials.splice(0)) reject(new Error('NATIVE_CONNECT_TIMEOUT'));
          await vi.advanceTimersByTimeAsync(1_000);
        }
        expect(message === PEER_NOT_REACHED_UNSENT_MESSAGE).toBe(code === 'NOT_CONNECTED');
        return code;
      };
    },
    written,
    async exchangeOthers(count: number) {
      for (let i = 0; i < count; i++) {
        socket!.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke', id: `other-${i}`, dst: host.deviceId,
          sharedTask: { sharedTaskId: 'resource', target: { role: 'host' } }, payload: { channel: 'maker:list-sessions', args: [] } }));
        if (i % 1_000 === 999) await vi.advanceTimersByTimeAsync(1);
      }
    },
    async acknowledge(count: number) {
      for (let i = 0; i < count; i++) {
        socket!.send(JSON.stringify({ ...makeTransportAck(host.deviceId, 'host-stream', i), id: `ack-${i}`,
          sharedTask: { sharedTaskId: 'resource', target: { role: 'host' } } }));
        if (i % 1_000 === 999) await vi.advanceTimersByTimeAsync(1);
      }
    },
    failDialsAfter: (ms: number) => { dialFailsAfterMs = ms; },
    async connect() {
      const opened = client.openLink(peer, { controllerName: 'Phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' });
      await vi.advanceTimersByTimeAsync(10);
      const live = hostChannel();
      dials.splice(0).at(-1)!.resolve(live.channel);
      await vi.advanceTimersByTimeAsync(10);
      await opened;
      return live;
    },
    read() {
      void client.invoke(peer, { channel: 'local-db:sessions:get', args: ['session'] }, 180_000).catch(() => undefined);
    },
    send() {
      const outcome: { error?: { code?: string; message: string } } = {};
      void client.invoke(peer, { channel: 'maker:input:enqueue', args: ['session', { clientId: 'one' }] }, 180_000)
        .catch((error: { code?: string; message: string }) => { outcome.error = error; });
      return async () => {
        for (let i = 0; i < 150 && !outcome.error; i++) await vi.advanceTimersByTimeAsync(1_000);
        return outcome.error;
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

it.each([
  ['own link down', 500], ['own link down', 3_000], ['own link down', 6_000], ['own link down', 10_000],
  ['host unreachable', 500], ['host unreachable', 3_000], ['host unreachable', 6_000], ['host unreachable', 10_000],
] as const)('knows a message never left when %s and each dial takes %i ms to fail', async (situation, dialMs) => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.failDialsAfter(dialMs);
    if (situation === 'own link down') h.loseOwnLink();
    live.drop();
    const settled = h.send();
    expect(await settled()).toMatchObject({ code: 'NOT_CONNECTED', message: PEER_NOT_REACHED_UNSENT_MESSAGE });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});

it.each([500, 3_000, 10_000])('does not claim a message never left once it was written to a channel that then closed (dials take %i ms to fail)', async dialMs => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    const settled = h.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.written).toContain('invoke');
    h.failDialsAfter(dialMs);
    live.drop();
    const error = await settled();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
  } finally { h.dispose(); }
});

it.each(['before', 'after'] as const)('does not claim a message written %s ten thousand other requests never left', async order => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    if (order === 'after') await h.exchangeOthers(10_000);
    const settled = h.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.written).toContain('invoke');
    if (order === 'before') await h.exchangeOthers(10_000);
    expect(h.written.filter(kind => kind === 'other')).toHaveLength(10_000);
    h.failDialsAfter(3_000);
    live.drop();
    const error = await settled();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
  } finally { h.dispose(); }
});

it.each([
  ['own link down', 500], ['own link down', 3_000], ['own link down', 10_000],
  ['host unreachable', 500], ['host unreachable', 3_000], ['host unreachable', 10_000],
] as const)('knows a message behind failed reads never left when %s and each dial takes %i ms to fail', async (situation, dialMs) => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.failDialsAfter(dialMs);
    if (situation === 'own link down') h.loseOwnLink();
    live.drop();
    h.read();
    const settled = h.send();
    expect(await settled()).toMatchObject({ code: 'NOT_CONNECTED', message: PEER_NOT_REACHED_UNSENT_MESSAGE });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});

it('knows messages still waiting for a sending slot never left when a read before them fails', async () => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.failDialsAfter(500);
    live.drop();
    h.read();
    const messages = Array.from({ length: 20 }, () => h.send());
    for (const settled of messages) expect(await settled()).toMatchObject({ code: 'NOT_CONNECTED', message: PEER_NOT_REACHED_UNSENT_MESSAGE });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});

it('reports a message behind a failed read as undelivered when the directory lists the host offline', async () => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.failDialsAfter(3_000);
    live.drop();
    h.read();
    const settled = h.send();
    h.listHost(false);
    expect(await settled()).toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});

it.each([
  ['host unreachable', 500], ['host unreachable', 3_000], ['host unreachable', 10_000], ['host listed offline', 3_000],
] as const)('does not claim a written message never left because the read before it failed (%s, dials take %i ms)', async (situation, dialMs) => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.read();
    const settled = h.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.written.filter(kind => kind === 'invoke')).toHaveLength(2);
    h.failDialsAfter(dialMs);
    live.drop();
    if (situation === 'host listed offline') h.listHost(false);
    const error = await settled();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
  } finally { h.dispose(); }
});

it.each([500, 3_000, 10_000])('leaves the delivery of a written message open when the directory then lists the host offline (dials take %i ms to fail)', async dialMs => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    const settled = h.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.written.filter(kind => kind === 'invoke')).toHaveLength(1);
    h.failDialsAfter(dialMs);
    live.drop();
    h.listHost(false);
    const error = await settled();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
    expect(h.routes).toContain('offline');
  } finally { h.dispose(); }
});

it('does not vouch for a message behind a failed read once ten thousand requests were written', async () => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    await h.exchangeOthers(10_000);
    h.failDialsAfter(3_000);
    live.drop();
    h.read();
    const error = await h.send()();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
  } finally { h.dispose(); }
});

it.each([500, 3_000, 10_000])('reports a message that was never written as undelivered when the directory lists the host offline (dials take %i ms to fail)', async dialMs => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    h.failDialsAfter(dialMs);
    live.drop();
    const settled = h.send();
    h.listHost(false);
    expect(await settled()).toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});

it.each(['written', 'never written'] as const)('leaves a %s message open once ten thousand requests were written and the host is listed offline', async state => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    await h.exchangeOthers(10_000);
    h.failDialsAfter(3_000);
    if (state === 'never written') live.drop();
    const settled = h.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.written.includes('invoke')).toBe(state === 'written');
    if (state === 'written') live.drop();
    h.listHost(false);
    const error = await settled();
    expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(error?.message).not.toBe(PEER_NOT_REACHED_UNSENT_MESSAGE);
  } finally { h.dispose(); }
});

it('still reports a message that was never written as undelivered after ten thousand receipts were written', async () => {
  const h = await openGuest('shared-task');
  try {
    const live = await h.connect();
    const before = h.written.filter(kind => kind === 'push').length;
    await h.acknowledge(10_001);
    expect(h.written.filter(kind => kind === 'push').length - before).toBe(10_001);
    h.failDialsAfter(3_000);
    live.drop();
    const settled = h.send();
    h.listHost(false);
    expect(await settled()).toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(h.written).not.toContain('invoke');
  } finally { h.dispose(); }
});
