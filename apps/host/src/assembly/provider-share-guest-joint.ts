import { DeviceLinkClient } from '@cindy/device-link';
import type { ProviderSharePeerRestartEvent } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { CrossRegion } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { createHostShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { ShareCatalogWiringTarget, ShareSameRegionPeerPushOptions } from '../agent/wave4/providerShareCatalogWiringCore.js';
import type { HostCrossRegionClientConfig, HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import { createHostShareGuestJointCore } from '../agent/wave4/providerShareGuestJointCore.js';
import { createHostShareOwnerCatalogPush } from './provider-share-catalog-push.js';
import { createHostShareCatalogWiring } from './provider-share-catalog-wiring.js';
import { createHostProviderShareEvents, type HostProviderShareEventsDeps } from './provider-share-events.js';
import {
  createHostProviderShareGuestCrossRegionLive,
  type HostCrossRegionGuestLiveDeps,
} from './provider-share-guest-cross-region-live.js';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.js';

export const HOST_SHARE_GUEST_JOINT_NOTES = {
  dormant: '7b Host 侧整链休眠合装：仅导出工厂，不被任何生产入口加载、不进 Host 通道登记、不改 main.ts / device-link.ts / bootstrap-electron.ts / 桌面 / 分组。',
  singleLifecycle: '围绕单一 createHostShareLifecycle 属主生命周期把来宾跨区长连（#24716 4819269ed09，保留 B8/live 每路径完整读改写标记串行）、同区与跨区目录变化通知（#24728 30d877dcc53）、重连刷新与出站调用端口合装为可移植单元。',
  deliveryId: 'H2 生产接线时须把同区帧 env.id 透传为 deliveryId；跨区帧自动按 (ownerKey, runtimeKey, agentDeviceId, src, frame.id) 有界去重。',
} as const;

export interface HostShareGuestJointDeps {
  lifecycle: Omit<HostShareLifecycleSources, 'lists' | 'startReceived'> & {
    lists: Omit<HostShareLifecycleSources['lists'], 'crossRegion' | 'guestEvents'>;
  };
  crossRegion: Omit<HostCrossRegionGuestLiveDeps, 'serverApi' | 'authRealm' | 'userDataDir' | 'changed' | 'onScopeChange' | 'holdGeneration'> & {
    onChanged?(): void;
  };
  events: Omit<HostProviderShareEventsDeps, 'ownerStamp' | 'selfDeviceId'> & {
    notifyRemotePush?(deviceId: string, channel: string): void;
  };
  ownerStamp(): DataOwnerPushStamp | null;
  owner: { capture(): () => void };
  authority: { current(): boolean };
  isPeerAllowed?(srcPeer: string): boolean;
  onBoundaryChanged?(listener: () => void): () => void;
  onPeerRestart?(event: ProviderSharePeerRestartEvent): void;
  dedupeLimit?: number;
}

export function createHostShareGuestJoint(deps: HostShareGuestJointDeps) {
  const invalidationListeners = new Set<() => void>();
  const emitInvalidated = () => {
    for (const listener of [...invalidationListeners]) {
      try { listener(); } catch { }
    }
  };
  const subscribeInvalidated = (listener: () => void): (() => void) => {
    invalidationListeners.add(listener);
    const offExternal = deps.onBoundaryChanged?.(listener);
    return () => {
      invalidationListeners.delete(listener);
      offExternal?.();
    };
  };

  let jointCore!: ReturnType<typeof createHostShareGuestJointCore<ShareCatalogWiringTarget>>;
  let relayDisconnected = false;

  const isConnected = (): boolean => !relayDisconnected && deps.lifecycle.connected();
  const peerRegion = (): CrossRegion => deps.lifecycle.lists.authRealm() === 'cn' ? 'global' : 'cn';
  const buildClient = (config: HostCrossRegionClientConfig): HostCrossRegionLinkClient => {
    const raw = deps.crossRegion.createClient
      ? deps.crossRegion.createClient(config)
      : (() => {
        if (!config.createWebSocket) {
          throwIpcError('PRECONDITION_FAILED', 'Cross-region WebSocket transport is unavailable');
        }
        return new DeviceLinkClient({
          getWsUrl: () => config.wsUrl,
          authorizationScheme: config.authorizationScheme,
          getToken: config.getToken,
          getHello: config.getHello,
          createWebSocket: config.createWebSocket,
          timing: { pingIntervalMs: config.pingIntervalMs },
          logger: {
            debug() {},
            info() {},
            warn: (message: unknown) => deps.crossRegion.log?.warn(typeof message === 'string' ? message : 'cross-region link warning'),
            error: (message: unknown) => deps.crossRegion.log?.warn(typeof message === 'string' ? message : 'cross-region link error'),
          },
        });
      })();
    return jointCore.wrapCrossRegionClient(raw);
  };

  const crossRegionLive = createHostProviderShareGuestCrossRegionLive({
    ...deps.crossRegion,
    serverApi: deps.lifecycle.lists.serverApi,
    authRealm: deps.lifecycle.lists.authRealm,
    userDataDir: deps.lifecycle.userDataDir,
    holdGeneration: deps.lifecycle.owned.profileHoldGeneration,
    onScopeChange: subscribeInvalidated,
    changed: () => deps.crossRegion.onChanged?.(),
    createClient: buildClient,
    isWritable: () => isConnected() && !deps.lifecycle.lists.isProfileHeld() && (deps.crossRegion.isWritable ? deps.crossRegion.isWritable() : true),
  });

  const guestCrossRegion = {
    ...crossRegionLive.guestCrossRegion,
    start(
      events: Parameters<typeof crossRegionLive.guestCrossRegion.start>[0],
      options: Parameters<typeof crossRegionLive.guestCrossRegion.start>[1],
    ) {
      const capturedGeneration = jointCore.generation();
      const capturedRuntimeKey = lifecycle.runtimeKey();
      const stillPinned = () => jointCore.generation() === capturedGeneration
        && capturedRuntimeKey !== null
        && lifecycle.runtimeKey() === capturedRuntimeKey;
      crossRegionLive.guestCrossRegion.start({
        changed: () => {
          if (!stillPinned()) return;
          return events.changed();
        },
        catalogChanged: agentDeviceId => {
          if (!stillPinned()) return;
          events.catalogChanged(agentDeviceId);
        },
        peerRestart: event => {
          if (!stillPinned()) return;
          jointCore.handlePeerRestart(event);
          events.peerRestart(event);
        },
      }, options);
    },
  };

  const lifecycle = createHostShareLifecycle({
    ...deps.lifecycle,
    connected: isConnected,
    startReceived: true,
    lists: {
      ...deps.lifecycle.lists,
      crossRegion: guestCrossRegion,
      guestEvents: {
        settled: (state, preview) => jointCore.guestEvents.settled(state, preview),
        catalogChanged: agentDeviceId => jointCore.guestEvents.catalogChanged(agentDeviceId),
      },
    },
  });

  const access = createHostShareAccess({
    live: lifecycle.live,
    onRuntimeChanged: lifecycle.onRuntimeChanged,
  });

  const target: ShareCatalogWiringTarget = {
    access,
    lifecycle,
    owner: deps.owner,
    authority: deps.authority,
  };

  const isWritable = (): boolean => {
    if (!isConnected() || deps.lifecycle.lists.isProfileHeld()) return false;
    if (deps.crossRegion.isWritable && !deps.crossRegion.isWritable()) return false;
    try {
      deps.crossRegion.writable();
      return true;
    } catch {
      return false;
    }
  };

  const catalogWiring = createHostShareCatalogWiring({
    createEvents: () => createHostProviderShareEvents({
      ...deps.events,
      ownerStamp: deps.ownerStamp,
      selfDeviceId: deps.lifecycle.owned.selfDeviceId,
    }),
    createCatalogPush: () => createHostShareOwnerCatalogPush({
      publish: deps.events.publish,
      ownerStamp: deps.ownerStamp,
      notifyRemotePush: deps.events.notifyRemotePush,
    }),
    ownerStamp: deps.ownerStamp,
    authRealm: deps.lifecycle.lists.authRealm,
    isHeld: () => deps.lifecycle.lists.isProfileHeld(),
    isWritable,
    isPeerAllowed: deps.isPeerAllowed,
    onInvalidated: subscribeInvalidated,
    dedupeLimit: deps.dedupeLimit,
  });

  jointCore = createHostShareGuestJointCore({
    lifecycle,
    catalogWiring,
    target,
    ownerStamp: deps.ownerStamp,
    peerRegion,
    connected: isConnected,
    isHeld: () => deps.lifecycle.lists.isProfileHeld(),
    isWritable,
    onBoundaryChanged: deps.onBoundaryChanged,
    onFenced: emitInvalidated,
    async refreshReceived(reason) {
      const received = lifecycle.live()?.receivedShares;
      if (received) await received.requests.refresh(reason);
    },
    async refreshOwned(reason) {
      const owned = lifecycle.owner();
      if (owned?.running()) await owned.refresh(reason);
    },
    refreshCrossRegion: region => crossRegionLive.live.refresh(region),
    stopCrossRegion: () => crossRegionLive.guestCrossRegion.stop(),
    onPeerRestart: deps.onPeerRestart,
    dedupeLimit: deps.dedupeLimit,
  });

  return {
    start: () => jointCore.start(),
    stop: () => jointCore.stop(),
    sync: () => jointCore.sync(),
    isAttached: () => jointCore.isAttached(),
    onRelayConnectionChanged(online: boolean) {
      relayDisconnected = !online;
      return jointCore.onRelayConnectionChanged(online);
    },
    refreshAfterReconnect: () => jointCore.refreshAfterReconnect(),
    receiveSameRegionPeerPush: (srcPeer: string, channel: string, options?: ShareSameRegionPeerPushOptions) =>
      jointCore.receiveSameRegionPeerPush(srcPeer, channel, options),
    createInboundPeerPushHandler: (current: () => boolean) => jointCore.createInboundPeerPushHandler(current),
    lifecycle,
    access,
    crossRegionLive,
    catalogWiring,
    ports: crossRegionLive.ports,
    local: crossRegionLive.local,
  };
}

export type HostShareGuestJoint = ReturnType<typeof createHostShareGuestJoint>;
