import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, delegationPayload, generateIdentity, signature,
  verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';
import { ChannelEvents } from '../types.js';

it.each([
  'valid', 'same-signing-key', 'same-transport-key', 'both-keys', 'unscoped', 'missing',
  'expired', 'forged', 'wrong-task', 'wrong-member', 'wrong-guest',
] as const)('checks the complete delegated identity before admitting a same-ID shared-task guest: %s', async scenario => {
  const host = generateIdentity('same-device');
  const keys = generateIdentity(host.deviceId);
  const guest = { ...keys,
    ...(['same-signing-key', 'both-keys'].includes(scenario) ? { signingKey: host.signingKey } : {}),
    ...(['same-transport-key', 'both-keys'].includes(scenario) ? { transportKey: host.transportKey } : {}),
  };
  const { bootstrap } = createPrivateNetwork('Self-peer fixture', host);
  const requested = createDelegation(host, bootstrap.ownerCertificate, {
    kind: 'shared-task', resourceId: 'task', guest,
    scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 },
  });
  const plain = { ...requested,
    ...(scenario === 'unscoped' ? { scope: undefined } : {}),
    ...(scenario === 'expired' ? { issuedAt: requested.issuedAt - 120_000, expiresAt: Date.now() - 1 } : {}),
    ...(scenario === 'wrong-task' ? { resourceId: 'other-task' } : {}),
    ...(scenario === 'wrong-member' ? { scope: { ...requested.scope!, memberId: 'other-member' } } : {}),
    ...(scenario === 'wrong-guest' ? { guestSigningKey: generateIdentity(host.deviceId).signingKey } : {}),
  };
  const grant = { ...plain, signature: signature(host.signingPrivateKey, delegationPayload(plain)) };
  if (scenario === 'forged') grant.signature = signature(keys.signingPrivateKey, delegationPayload(plain));
  expect(verifyDelegation(bootstrap.rootPublicKey, grant)).toBe(!['expired', 'forged'].includes(scenario));
  const uplink = Object.assign(new EventEmitter(), {
    kind: 'agent-net' as const,
    devices: [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: false, remoteControlEnabled: true, capabilities: [] }],
    delegations: scenario === 'missing' ? [] : [grant],
    send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const events = new ChannelEvents();
  const close = vi.fn(() => events.close());
  const connect = vi.fn(async () => ({ remoteId: Buffer.from(host.transportKey, 'base64url').toString('hex'),
    send() {}, close, onData: events.onData.bind(events), onClose: events.onClose.bind(events), path: () => 'relay' as const,
  }));
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', identity: guest, certificate: bootstrap.ownerCertificate,
      rootPublicKey: bootstrap.rootPublicKey, delegation: scenario === 'unscoped' ? grant : requested, connect: async () => uplink },
    userId: 'guest-account', scoped: true,
    bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }) },
  });
  const peer = sharedTaskHostPeer('task', host.deviceId);
  try {
    if (scenario === 'valid') {
      expect(verifyDelegation(bootstrap.rootPublicKey, grant)).toBe(true);
      expect(socket.scopedPeerTarget(peer)?.relayId).toBe(host.deviceId);
      expect(socket.scopedPeerTarget(sharedTaskHostPeer('other-task', host.deviceId))).toBeNull();
      await socket.dial(host.deviceId);
      expect(connect).toHaveBeenCalledTimes(1);
      uplink.delegations = [];
      uplink.emit('directory');
      expect(close).toHaveBeenCalled();
      expect(socket.pathTo(host.deviceId)).toBeNull();
    }
    expect(socket.scopedPeerTarget(peer)).toBeNull();
    await expect(socket.dial(host.deviceId)).rejects.toThrow('UNAUTHORIZED_PEER');
    expect(connect).toHaveBeenCalledTimes(scenario === 'valid' ? 1 : 0);
  } finally { socket.close(); }
});

it('continues refusing an ordinary nondelegated self connection', async () => {
  const { bootstrap, identity } = createPrivateNetwork('Ordinary self fixture');
  const connect = vi.fn();
  const uplink = Object.assign(new EventEmitter(), { kind: 'agent-net' as const,
    devices: [{ certificate: bootstrap.ownerCertificate, name: 'Self', online: false, remoteControlEnabled: true, capabilities: [] }],
    delegations: [], send() {}, presence() {}, onDatagram() {}, close() {},
  });
  const socket = await AgentNetSocket.openWithBindings({
    client: { base: 'https://relay.example.test', identity, certificate: bootstrap.ownerCertificate,
      rootPublicKey: bootstrap.rootPublicKey, connect: async () => uplink }, userId: bootstrap.ownerCertificate.subject,
    bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({ id: 'local', dial: {}, connect, close: async () => undefined }) },
  });
  try {
    await expect(socket.dial(identity.deviceId)).rejects.toThrow('UNAUTHORIZED_PEER');
    expect(connect).not.toHaveBeenCalled();
  } finally { socket.close(); }
});
