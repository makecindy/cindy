import { createHardOfflineMemory, type HardOfflineMemory } from '../../../desktop/src/main/maker-ipc/hardOfflineMemoryCore.ts';
import type { HostOutboundProbePorts } from './hostNetworkRecoveryCore.ts';

export const HOST_NETWORK_SIGNALS_NOTES = {
  offline: '断网记忆用桌面同一份规则（hardOfflineMemoryCore）：硬断网失败记下时间，两分钟内且之后没有确认过联网就算本机离线；出站探测成功或确认联网即清除。Node 没有系统联网状态，所以 Host 只看这份记忆。',
  probe: '出站探测照桌面口径记账：探测抛错或回 502/503/504 记为硬断网，其余状态记为联网；没有探测地址时探测直接算联网，同样清除记忆。每次探测发起取单调递增序号，另维护只增不减的已确认联网序号（探测成功确认到自身序号，直接确认或无探测地址确认到当前最大发起序号以盖住所有在途探测）：探测失败仅在自身序号大于已确认序号时记硬断网，避免旧失败覆盖更新的联网确认；探测成功照旧总是记联网（包括较早发起、在较新失败后返回的成功，响应此刻到达即说明此刻联网）。返回值与抛错照旧透传。',
  presence: '设备上线只认设备链路给出的同账号设备，且只在离线到在线的那一下转发，重复的在线快照不再转发；同一个等待只续一次由自动恢复保证。',
  lifetime: '订阅绑在当前设备链路和属主上：属主失效、hold 或关闭时退订；会话稳定、设备链路重建或解除 hold 后经 sync 按当前链路重新订阅。迟到的上线事件要同时满足仍是这次订阅、属主没变、没有 hold，才会转给自动恢复。同一条链路的 presence 必须每次是同一个对象，换了对象就当作换链路退订。',
  reachable: '可达判断不依赖订阅，每次现读当前设备链路；hold、边界未定或已关闭时一律算不可达。自动恢复判断可达时顺带对齐订阅，设备链路晚于会话稳定才建好、接线漏了 sync 时，下一次判断就能接上。',
} as const;

export interface HostHardOfflineSignals extends HardOfflineMemory {
  observeProbe(ports: HostOutboundProbePorts): HostOutboundProbePorts;
}

export function createHostHardOfflineSignals(now: () => number): HostHardOfflineSignals {
  const memory = createHardOfflineMemory({ now });
  let nextProbeSeq = 0;
  let confirmedOnlineThroughSeq = 0;
  const noteOutboundOnline = (): void => {
    confirmedOnlineThroughSeq = nextProbeSeq;
    memory.noteOutboundOnline();
  };
  return {
    noteHardOffline: () => memory.noteHardOffline(),
    noteOutboundOnline,
    isLocallyOffline: () => memory.isLocallyOffline(),
    observeProbe(ports: HostOutboundProbePorts): HostOutboundProbePorts {
      return {
        probeUrl() {
          const url = ports.probeUrl();
          if (!url) noteOutboundOnline();
          return url;
        },
        async fetch(url, init) {
          const probeSeq = ++nextProbeSeq;
          let response: { status: number };
          try {
            response = await ports.fetch(url, init);
          } catch (error) {
            if (probeSeq > confirmedOnlineThroughSeq) memory.noteHardOffline();
            throw error;
          }
          if (response.status === 502 || response.status === 503 || response.status === 504) {
            if (probeSeq > confirmedOnlineThroughSeq) memory.noteHardOffline();
          } else {
            if (probeSeq > confirmedOnlineThroughSeq) confirmedOnlineThroughSeq = probeSeq;
            memory.noteOutboundOnline();
          }
          return response;
        },
      };
    },
  };
}

export interface HostSameAccountPresence {
  isOnline(deviceId: string): boolean;
  onPeerOnline(listener: (deviceId: string) => void): () => void;
}

export interface HostRemoteDeviceOnlinePorts {
  presence(): HostSameAccountPresence | null;
  scope(): string | null;
  held(): boolean;
  notify(deviceId: string): void;
}

export interface HostRemoteDeviceOnline {
  sync(): void;
  isReachable(deviceId: string): boolean;
  close(): void;
}

export function createHostRemoteDeviceOnline(ports: HostRemoteDeviceOnlinePorts): HostRemoteDeviceOnline {
  type Binding = { presence: HostSameAccountPresence; scope: string; off: () => void };
  let bound: Binding | null = null;
  let closed = false;

  const unbind = () => {
    const binding = bound;
    bound = null;
    binding?.off();
  };
  const current = (binding: Binding) =>
    !closed && bound === binding && !ports.held() && ports.scope() === binding.scope && ports.presence() === binding.presence;

  function sync(): void {
    if (closed) return;
    const scope = ports.scope();
    const presence = scope === null || ports.held() ? null : ports.presence();
    if (bound && presence === bound.presence && scope === bound.scope) return;
    unbind();
    if (!presence || scope === null) return;
    const binding: Binding = { presence, scope, off: () => {} };
    bound = binding;
    const off = presence.onPeerOnline(deviceId => {
      if (current(binding)) ports.notify(deviceId);
      else if (bound === binding) unbind();
    });
    if (bound === binding) binding.off = off;
    else off();
  }

  return {
    sync,
    isReachable(deviceId: string): boolean {
      if (closed) return false;
      sync();
      if (ports.held() || ports.scope() === null) return false;
      return ports.presence()?.isOnline(deviceId) === true;
    },
    close(): void {
      closed = true;
      unbind();
    },
  };
}
