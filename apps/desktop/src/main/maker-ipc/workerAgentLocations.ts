import { getAppCapabilities } from '../appCapabilities.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { isAccessRevokedByPeer } from '../device-link/index.js';
import { getReceivedShares, providerShareAgentDeviceId } from '../device-link/providerShareGuest.js';
import { isExecutionDeviceCandidate } from './orcaRemoteWorkers.js';
import type { ControlledModelLocation } from '../../shared/controlledModelCatalog.js';

export type WorkerAgentLocation = ControlledModelLocation;
export type WorkerAgentLocationsReadResult =
  | { status: 'complete'; locations: WorkerAgentLocation[] }
  | { status: 'degraded'; locations: WorkerAgentLocation[] };

/**
 * Lead 的 list_available_models 与插件 GET /agent-models 共用的 Worker Agent 位置：
 * 同账号在线、开了远程控制的电脑，以及收到的、未暂停的分享。只列位置不读目录；
 * 那台没开放供应商时按位置再列模型会是空的。分享不写分享者的电脑名
 * （provider-sharing.md §6），写「供应商 · 分享者」。不含本机。
 */
export async function readWorkerAgentLocations(options?: { favoriteSources?: boolean }): Promise<WorkerAgentLocationsReadResult> {
  // Same account-plane gate as device-link IPC and quota-overview: never query
  // /api/device-link/devices before login, in local mode, or mid-account-switch.
  if (!getAppCapabilities().canUseDeviceLink) {
    return { status: isAppSessionBoundaryPending() ? 'degraded' : 'complete', locations: [] };
  }
  let devices: Awaited<ReturnType<typeof handleListDevices>>['devices'] = [];
  let complete = true;
  try {
    ({ devices } = await handleListDevices(deviceDirectoryDeps()));
  } catch {
    complete = false;
  }
  const shares = getReceivedShares().filter((share) => share.status === 'active');
  const locations = [
    ...devices
      .filter(device => isExecutionDeviceCandidate(device) && !isAccessRevokedByPeer(device.deviceId))
      .map((device) => ({ agentDeviceId: device.deviceId, name: device.name || device.deviceId })),
    ...shares.flatMap((share) => {
      try {
        return [{
          agentDeviceId: providerShareAgentDeviceId(share.shareId),
          name: `${share.providerLabel} · ${share.owner.displayName}`,
          ...(options?.favoriteSources ? { favoriteSource: {
            shareId: share.shareId, memberId: share.memberId, providerId: share.providerId,
            owner: { region: share.owner.region },
          } } : {}),
        }];
      } catch {
        return [];
      }
    }),
  ];
  return complete ? { status: 'complete', locations } : { status: 'degraded', locations };
}

/** Keeps the existing best-effort array contract for non-plugin callers. */
export async function listWorkerAgentLocations(): Promise<WorkerAgentLocation[]> {
  return (await readWorkerAgentLocations()).locations;
}
