import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { HostShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import { createShareOwnerCatalogPush } from '../agent/wave4/providerShareCatalogPushCore.js';

export const HOST_PROVIDER_SHARE_CATALOG_PUSH_NOTES = {
  dormant: '7b B14a 休眠前置：不被生产模块加载、不进 Host 通道登记、不起定时器；B14b 切换时随分享合装 attach，接 device-link 同区 scoped host push 与 provider-share-received 跨区 catalogChanged。',
  delivery: '只在同一属主戳、同一分享运行时代次且存在匹配活跃已收分享时发布，先清本机已收目录缓存并通知 Host 远端推送监听，再按既有设备域 REMOTE_PUSH 载荷发布 maker:provider:changed 与受控目录变更。',
} as const;

export interface HostShareCatalogPushTarget {
  access: Pick<HostShareAccess, 'receivedShares'>;
  lifecycle: { runtimeKey(): string | null };
  notifyReceivedCatalogChanged?(agentDeviceId: string): void;
}

export interface HostShareOwnerCatalogPushDeps {
  publish(event: { type: 'plugin_push'; channel: string; payload: unknown; ownerStamp: DataOwnerPushStamp }): void;
  ownerStamp(): DataOwnerPushStamp | null;
  notifyRemotePush?(deviceId: string, channel: string): void;
}

const ownerKey = (owner: DataOwnerPushStamp | null) =>
  owner?.dataOwnerId ? JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]) : null;

export function createHostShareOwnerCatalogPush(deps: HostShareOwnerCatalogPushDeps) {
  let target: HostShareCatalogPushTarget | null = null;
  const push = createShareOwnerCatalogPush({
    generation: () => target?.lifecycle.runtimeKey() ?? null,
    ownerStamp: deps.ownerStamp,
    received() {
      const shares = target?.access.receivedShares();
      if (!shares) return null;
      try { return shares.list(); } catch { return null; }
    },
    notifyReceivedCatalogChanged: deviceId => {
      const current = target;
      if (!current) return;
      if (current.notifyReceivedCatalogChanged) {
        current.notifyReceivedCatalogChanged(deviceId);
        return;
      }
      const received = current.access.receivedShares() as { notifyCatalogChanged?(id: string): void } | null;
      received?.notifyCatalogChanged?.(deviceId);
    },
    notifyRemotePush: deps.notifyRemotePush,
    publish: (channel, payload, ownerStamp) => deps.publish({ type: 'plugin_push', channel, payload, ownerStamp }),
  });

  return {
    receivePeerPush: push.receivePeerPush,
    notifyCatalogChanged: push.notifyCatalogChanged,
    guestCatalogChangedFor(current: () => boolean) {
      const attachedTarget = target;
      const key = ownerKey(deps.ownerStamp());
      let pinned = attachedTarget?.lifecycle.runtimeKey() ?? null;
      return (agentDeviceId: string): boolean => {
        if (!key || !attachedTarget || target !== attachedTarget || !current() || ownerKey(deps.ownerStamp()) !== key) return false;
        const runtimeKey = attachedTarget.lifecycle.runtimeKey();
        if (!runtimeKey) return false;
        if (pinned === null) pinned = runtimeKey;
        else if (runtimeKey !== pinned) return false;
        return push.notifyCatalogChanged(agentDeviceId);
      };
    },
    attach(next: HostShareCatalogPushTarget): () => void {
      if (target) throw new Error('Provider share catalog push is already attached');
      target = next;
      push.start();
      return () => {
        if (target !== next) return;
        push.stop();
        target = null;
      };
    },
  };
}

export type HostShareOwnerCatalogPush = ReturnType<typeof createHostShareOwnerCatalogPush>;
