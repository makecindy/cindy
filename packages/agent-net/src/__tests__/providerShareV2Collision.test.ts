import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { PROTOCOL_VERSION, providerShareHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { ChannelEvents } from '../types.js';

// Regression: exercise the real scoped socket with separately signed identities
// and a provider grant. Only the relay I/O and channel are in memory.
it.each(['guest-device', 'host-device'])('connects an authorized V2 provider guest and honors revocation (%s)', async guestId => {
  const host = generateIdentity('host-device');
  const guest = generateIdentity(guestId);
  const { bootstrap } = createPrivateNetwork('Local V2 share', host);
  const delegation = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 }, guest,
  });
  expect(verifyDelegation(bootstrap.rootPublicKey, delegation)).toBe(true);
  expect(guest.signingKey).not.toBe(host.signingKey);
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: false, remoteControlEnabled: true, capabilities: [] }],
    delegations: [delegation],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const channelEvents = new ChannelEvents();
  const send = vi.fn();
  const connect = vi.fn(async () => ({
    remoteId: Buffer.from(host.transportKey, 'base64url').toString('hex'),
    send, onData: channelEvents.onData.bind(channelEvents), onClose: channelEvents.onClose.bind(channelEvents),
    close: () => channelEvents.close(), path: () => 'relay' as const,
  }));
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', identity: guest, certificate: delegation.issuerCertificate,
      rootPublicKey: bootstrap.rootPublicKey, delegation, connect: async () => uplink },
    userId: 'guest-account', scoped: true,
    bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({
      id: 'local', dial: {}, connect, close: async () => undefined,
    }) },
  });
  try {
    const peer = providerShareHostPeer('share-1', host.deviceId);
    expect(socket.scopedPeerTarget(providerShareHostPeer('other-share', host.deviceId))).toBeNull();
    expect(socket.scopedPeerTarget(peer)?.relayId).toBe(host.deviceId);
    await socket.dial(host.deviceId);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(socket.pathTo(host.deviceId)).toBe('relay');
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false,
    } }));
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'share-link', dst: host.deviceId,
      providerShare: { shareId: 'share-1', target: { role: 'host' } }, payload: {},
    }));
    expect(send.mock.calls.map(([bytes]) => JSON.parse(Buffer.from(bytes).subarray(4).toString()))).toContainEqual(expect.objectContaining({
      kind: 'link-open', id: 'share-link',
      providerShare: { shareId: 'share-1', source: { role: 'guest', memberId: 'member-1' }, target: { role: 'host' } },
    }));
    uplink.delegations = [];
    uplink.emit('directory');
    expect(socket.scopedPeerTarget(peer)).toBeNull();
    expect(socket.pathTo(host.deviceId)).toBeNull();
    await expect(socket.dial(host.deviceId)).rejects.toThrow('UNAUTHORIZED_PEER');
    expect(connect).toHaveBeenCalledTimes(1);
  } finally { socket.close(); }
});
