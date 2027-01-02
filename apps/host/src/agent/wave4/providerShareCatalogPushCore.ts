import { parseProviderSharePeer, type ProviderShareReceived } from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../../desktop/src/shared/controlledModelCatalog.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { DEVICE_LINK_PUSH } from '../../../../desktop/src/shared/deviceLinkIpc.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX, providerShareIdOfAgentDeviceId } from '../../../../desktop/src/shared/providerShare.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';

export interface ShareOwnerCatalogPushSources {
  generation(): string | null;
  ownerStamp(): DataOwnerPushStamp | null;
  received(): readonly ProviderShareReceived[] | null;
  notifyReceivedCatalogChanged?(agentDeviceId: string): void;
  notifyRemotePush?(deviceId: string, channel: string): void;
  publish(channel: string, payload: unknown, owner: DataOwnerPushStamp): void;
}

const ownerKey = (owner: DataOwnerPushStamp | null) =>
  owner?.dataOwnerId ? JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]) : null;

export function createShareOwnerCatalogPush(sources: ShareOwnerCatalogPushSources) {
  let stopped = true;

  function activeContext(): { generation: string; owner: DataOwnerPushStamp; key: string } | null {
    if (stopped) return null;
    const generation = sources.generation();
    const stamp = sources.ownerStamp();
    const key = ownerKey(stamp);
    if (!generation || !stamp || !key) return null;
    return {
      generation,
      owner: { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration },
      key,
    };
  }

  function isCurrent(ctx: { generation: string; key: string }): boolean {
    return !stopped && sources.generation() === ctx.generation && ownerKey(sources.ownerStamp()) === ctx.key;
  }

  function emitCatalogChanged(ctx: { generation: string; owner: DataOwnerPushStamp; key: string }, shareId: string): boolean {
    const deviceId = `${PROVIDER_SHARE_AGENT_DEVICE_PREFIX}${shareId}`;
    try { sources.notifyReceivedCatalogChanged?.(deviceId); } catch { }
    if (!isCurrent(ctx)) return false;
    try { sources.notifyRemotePush?.(deviceId, MAKER_PUSH.PROVIDER_CHANGED); } catch { }
    if (!isCurrent(ctx)) return false;
    let published = false;
    try {
      sources.publish(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId, channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} }, ctx.owner);
      published = true;
    } catch {
      return false;
    }
    if (!isCurrent(ctx)) return published;
    try {
      sources.publish(CONTROLLED_MODEL_CATALOG_CHANGED, {}, ctx.owner);
    } catch { }
    return published;
  }

  return {
    start(): void {
      stopped = false;
    },
    stop(): void {
      stopped = true;
    },
    receivePeerPush(srcPeer: string, channel: string): boolean {
      if (channel !== MAKER_PUSH.PROVIDER_CHANGED) return false;
      const ctx = activeContext();
      if (!ctx) return false;
      const peer = parseProviderSharePeer(srcPeer);
      if (peer?.role !== 'host') return false;
      const shares = sources.received();
      if (!shares?.some(share => share.shareId === peer.shareId && share.hostDeviceId === peer.deviceId && share.status === 'active')) {
        return false;
      }
      return emitCatalogChanged(ctx, peer.shareId);
    },
    notifyCatalogChanged(agentDeviceId: string): boolean {
      const ctx = activeContext();
      if (!ctx) return false;
      const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
      if (!shareId) return false;
      const shares = sources.received();
      if (!shares?.some(share => share.shareId === shareId && share.status === 'active')) return false;
      return emitCatalogChanged(ctx, shareId);
    },
  };
}

export type ShareOwnerCatalogPush = ReturnType<typeof createShareOwnerCatalogPush>;
