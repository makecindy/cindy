import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, delegationPayload, generateIdentity, issueCertificate, signature,
  verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { PROTOCOL_VERSION, providerShareHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { ChannelEvents } from '../types.js';

// V2 unit regression: a guest and an authorized owner or executor can have
// the same device ID and distinct keys. Exercise real scoped dialing and
// revocation with in-memory relay I/O and channels.
it.each([
  { target: 'owner', matchingId: false },
  { target: 'owner', matchingId: true },
  { target: 'executor', matchingId: false },
  { target: 'executor', matchingId: true },
])('connects an authorized V2 provider guest and honors revocation ($target, matching ID: $matchingId)', async ({ target, matchingId }) => {
  const host = generateIdentity('host-device');
  const endpoint = target === 'executor' ? generateIdentity('executor-device') : host;
  const guest = generateIdentity(matchingId ? endpoint.deviceId : 'guest-device');
  const { bootstrap, root } = createPrivateNetwork('Local V2 share', host);
  const ownerGrant = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'provider-share', resourceId: 'share-1',
    scope: { memberId: 'member-1', guestSubject: 'guest-account', memberVersion: 1 }, guest,
  });
  let certificate = bootstrap.ownerCertificate;
  let delegation = ownerGrant;
  if (target === 'executor') {
    certificate = issueCertificate(root, {
      networkId: bootstrap.networkId, subject: bootstrap.ownerCertificate.subject, identity: endpoint,
      role: 'member', now: ownerGrant.issuedAt,
    });
    const endorsed = { ...ownerGrant, executors: [{ certificate, generation: 'executor-generation', expiresAt: ownerGrant.expiresAt }] };
    delegation = { ...endorsed, signature: signature(host.signingPrivateKey, delegationPayload(endorsed)) };
  }
  expect(verifyDelegation(bootstrap.rootPublicKey, delegation)).toBe(true);
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [{ certificate, name: target, online: false, remoteControlEnabled: true, capabilities: [] }],
    delegations: [delegation],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const channelEvents = new ChannelEvents();
  const send = vi.fn();
  const connect = vi.fn(async () => ({
    remoteId: Buffer.from(endpoint.transportKey, 'base64url').toString('hex'),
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
    const peer = providerShareHostPeer('share-1', endpoint.deviceId);
    expect(socket.scopedPeerTarget(providerShareHostPeer('other-share', endpoint.deviceId))).toBeNull();
    expect(socket.scopedPeerTarget(peer)?.relayId).toBe(endpoint.deviceId);
    await socket.dial(endpoint.deviceId);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(socket.pathTo(endpoint.deviceId)).toBe('relay');
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello', payload: {
      deviceName: 'Guest', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false,
    } }));
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-open', id: 'share-link', dst: endpoint.deviceId,
      providerShare: { shareId: 'share-1', target: { role: 'host' } }, payload: {},
    }));
    expect(send.mock.calls.map(([bytes]) => JSON.parse(Buffer.from(bytes).subarray(4).toString()))).toContainEqual(expect.objectContaining({
      kind: 'link-open', id: 'share-link',
      providerShare: { shareId: 'share-1', source: { role: 'guest', memberId: 'member-1' }, target: { role: 'host' } },
    }));
    uplink.delegations = target === 'executor' ? [ownerGrant] : [];
    uplink.emit('directory');
    expect(socket.scopedPeerTarget(peer)).toBeNull();
    expect(socket.pathTo(endpoint.deviceId)).toBeNull();
    await expect(socket.dial(endpoint.deviceId)).rejects.toThrow('UNAUTHORIZED_PEER');
    expect(connect).toHaveBeenCalledTimes(1);
  } finally { socket.close(); }
});
