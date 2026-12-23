import { randomUUID } from 'node:crypto';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.ts';
import {
  createHostNetworkRecovery,
  createHostOutboundProbe,
  type HostNetworkRecoveryClock,
  type HostNetworkRecoveryCoordinator,
  type HostNetworkRecoveryPorts,
  type HostOutboundProbePorts,
} from '../agent/hostNetworkRecoveryCore.ts';

export const HOST_NETWORK_RECOVERY_ASSEMBLY_NOTES = {
  dormant: '休眠装配：不进 hostIpcEntries、不被生产模块加载。合装时由 main.ts 用 startupNetworkWaits 建唯一一份，把 onNetworkRecoverableError 交给协调器、onRecoverableError 交给额度等待，并按合装条件接上 note* 与生命周期。',
  lifecycle: '属主会话失效即 suspend，会话稳定且未 hold 时 resume；hold 由输入队列的 hold 与解除回调驱动；close 解除订阅并 dispose。',
  readRow: 'readRow 接 getSessionRowSnapshotStrict：读失败要抛出才算「无法判断」，非 Strict 版吞错返回 null 会被当成会话已不在。',
} as const;

export interface HostNetworkRecoveryInputQueue {
  orcaCoordinator(): HostNetworkRecoveryCoordinator | null;
  isHeldForDesktop(): boolean;
}

export interface HostNetworkRecoverySources extends HostOutboundProbePorts,
  Pick<HostNetworkRecoveryPorts, 'store' | 'readRow' | 'isSharedTaskActive' | 'goalOwnsProbe' | 'companionShadow' | 'readCompanion'
    | 'isLocallyOffline' | 'isRemoteDeviceReachable' | 'surfaceSuppressedError' | 'log'> {
  inputQueue(): HostNetworkRecoveryInputQueue | null;
  userDataDir(): string;
  ownerScope(): string;
  isBoundaryPending(): boolean;
  onSessionInvalidated(listener: () => void): () => void;
  onSessionStable(listener: () => void): () => void;
  clock?: HostNetworkRecoveryClock;
}

const systemClock: HostNetworkRecoveryClock = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer(fn, delayMs) {
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createHostNetworkRecoveryAssembly(sources: HostNetworkRecoverySources) {
  const recovery = createHostNetworkRecovery({
    coordinator: () => sources.inputQueue()?.orcaCoordinator() ?? null,
    store: sources.store,
    scope: () => (sources.isBoundaryPending() ? null : sources.ownerScope()),
    held: () => sources.inputQueue()?.isHeldForDesktop() !== false,
    readRow: sources.readRow,
    autoResumeEnabled: () => readInterruptedTurnAutoResumeSettingsFrom(sources.userDataDir()).enabled,
    isSharedTaskActive: sources.isSharedTaskActive,
    goalOwnsProbe: sources.goalOwnsProbe,
    companionShadow: sources.companionShadow,
    readCompanion: sources.readCompanion,
    probeConnectivity: createHostOutboundProbe(sources),
    ...(sources.isLocallyOffline ? { isLocallyOffline: sources.isLocallyOffline } : {}),
    ...(sources.isRemoteDeviceReachable ? { isRemoteDeviceReachable: sources.isRemoteDeviceReachable } : {}),
    ...(sources.surfaceSuppressedError ? { surfaceSuppressedError: sources.surfaceSuppressedError } : {}),
    clock: sources.clock ?? systemClock,
    newId: () => randomUUID(),
    log: sources.log,
  });
  const resume = () => {
    if (sources.isBoundaryPending() || sources.inputQueue()?.isHeldForDesktop() !== false) return;
    void recovery.resume().catch(error => sources.log('network-recovery resume failed', { error: String(error) }));
  };
  const unsubscribe = [
    sources.onSessionInvalidated(() => recovery.suspend()),
    sources.onSessionStable(resume),
  ];
  let closed = false;
  return {
    recovery,
    onHeld: () => recovery.suspend(),
    onReleased: resume,
    close(): void {
      if (closed) return;
      closed = true;
      for (const stop of unsubscribe) stop();
      recovery.dispose();
    },
  };
}
