import type { ProviderShareLinkPreview, ProviderShareRequestState } from '@cindy/device-link';
import type { ProviderSharePeerRestartEvent } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { CrossRegion } from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import type {
  ShareCatalogWiringCore,
  ShareCatalogWiringTarget,
  ShareSameRegionPeerPushOptions,
} from './providerShareCatalogWiringCore.js';
import type { HostCrossRegionLinkClient } from './providerShareCrossRegionLiveCore.js';

export const HOST_SHARE_GUEST_JOINT_CORE_NOTES = {
  dormant: '7b 休眠整链协调核心：围绕单一属主生命周期协调来宾长连、同区与跨区目录推送、重连刷新与退代清理；无生产导入者、无定时器、无网络访问。',
  singleSub: '同一属主会话只对 catalogWiring 挂接一次订阅，重入 start/sync 不重复挂接；换属主、hold、断线、失写权或 stop 时立即撤回旧订阅并推进代次，旧回调不落盘、不投递。',
  dedupe: '同区推送由 catalogWiring 按 deliveryId 去重；跨区 maker:provider:changed 帧由本核心按 (ownerKey, runtimeKey, agentDeviceId, src, frame.id) 有界去重，仅在当前代实际投递后记账，避免未确认/被拒帧污染去重表。',
} as const;

export interface HostShareGuestJointLifecycle {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  refresh(reason: string): Promise<void>;
  runtimeKey(): string | null;
  onRuntimeChanged(listener: () => void): () => void;
}

export interface HostShareGuestJointCoreDeps<TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget> {
  lifecycle: HostShareGuestJointLifecycle;
  catalogWiring: Pick<
    ShareCatalogWiringCore,
    'shareEvents' | 'receivePeerPush' | 'createInboundPeerPushHandler' | 'sync' | 'isAttached' | 'detach'
  >;
  target: TTarget;
  ownerStamp(): DataOwnerPushStamp | null;
  peerRegion(): CrossRegion;
  connected(): boolean;
  isHeld(): boolean;
  isWritable(): boolean;
  onBoundaryChanged?(listener: () => void): () => void;
  onFenced?(): void;
  refreshReceived(reason: string): Promise<void>;
  refreshOwned?(reason: string): Promise<void>;
  refreshCrossRegion(region: CrossRegion): Promise<void>;
  stopCrossRegion(): void;
  onPeerRestart?(event: ProviderSharePeerRestartEvent): void;
  dedupeLimit?: number;
}

const DEFAULT_DEDUPE_LIMIT = 512;

function ownerKeyOf(owner: DataOwnerPushStamp | null): string | null {
  return owner?.dataOwnerId ? JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]) : null;
}

function rememberBounded(set: Set<string>, key: string, limit: number): void {
  set.add(key);
  while (set.size > limit) {
    set.delete(set.values().next().value!);
  }
}

