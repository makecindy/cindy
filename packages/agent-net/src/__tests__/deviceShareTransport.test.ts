import { describe, expect, it } from 'vitest';
import { createDelegation, createPrivateNetwork, generateIdentity } from '@cindy/agent-net-relay';
import { DEVICE_SHARE_CHANNEL, deviceShareGuestPeer, deviceShareHostPeer, isScopedPeer, parseDeviceSharePeer,
  providerShareHostPeer, sharedTaskHostPeer, encodeScopedEnvelope, decodeScopedEnvelope, type Envelope } from '@cindy/device-link';
import { delegatedPeerKey, delegatedPeerTarget, frameMatchesDelegation, scopedFrame } from '../scopedRoutes.js';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '../sharingInvitation.js';

const host = generateIdentity('machine'), guest = generateIdentity('visitor');
const { bootstrap } = createPrivateNetwork('Devices', host);
const grant = createDelegation(host, bootstrap.ownerCertificate, {
  kind: 'device-share', resourceId: 'resource', guest,
  scope: { memberId: 'member', guestSubject: 'person', memberVersion: 1 },
});
const owner = deviceShareHostPeer('resource', host.deviceId);
const member = deviceShareGuestPeer('resource', 'member', guest.deviceId);
const support = { sharedTask: true, providerShare: true, deviceShare: true };
const frame = (dst: string): Envelope => ({ v: 1, kind: 'invoke', id: 'request', dst, payload: { channel: DEVICE_SHARE_CHANNEL, args: [] } });

describe('device share transport', () => {
  it('keeps invitations bound to the signed resource kind and host', () => {
    const receipt = { v: 2 as const, kind: 'device-share' as const, invitation: 'A'.repeat(43), networkId: grant.networkId,
      rootPublicKey: 'A'.repeat(43), resourceId: grant.resourceId, hostDeviceId: grant.hostDeviceId, region: 'global' as const };
    const url = buildAgentNetSharingInvitation(receipt, 'https://relay.example');
    expect(parseAgentNetSharingInvitation(url, 'device-share')?.receipt).toEqual(receipt);
    expect(parseAgentNetSharingInvitation(url, 'provider-share')).toBeNull();
    expect(parseAgentNetSharingInvitation(url.replace('/device-share/', '/shared-task/'))).toBeNull();
  });

  it('does not resolve a device peer under a task, provider or different member grant', () => {
    expect(isScopedPeer(owner)).toBe(true);
    expect(parseDeviceSharePeer(member)).toEqual({ role: 'guest', shareId: 'resource', memberId: 'member', deviceId: 'visitor' });
    expect(delegatedPeerKey(grant, 'host', host.deviceId)).toBe(owner);
    expect(delegatedPeerKey(grant, 'guest', guest.deviceId)).toBe(member);
    expect(delegatedPeerTarget(grant, member, 'host')?.relayId).toBe('guest:' + grant.id);
    expect(delegatedPeerTarget(grant, owner, 'guest')?.relayId).toBe(host.deviceId);
    expect(delegatedPeerTarget(grant, deviceShareGuestPeer('resource', 'other', guest.deviceId), 'host')).toBeNull();
    expect(delegatedPeerTarget(grant, providerShareHostPeer('resource', host.deviceId), 'guest')).toBeNull();
    expect(delegatedPeerTarget(grant, sharedTaskHostPeer('resource', host.deviceId), 'guest')).toBeNull();
    expect(delegatedPeerTarget({ ...grant, kind: 'provider-share' }, member, 'host')).toBeNull();
    expect(delegatedPeerTarget({ ...grant, kind: 'shared-task' }, member, 'host')).toBeNull();
  });

  it.each(['host', 'guest'] as const)('binds %s requests to one role and one wire scope', sender => {
    const dst = sender === 'host' ? member : owner;
    const wire = encodeScopedEnvelope(sender === 'host' ? { ...frame(dst), kind: 'invoke-result' } : frame(dst), support);
    if (sender === 'host') expect(scopedFrame(grant, { ...wire, kind: 'invoke' }, sender)).toBeNull();
    const projected = scopedFrame(grant, { ...wire, src: 'untrusted' }, sender)!;
    expect(decodeScopedEnvelope(projected, support)).toMatchObject({ dst, src: sender === 'host' ? owner : member });
    expect(frameMatchesDelegation(grant, wire)).toBe(sender === 'host');
    expect(scopedFrame(grant, { ...wire, providerShare: wire.deviceShare }, sender)).toBeNull();
    expect(scopedFrame(grant, { ...wire, kind: 'push' }, sender)).toBeNull();
    expect(scopedFrame({ ...grant, kind: 'provider-share' }, wire, sender)).toBeNull();
    expect(scopedFrame({ ...grant, resourceId: 'different' }, wire, sender)).toBeNull();
    expect(decodeScopedEnvelope({ ...projected, providerShare: projected.deviceShare }, support)).toBeNull();
    expect(decodeScopedEnvelope(projected, { ...support, deviceShare: false })).toBeNull();
    expect(() => encodeScopedEnvelope(frame(dst), { ...support, deviceShare: false })).toThrow();
  });
});
