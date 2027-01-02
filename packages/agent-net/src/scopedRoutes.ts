import { delegationEndpointCertificate, type Delegation } from '@cindy/agent-net-protocol';
import { parseProviderShareScope, parseSharedTaskScope, type Envelope } from '@cindy/device-link-protocol';
import { deviceShareGuestPeer, deviceShareHostPeer, parseDeviceSharePeer, parseProviderSharePeer, parseSharedTaskPeer, providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer,
  sharedTaskHostPeer } from '@cindy/device-link';

export interface ScopedPeerTarget { relayId: string; transportKey: string; delegation: Delegation; }
export function delegatedPeerKey(d: Delegation, remote: 'host' | 'guest', deviceId: string): string | null {
  try {
    if (d.kind === 'device-share') {
      if (!d.scope || d.executors !== undefined || (remote === 'host' && deviceId !== d.hostDeviceId)) return null;
      return remote === 'host' ? deviceShareHostPeer(d.resourceId, deviceId)
        : deviceShareGuestPeer(d.resourceId, d.scope.memberId, d.guestDeviceId);
    }
    if (remote === 'host') return d.kind === 'shared-task' ? sharedTaskHostPeer(d.resourceId, deviceId) : providerShareHostPeer(d.resourceId, deviceId);
    if (!d.scope) return null;
    return d.kind === 'shared-task' ? sharedTaskGuestPeer(d.resourceId, d.scope.memberId, d.guestDeviceId)
      : providerShareGuestPeer(d.resourceId, d.scope.memberId, d.guestDeviceId);
  } catch { return null; }
}
export function delegatedPeerTarget(d: Delegation, peer: string, localRole: 'host' | 'guest'): ScopedPeerTarget | null {
  if (d.kind === 'device-share' && d.executors !== undefined) return null;
  const p = d.kind === 'device-share' ? parseDeviceSharePeer(peer) : d.kind === 'shared-task' ? parseSharedTaskPeer(peer) : parseProviderSharePeer(peer);
  const resourceId = p && ('sharedTaskId' in p ? p.sharedTaskId : p.shareId);
  if (!p || !d.scope || resourceId !== d.resourceId || p.role === localRole) return null;
  if (localRole === 'guest') {
    const endpoint = delegationEndpointCertificate(d, p.deviceId);
    return endpoint ? { relayId: p.deviceId, transportKey: endpoint.transportKey, delegation: d } : null;
  }
  return p.role === 'guest' && p.memberId === d.scope.memberId && p.deviceId === d.guestDeviceId
    ? { relayId: 'guest:' + d.id, transportKey: d.guestTransportKey, delegation: d } : null;
}

const guestKinds = new Set(['link-open', 'link-close', 'invoke', 'push']);
const hostKinds = new Set(['link-accept', 'link-close', 'invoke-result', 'push']);
function guestAck(value: unknown): boolean {
  const frame = value as { channel?: unknown; payload?: { streamId?: unknown; ackSeq?: unknown; linkRequestId?: unknown } };
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || '__cindyDeviceLinkTransport' in frame
    || frame.channel !== '__cindy/device-link/transport-ack') return false;
  const ack = frame.payload;
  return !!ack && typeof ack === 'object' && !Array.isArray(ack) && typeof ack.streamId === 'string'
    && Number.isSafeInteger(ack.ackSeq) && Number(ack.ackSeq) >= 0 && (ack.linkRequestId === undefined
      || typeof ack.linkRequestId === 'string' && ack.linkRequestId.length >= 1 && ack.linkRequestId.length <= 256);
}
function delegatedScope(delegation: Delegation, frame: Envelope) {
  const { sharedTask, providerShare, deviceShare } = frame;
  if ([sharedTask, providerShare, deviceShare].filter(s => s !== undefined).length !== 1) return null;
  if (delegation.kind === 'shared-task') {
    const scope = parseSharedTaskScope(sharedTask);
    return scope?.sharedTaskId === delegation.resourceId ? scope : null;
  }
  if (delegation.kind === 'device-share' && delegation.executors !== undefined) return null;
  const scope = parseProviderShareScope(delegation.kind === 'provider-share' ? providerShare : deviceShare);
  return scope?.shareId === delegation.resourceId ? scope : null;
}

export function scopedFrame(delegation: Delegation, frame: Envelope, sender: 'host' | 'guest', endpoint = delegation.hostDeviceId): Envelope | null {
  const member = delegation.scope;
  const device = delegation.kind === 'device-share';
  if (!member || !delegationEndpointCertificate(delegation, endpoint)
    || !(sender === 'guest' ? guestKinds : hostKinds).has(frame.kind)) return null;
  const scope = delegatedScope(delegation, frame);
  if (!scope) return null;
  const toGuest = sender === 'host';
  if (scope.target.role !== (toGuest ? 'guest' : 'host')
    || scope.target.role === 'guest' && scope.target.memberId !== member.memberId
    || frame.dst !== (toGuest ? delegation.guestDeviceId : endpoint)
    || (device || sender === 'guest') && frame.kind === 'push' && !guestAck(frame.payload)) return null;
  const guest = { role: 'guest' as const, memberId: member.memberId }, host = { role: 'host' as const };
  const roles = { source: toGuest ? host : guest, target: toGuest ? guest : host };
  return { ...frame, src: toGuest ? endpoint : delegation.guestDeviceId,
    ...(delegation.kind === 'shared-task' ? { sharedTask: { sharedTaskId: delegation.resourceId, ...roles } }
      : { [device ? 'deviceShare' : 'providerShare']: { shareId: delegation.resourceId, ...roles } }) };
}
export function frameMatchesDelegation(delegation: Delegation, frame: Envelope): boolean {
  const scope = delegatedScope(delegation, frame);
  return !!delegation.scope && !!scope && scope.target.role === 'guest'
    && scope.target.memberId === delegation.scope.memberId && frame.dst === delegation.guestDeviceId;
}
