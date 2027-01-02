import { providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';

export interface PoolTarget {
  pin: { certificate: import('@cindy/agent-net-protocol').DeviceCertificate; signature: string };
  resourceId: string;
  networkId: string;
  rootPublicKey: string;
  hostDeviceId: string;
  memberId: string;
  providerId: string;
  hostDeviceOnline: boolean;
  shareHostDeviceId?: string;
  shareProviderId?: string;
}

const targets = new Map<string, PoolTarget>();
const verified = new Map<string, PoolTarget>();
const verifiedShare = new Map<string, string>();

export function selectPoolTargets(share: ProviderShareReceived, candidates: unknown): PoolTarget[] {
  if (share.status !== 'active' || !Array.isArray(candidates)) return [];
  return candidates.filter(item => item?.hostDeviceOnline === true && item.memberId === share.memberId
    && typeof item.resourceId === 'string' && /^pool-[0-9a-f-]{36}$/.test(item.resourceId)
    && typeof item.hostDeviceId === 'string' && item.hostDeviceId !== share.hostDeviceId
    && typeof item.providerId === 'string' && item.providerId.trim() && item.providerId.length <= 256
    && typeof item.networkId === 'string' && item.networkId.startsWith('account:')
    && typeof item.rootPublicKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(item.rootPublicKey));
}

export function selectPoolTarget(share: ProviderShareReceived, candidates: unknown): PoolTarget | undefined {
  return selectPoolTargets(share, candidates)[0];
}

export function replacePoolTargets(next: ReadonlyMap<string, PoolTarget>,
  allVerified: readonly { shareId: string; target: PoolTarget }[] = [...next].map(([shareId, target]) => ({ shareId, target }))) {
  targets.clear();
  for (const [id, target] of next) targets.set(id, target);
  verified.clear();
  verifiedShare.clear();
  for (const { shareId, target } of allVerified) {
    verified.set(target.resourceId, target);
    verifiedShare.set(target.resourceId, shareId);
  }
}

export function poolTargetByShareId(shareId: string) {
  return targets.get(shareId);
}

export function poolTargetByResourceId(resourceId: string) {
  return verified.get(resourceId);
}

export function poolTargetsByShareId(shareId: string): PoolTarget[] {
  const result: PoolTarget[] = [];
  for (const [resourceId, target] of verified) if (verifiedShare.get(resourceId) === shareId) result.push(target);
  return result;
}

export function poolTargetFor(share: ProviderShareReceived) {
  const target = targets.get(share.shareId);
  return target && target.memberId === share.memberId && target.hostDeviceId === share.hostDeviceId
    && target.providerId === share.providerId && share.status === 'active' ? target : undefined;
}

export function receivedHostPeer(share: ProviderShareReceived) {
  return providerShareHostPeer(poolTargetFor(share)?.resourceId ?? share.shareId, share.hostDeviceId);
}

export function logicalPoolShare(resourceId: string) {
  if (resourceId.startsWith('pool-')) {
    const shareId = verifiedShare.get(resourceId);
    if (shareId) return shareId;
    for (const [id, target] of targets) if (target.resourceId === resourceId) return id;
  }
  return resourceId;
}
