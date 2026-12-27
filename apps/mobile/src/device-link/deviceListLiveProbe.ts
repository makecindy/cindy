import { probeMachineStatuses, type MachineStatusInvoker } from './machineStatusStore';
import { probeMobilePeerUpdates } from './peerAppUpdateStore';
import { probeMobileRemoteDesktopSessionsBatch } from './remoteDesktopSessionStore';
import { probeMobileWolProxies, type MobileWolPeerReader } from './wolStore';

export async function probeDeviceListLive(
  invoke: MachineStatusInvoker,
  statusTargets: readonly string[],
  updateTargets: readonly { deviceId: string; observedVersion?: string | null }[],
  options: {
    force?: boolean;
    shouldContinue?: () => boolean;
    remoteDesktopSessionTargets?: readonly string[];
    wolProxyTargets?: readonly string[];
    readWolPeer?: MobileWolPeerReader;
  } = {},
): Promise<void> {
  const shouldContinue = options.shouldContinue ?? (() => true);
  await probeMachineStatuses(invoke, statusTargets, { force: options.force, shouldContinue });
  if (!shouldContinue()) return;
  if (options.remoteDesktopSessionTargets && options.remoteDesktopSessionTargets.length > 0) {
    await probeMobileRemoteDesktopSessionsBatch(invoke, options.remoteDesktopSessionTargets, {
      force: options.force,
      shouldContinue,
    });
    if (!shouldContinue()) return;
  }
  await probeMobilePeerUpdates(invoke, updateTargets, { force: options.force, shouldContinue });
  if (!shouldContinue()) return;
  if (options.wolProxyTargets && options.wolProxyTargets.length > 0) {
    await probeMobileWolProxies(invoke, options.wolProxyTargets, {
      force: options.force,
      shouldContinue,
      readPeer: options.readWolPeer,
    });
  }
}
