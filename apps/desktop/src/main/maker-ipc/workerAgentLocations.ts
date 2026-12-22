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

export async function readWorkerAgentLocations(options?: { favoriteSources?: boolean }): Promise<WorkerAgentLocationsReadResult> {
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

export async function listWorkerAgentLocations(): Promise<WorkerAgentLocation[]> {
  return (await readWorkerAgentLocations()).locations;
}