export function createHostShareGuestJointCore<TTarget extends ShareCatalogWiringTarget>(
  deps: HostShareGuestJointCoreDeps<TTarget>,
) {
  const dedupeLimit = Math.max(1, deps.dedupeLimit ?? DEFAULT_DEDUPE_LIMIT);

  let started = false;
  let activeGeneration = 0;
  let activeOwnerKey: string | null = null;
  let detachWiring: (() => void) | null = null;
  let currentCrossFrameKey: string | null = null;
  let relayOnlineOverride: boolean | null = null;
  let reconnecting: Promise<boolean> | null = null;
  let reconnectingGen = -1;
  const cleanups: Array<() => void> = [];
  const seenCrossDeliveries = new Set<string>();

  const isConnected = (): boolean => (relayOnlineOverride === null ? deps.connected() : relayOnlineOverride && deps.connected());

  function isLiveContext(): boolean {
    if (!started) return false;
    const ownerKey = ownerKeyOf(deps.ownerStamp());
    return !!ownerKey && isConnected() && !deps.isHeld() && deps.isWritable();
  }

  function revokeWiring(): void {
    const detach = detachWiring;
    detachWiring = null;
    if (detach) {
      try { detach(); } catch { }
    }
    try { deps.catalogWiring.detach(); } catch { }
  }

  function fence(notify = true): void {
    activeGeneration += 1;
    seenCrossDeliveries.clear();
    revokeWiring();
    if (notify) {
      try { deps.onFenced?.(); } catch { }
    }
  }

  function reconcile(): boolean {
    if (!started) {
      revokeWiring();
      return false;
    }
    const ownerKey = ownerKeyOf(deps.ownerStamp());
    if (!ownerKey || !isConnected() || deps.isHeld() || !deps.isWritable()) {
      const hadActive = activeOwnerKey !== null || detachWiring !== null || deps.catalogWiring.isAttached();
      activeOwnerKey = null;
      if (hadActive) fence(true);
      else {
        seenCrossDeliveries.clear();
        try { deps.catalogWiring.sync(); } catch { }
      }
      return false;
    }
    if (activeOwnerKey !== ownerKey) {
      if (activeOwnerKey !== null) {
        fence(true);
      } else {
        seenCrossDeliveries.clear();
        revokeWiring();
      }
      activeOwnerKey = ownerKey;
    }
    if (!detachWiring || !deps.catalogWiring.isAttached()) {
      revokeWiring();
      try {
        detachWiring = deps.catalogWiring.shareEvents.attach(deps.target);
      } catch {
        detachWiring = null;
        return false;
      }
    } else {
      try {
        deps.catalogWiring.sync();
      } catch {
        revokeWiring();
        return false;
      }
    }
    return deps.catalogWiring.isAttached();
  }

  function currentCheck(expectedGeneration: number, expectedOwnerKey: string, expectedRuntimeKey: string): () => boolean {
    return () => started
      && activeGeneration === expectedGeneration
      && activeOwnerKey === expectedOwnerKey
      && ownerKeyOf(deps.ownerStamp()) === expectedOwnerKey
      && isConnected()
      && !deps.isHeld()
      && deps.isWritable()
      && deps.target.lifecycle.runtimeKey() === expectedRuntimeKey;
  }

  function currentGuestBinding() {
    if (!reconcile()) return null;
    const ownerKey = activeOwnerKey;
    const runtimeKey = deps.target.lifecycle.runtimeKey();
    if (!ownerKey || !runtimeKey) return null;
    const gen = activeGeneration;
    const check = currentCheck(gen, ownerKey, runtimeKey);
    if (!check()) return null;
    return {
      ownerKey,
      runtimeKey,
      check,
      events: deps.catalogWiring.shareEvents.guestEventsFor(check),
    };
  }

  function guestEventsFor(current: () => boolean) {
    const binding = currentGuestBinding();
    if (!binding) {
      return {
        settled(_state: ProviderShareRequestState, _preview: ProviderShareLinkPreview | null): void {},
        catalogChanged(_agentDeviceId: string): boolean { return false; },
      };
    }
    const pinnedCheck = () => current() && binding.check();
    const pinnedEvents = deps.catalogWiring.shareEvents.guestEventsFor(pinnedCheck);
    return {
      settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void {
        if (!pinnedCheck()) return;
        pinnedEvents.settled(state, preview);
      },
      catalogChanged(agentDeviceId: string): boolean {
        if (!pinnedCheck()) return false;
        const frameKey = currentCrossFrameKey;
        const deliveryKey = frameKey
          ? JSON.stringify([binding.ownerKey, binding.runtimeKey, agentDeviceId, frameKey])
          : null;
        if (deliveryKey && seenCrossDeliveries.has(deliveryKey)) return false;
        const delivered = pinnedEvents.catalogChanged(agentDeviceId);
        if (delivered && deliveryKey && pinnedCheck()) {
          rememberBounded(seenCrossDeliveries, deliveryKey, dedupeLimit);
        }
        return delivered;
      },
    };
  }

  const guestEvents = {
    settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void {
      const binding = currentGuestBinding();
      if (!binding) return;
      binding.events.settled(state, preview);
    },
    catalogChanged(agentDeviceId: string): boolean {
      const binding = currentGuestBinding();
      if (!binding) return false;
      const frameKey = currentCrossFrameKey;
      const deliveryKey = frameKey
        ? JSON.stringify([binding.ownerKey, binding.runtimeKey, agentDeviceId, frameKey])
        : null;
      if (deliveryKey && seenCrossDeliveries.has(deliveryKey)) return false;
      const delivered = binding.events.catalogChanged(agentDeviceId);
      if (delivered && deliveryKey && binding.check()) {
        rememberBounded(seenCrossDeliveries, deliveryKey, dedupeLimit);
      }
      return delivered;
    },
  };

  function wrapCrossRegionClient(client: HostCrossRegionLinkClient): HostCrossRegionLinkClient {
    return {
      start: () => client.start(),
      stop: () => client.stop(),
      ...(client.connectNow ? { connectNow: (reason, opts) => client.connectNow!(reason, opts) } : {}),
      getStatus: () => client.getStatus(),
      ...(client.getConnectionEpoch ? { getConnectionEpoch: () => client.getConnectionEpoch!() } : {}),
      ...(client.getPeerLinkGeneration ? { getPeerLinkGeneration: dst => client.getPeerLinkGeneration!(dst) } : {}),
      ...(client.isOutboundExplicitlyClosed ? { isOutboundExplicitlyClosed: dst => client.isOutboundExplicitlyClosed!(dst) } : {}),
      ...(client.onStatusChange ? { onStatusChange: cb => client.onStatusChange!(cb) } : {}),
      onFrame: cb => client.onFrame(frame => {
        const payload = frame.payload as { channel?: unknown } | undefined;
        const frameId = typeof frame.id === 'string' && frame.id.length > 0 ? frame.id : null;
        if (frame.kind === 'push' && frameId && payload?.channel === MAKER_PUSH.PROVIDER_CHANGED) {
          currentCrossFrameKey = JSON.stringify([frame.src ?? '', frameId]);
          try {
            cb(frame);
          } finally {
            currentCrossFrameKey = null;
          }
          return;
        }
        cb(frame);
      }),
      onPeerStreamAccepted: cb => client.onPeerStreamAccepted(cb),
      isLinkReady: dst => client.isLinkReady(dst),
      needsLinkRecovery: dst => client.needsLinkRecovery(dst),
      hasOfflineDirectPath: dst => client.hasOfflineDirectPath(dst),
      waitUntilOnline: (timeoutMs, signal) => client.waitUntilOnline(timeoutMs, signal),
      openLink: (dst, payload, timeoutMs, options) => client.openLink(dst, payload, timeoutMs, options),
      invoke: (dst, payload, timeoutMs, options) => client.invoke(dst, payload, timeoutMs, options),
    };
  }

  function handlePeerRestart(event: ProviderSharePeerRestartEvent): void {
    if (!reconcile()) return;
    const ownerKey = activeOwnerKey;
    const runtimeKey = deps.target.lifecycle.runtimeKey();
    if (!ownerKey || !runtimeKey) return;
    if (!currentCheck(activeGeneration, ownerKey, runtimeKey)()) return;
    deps.onPeerRestart?.(event);
  }

  async function start(): Promise<boolean> {
    if (!started) {
      started = true;
      activeGeneration += 1;
      const offRuntime = deps.lifecycle.onRuntimeChanged(() => {
        try { reconcile(); } catch { }
      });
      cleanups.push(offRuntime);
      if (deps.onBoundaryChanged) {
        const offBoundary = deps.onBoundaryChanged(() => {
          try {
            const live = reconcile();
            if (!live) deps.stopCrossRegion();
          } catch { }
        });
        cleanups.push(offBoundary);
      }
      try {
        await deps.lifecycle.start();
      } catch (error) {
        await stop().catch(() => undefined);
        throw error;
      }
    } else if (isLiveContext() && !deps.lifecycle.runtimeKey()) {
      await deps.lifecycle.refresh('start');
    }
    await Promise.resolve();
    return reconcile();
  }

  async function refreshAfterReconnect(): Promise<boolean> {
    if (reconnecting && reconnectingGen === activeGeneration) return reconnecting;
    const targetGen = activeGeneration;
    const run = (async () => {
      if (!started || !isLiveContext()) {
        reconcile();
        return false;
      }
      reconcile();
      const ownerKey = activeOwnerKey;
      const gen = activeGeneration;
      if (!ownerKey) return false;
      const stillActive = () => started
        && activeGeneration === gen
        && activeOwnerKey === ownerKey
        && ownerKeyOf(deps.ownerStamp()) === ownerKey
        && isConnected()
        && !deps.isHeld()
        && deps.isWritable();

      await deps.lifecycle.refresh('reconnect');
      await Promise.resolve();
      if (!stillActive()) {
        reconcile();
        return false;
      }
      if (!reconcile()) return false;
      if (!stillActive()) return false;
      await deps.refreshReceived('reconnect');
      if (!stillActive()) return false;
      if (deps.refreshOwned) {
        await deps.refreshOwned('reconnect');
        if (!stillActive()) return false;
      }
      await deps.refreshCrossRegion(deps.peerRegion());
      if (!stillActive()) return false;
      return reconcile();
    })().finally(() => {
      if (reconnecting === run) {
        reconnecting = null;
        reconnectingGen = -1;
      }
    });
    reconnecting = run;
    reconnectingGen = targetGen;
    return run;
  }

  async function onRelayConnectionChanged(online: boolean): Promise<boolean> {
    relayOnlineOverride = online;
    if (!online) {
      activeOwnerKey = null;
      fence(true);
      deps.stopCrossRegion();
      if (started) {
        await deps.lifecycle.refresh('disconnect').catch(() => undefined);
      }
      return false;
    }
    relayOnlineOverride = null;
    return refreshAfterReconnect();
  }

  function receiveSameRegionPeerPush(
    srcPeer: string,
    channel: string,
    options: ShareSameRegionPeerPushOptions = {},
  ): boolean {
    if (!reconcile()) return false;
    const ownerKey = activeOwnerKey;
    const runtimeKey = deps.target.lifecycle.runtimeKey();
    if (!ownerKey || !runtimeKey) return false;
    const gen = activeGeneration;
    const baseCheck = currentCheck(gen, ownerKey, runtimeKey);
    const combinedCurrent = options.current ? () => options.current!() && baseCheck() : baseCheck;
    return deps.catalogWiring.receivePeerPush(srcPeer, channel, {
      ...options,
      current: combinedCurrent,
    });
  }

  function createInboundPeerPushHandler(current: () => boolean) {
    return (srcPeer: string, channel: string, deliveryId?: string): boolean =>
      receiveSameRegionPeerPush(srcPeer, channel, {
        current,
        ...(deliveryId ? { deliveryId } : {}),
      });
  }

  async function stop(): Promise<void> {
    if (!started && cleanups.length === 0 && !detachWiring) return;
    started = false;
    relayOnlineOverride = null;
    activeOwnerKey = null;
    fence(true);
    const pending = cleanups.splice(0).reverse();
    for (const cleanup of pending) {
      try { cleanup(); } catch { }
    }
    deps.stopCrossRegion();
    await deps.lifecycle.stop();
  }

  return {
    start,
    stop,
    sync: reconcile,
    isAttached: () => started && deps.catalogWiring.isAttached(),
    isStarted: () => started,
    generation: () => activeGeneration,
    guestEvents,
    guestEventsFor,
    wrapCrossRegionClient,
    handlePeerRestart,
    onRelayConnectionChanged,
    refreshAfterReconnect,
    receiveSameRegionPeerPush,
    createInboundPeerPushHandler,
  };
}

export type HostShareGuestJointCore = ReturnType<typeof createHostShareGuestJointCore>;
