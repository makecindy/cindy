import type { HostNetworkRecovery, HostOutboundProbePorts } from '../agent/hostNetworkRecoveryCore.ts';
import {
  createHostHardOfflineSignals,
  createHostRemoteDeviceOnline,
  type HostSameAccountPresence,
} from '../agent/hostNetworkSignalsCore.ts';
import type { HostNetworkRecoverySources } from './host-network-recovery.ts';

export const HOST_NETWORK_SIGNALS_ASSEMBLY_NOTES = {
  dormant: '休眠装配：不进 hostIpcEntries、不被生产模块加载。合装时和 host-network-recovery（或上层恢复装配）建在同一处，各建一份：把 network 展开进 HostNetworkRecoverySources（替换原来的 probeUrl 与 fetch；上层在遇到硬断网失败时调用 noteHardOffline），恢复装配建好后 attach(recovery)，设备链路每次新建后和解除 hold 后（profileHolds 只在 hold 时通知，解除走 onInputReleased）各调一次 sync()，退出时 close()。',
  sources: 'presence 每次现取当前设备链路的 sameAccountPresence()，同一条链路给的是同一个冻结对象，不要每次另包一层；profileHeld 与 onProfileHold 接 profileHolds，会话失效与稳定事件用网络恢复的同一对。',
  confirmed: '有确认联网的信号时调 connectivityConfirmed：先清断网记忆，再通知自动恢复，与桌面 notifyNetworkRecoveryConnectivityConfirmed 一致。',
} as const;

export interface HostNetworkSignalsSources extends HostOutboundProbePorts {
  presence(): HostSameAccountPresence | null;
  ownerScope(): string;
  isBoundaryPending(): boolean;
  profileHeld(): boolean;
  onProfileHold(listener: () => void): () => void;
  onSessionInvalidated(listener: () => void): () => void;
  onSessionStable(listener: () => void): () => void;
  now?(): number;
}

export type HostNetworkSignalSources = Required<Pick<HostNetworkRecoverySources,
  'probeUrl' | 'fetch' | 'isLocallyOffline' | 'isRemoteDeviceReachable'>> & {
  noteHardOffline(): void;
};

type SignalRecovery = Pick<HostNetworkRecovery, 'notifyRemoteDeviceOnline' | 'notifyConnectivityConfirmed'>;

export function createHostNetworkSignalsAssembly(sources: HostNetworkSignalsSources) {
  const offline = createHostHardOfflineSignals(sources.now ?? (() => Date.now()));
  let recovery: SignalRecovery | null = null;
  let closed = false;
  const devices = createHostRemoteDeviceOnline({
    presence: () => sources.presence(),
    scope: () => (sources.isBoundaryPending() ? null : sources.ownerScope()),
    held: () => sources.profileHeld(),
    notify: deviceId => recovery?.notifyRemoteDeviceOnline(deviceId),
  });
  const sync = () => devices.sync();
  const unsubscribe = [sources.onSessionInvalidated(sync), sources.onSessionStable(sync), sources.onProfileHold(sync)];
  const network: HostNetworkSignalSources = {
    ...offline.observeProbe(sources),
    noteHardOffline: () => offline.noteHardOffline(),
    isLocallyOffline: () => offline.isLocallyOffline(),
    isRemoteDeviceReachable: deviceId => devices.isReachable(deviceId),
  };
  return {
    network,
    attach(next: SignalRecovery | null): void {
      if (closed) return;
      recovery = next;
      devices.sync();
    },
    sync,
    connectivityConfirmed(): void {
      offline.noteOutboundOnline();
      recovery?.notifyConnectivityConfirmed();
    },
    close(): void {
      if (closed) return;
      closed = true;
      for (const stop of unsubscribe) stop();
      devices.close();
      recovery = null;
    },
  };
}
