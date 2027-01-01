import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import {
  createShareCatalogWiringCore,
  type ShareCatalogPushPort,
  type ShareCatalogWiringTarget,
  type ShareEventsPort,
  type ShareSameRegionPeerPushOptions,
} from '../agent/wave4/providerShareCatalogWiringCore.js';

export const HOST_PROVIDER_SHARE_CATALOG_WIRING_NOTES = {
  dormant: '7b B14b 前置休眠合装：不被生产模块加载、不进 Host 通道登记、不起定时器、不改 device-link.ts / main.ts / bootstrap-electron.ts。',
  h1: '将单实例事件发布与属主目录变更发布统一接入同一个 wireHostShares 分享服务（inputs.events = wiring.shareEvents），在构造失败、半途失败、stop、hold、换属主或失写权时逆序幂等撤回旧订阅，旧回调与旧清理不跨代生效。',
  h2: '对受控同区 peer 的 maker:provider:changed 提供可注入的窄入站适配（wiring.receivePeerPush / wiring.createInboundPeerPushHandler(current)），待 B14b 注入 device-link.ts 的 scoped push 入口；跨区目录变更走同一份 guestEventsFor 下的 catalogChanged 回调。',
} as const;

export interface HostShareCatalogWiringDeps<
  TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget,
  TEvents extends ShareEventsPort<TTarget> = ShareEventsPort<TTarget>,
  TCatalog extends ShareCatalogPushPort<TTarget> = ShareCatalogPushPort<TTarget>,
> {
  createEvents(): TEvents;
  createCatalogPush(): TCatalog;
  ownerStamp(): DataOwnerPushStamp | null;
  authRealm?(): 'cn' | 'global' | null;
  isHeld?(): boolean;
  isWritable?(): boolean;
  isPeerAllowed?(srcPeer: string): boolean;
  onInvalidated?(listener: () => void): () => void;
  dedupeLimit?: number;
}

export function createHostShareCatalogWiring<
  TTarget extends ShareCatalogWiringTarget,
  TEvents extends ShareEventsPort<TTarget>,
  TCatalog extends ShareCatalogPushPort<TTarget>,
>(deps: HostShareCatalogWiringDeps<TTarget, TEvents, TCatalog>) {
  return createShareCatalogWiringCore(deps);
}

export type HostShareCatalogWiring<
  TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget,
  TEvents extends ShareEventsPort<TTarget> = ShareEventsPort<TTarget>,
  TCatalog extends ShareCatalogPushPort<TTarget> = ShareCatalogPushPort<TTarget>,
> = ReturnType<typeof createHostShareCatalogWiring<TTarget, TEvents, TCatalog>>;

export type { ShareSameRegionPeerPushOptions };
