import { readProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import {
  createProviderShareWatch,
  type ShareWatchEventsPort,
  type ShareWatchPeerReaderPorts,
  type ShareWatchRegistration,
  type ShareWatchSources,
  type ShareWatchTarget,
} from '../agent/wave4/providerShareWatchCore.js';

export const HOST_PROVIDER_SHARE_WATCH_NOTES = {
  dormant: 'B14b M3 休眠装配：不注册 Host 通道、不接生产入口、不另建定时器或存储文件，供切换包在同一个 ShareEvents 与远端管理端口之间接线。',
  ports: 'remoteManage 暴露 onApprovalWatchRegistered 与 forgetWatchedRequest，直接交给 createProviderGroupRemoteManage；刷新节奏复用既有属主生命周期的 onOwnedChanged / onRuntimeChanged 与 markActive。',
} as const;

type Unsubscribe = () => void;

export interface HostShareWatchLifecyclePort {
  runtimeKey(): string | null;
  onRuntimeChanged(listener: () => void): Unsubscribe;
  onOwnedChanged(listener: () => void): Unsubscribe;
  markActive?(durationMs: number): void;
}

export interface HostProviderShareWatchBaseDeps {
  events: ShareWatchEventsPort;
  lifecycle: HostShareWatchLifecyclePort;
  ownerStamp(): DataOwnerPushStamp | null;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  online(): boolean;
  onBoundary?(listener: () => void): Unsubscribe;
  onOnlineChanged?(listener: () => void): Unsubscribe;
  windows?: ShareWatchSources['windows'];
  now?: ShareWatchSources['now'];
  warn?: ShareWatchSources['warn'];
}

export type HostProviderShareWatchDeps = HostProviderShareWatchBaseDeps & ShareWatchPeerReaderPorts;

export function createHostProviderShareWatch(deps: HostProviderShareWatchDeps) {
  const peerReaderPorts: ShareWatchPeerReaderPorts = deps.readWatchedShares
    ? {
        readWatchedShares: deps.readWatchedShares,
        capturePeerAccess: deps.capturePeerAccess,
      }
    : {
        capturePeerAccess: deps.capturePeerAccess,
      };
  const watch = createProviderShareWatch({
    events: deps.events,
    generation: () => deps.lifecycle.runtimeKey(),
    ownerStamp: deps.ownerStamp,
    isProfileHeld: deps.isProfileHeld,
    holdGeneration: deps.holdGeneration,
    online: deps.online,
    windows: deps.windows ?? readProviderShareApprovalWindows,
    ...peerReaderPorts,
    markActive: durationMs => deps.lifecycle.markActive?.(durationMs),
    onRefresh: listener => deps.lifecycle.onOwnedChanged(listener),
    onScopeChanged(listener) {
      const offs: Unsubscribe[] = [];
      try {
        offs.push(deps.lifecycle.onRuntimeChanged(listener));
        if (deps.onBoundary) offs.push(deps.onBoundary(listener));
        if (deps.onOnlineChanged) offs.push(deps.onOnlineChanged(listener));
      } catch (error) {
        for (const off of offs.splice(0)) {
          try { off(); } catch {}
        }
        throw error;
      }
      return () => {
        for (const off of offs.splice(0)) {
          try { off(); } catch {}
        }
      };
    },
    now: deps.now,
    warn: deps.warn,
  });

  return {
    start: watch.start,
    stop: watch.stop,
    refresh: watch.refresh,
    unwatch: (target: ShareWatchTarget) => watch.unwatch(target),
    activeHosts: watch.activeHosts,
    watchingCount: watch.watchingCount,
    remoteManage: {
      onApprovalWatchRegistered: (registered: ShareWatchRegistration) => {
        watch.register(registered);
      },
      forgetWatchedRequest: (requestId: string) => {
        watch.forget(requestId);
      },
    },
  };
}

export type HostProviderShareWatch = ReturnType<typeof createHostProviderShareWatch>;
