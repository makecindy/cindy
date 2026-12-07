/**
 * untrustedTransportDevicesStore —— 控制端内存镜像:哪些目标设备因 Agent-Net 传输模式签名校验未通过而被本机拒链。
 * ---------------------------------------------------------------------------
 * 真相源在 main 的 device-link 运行时（DeviceLinkClient `onTransportAttestationRejected`）：
 * renderer 只镜像 getState().untrustedTransportDeviceIds 初值 + UNTRUSTED_TRANSPORT_CHANGED push 增量，
 * 由 useDeviceLinkRemoteProjects 统一接线（与 unresponsiveDevicesStore 同生命周期）。
 *
 * 消费方：
 *  - useRemoteSessionConnection：主链路在线但对端校验未通过 → 'identity-untrusted'（替代误报的 host-offline）；
 *  - CCAgentSidebarUpper：侧栏任务区显示身份校验未通过与处理入口（替代无限自动重试提示）；
 *  - DeviceManagementCards / MyDevicesPanel / RemoteConnectionV2Section / DeviceInfoTooltip：
 *    设备面板与拓扑显示「身份校验未通过」而非健康在线。
 *
 * getSnapshot 返回稳定引用（仅内容变化时换新），契合 useSyncExternalStore（无 tearing）。
 */

const untrusted = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function recompute(): void {
  snapshot = new Set(untrusted);
  for (const l of listeners) l();
}

export const untrustedTransportDevicesStore = {
  /** 应用一条 UNTRUSTED_TRANSPORT_CHANGED push（幂等）。 */
  apply(deviceId: string, isUntrusted: boolean): void {
    if (isUntrusted ? untrusted.has(deviceId) : !untrusted.has(deviceId)) return;
    if (isUntrusted) untrusted.add(deviceId);
    else untrusted.delete(deviceId);
    recompute();
  },
  /** 全清（登出 / 停止 / 卸载；重挂载时由 getState 初值重建）。 */
  clearAll(): void {
    if (untrusted.size === 0) return;
    untrusted.clear();
    recompute();
  },
  has(deviceId: string): boolean {
    return untrusted.has(deviceId);
  },
  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getSnapshot(): ReadonlySet<string> {
    return snapshot;
  },
};
