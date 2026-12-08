import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { AgentNetSocket } from '../portableSocket.js';

it.each(['signing key', 'transport key', 'expired grant', 'ordinary peer'] as const)(
  'refuses to dial a colliding device ID (%s)', async reason => {
    const host = generateIdentity('same-device');
    const guest = generateIdentity(host.deviceId);
    if (reason === 'signing key') Object.assign(guest, { signingKey: host.signingKey, signingPrivateKey: host.signingPrivateKey });
    if (reason === 'transport key') Object.assign(guest, { transportKey: host.transportKey, transportPrivateKey: host.transportPrivateKey });
    const { bootstrap, root } = createPrivateNetwork('Shared task', host);
    const certificate = bootstrap.ownerCertificate;
    const grant = createDelegation(host, certificate, {
      kind: 'shared-task', resourceId: 'task', guest,
      scope: { memberId: 'member', guestSubject: 'guest-account', memberVersion: 1 },
      ...(reason === 'expired grant' ? { now: Date.now() - 2000, lifetimeMs: 1000 } : {}),
    });
    const ordinary = reason === 'ordinary peer';
    expect(verifyDelegation(bootstrap.rootPublicKey, grant)).toBe(reason !== 'expired grant');
    const uplink = Object.assign(new EventEmitter(), {
      kind: 'agent-net' as const,
      devices: [{ certificate, name: 'Host', online: false, remoteControlEnabled: true, capabilities: [] }],
      delegations: ordinary ? [] : [grant],
      send() {}, presence() {}, onDatagram() {}, close() {},
    });
    const connect = vi.fn();
    const socket = await AgentNetSocket.openWithBindings({
      client: { base: 'https://relay.example.test', identity: guest, rootPublicKey: bootstrap.rootPublicKey,
        certificate: ordinary ? issueCertificate(root, { networkId: bootstrap.networkId, subject: certificate.subject, identity: guest, role: 'member' }) : certificate,
        delegation: ordinary ? undefined : grant, connect: async () => uplink },
      userId: ordinary ? certificate.subject : 'guest-account', scoped: !ordinary,
      bindings: { verifyCertificate, verifyDelegation, createTransport: async () => ({
        id: 'guest', dial: {}, connect, close: async () => undefined,
      }) },
    });
    try {
      expect(socket.scopedPeerTarget(sharedTaskHostPeer('task', host.deviceId))).toBeNull();
      await expect(socket.dial(host.deviceId)).rejects.toThrow('UNAUTHORIZED_PEER');
      expect(connect).not.toHaveBeenCalled();
    } finally { socket.close(); }
  });
