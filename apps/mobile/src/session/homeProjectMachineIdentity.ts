import { deviceDisplayName } from '@/device-link/deviceName';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import type { MobileHomePresentation } from './mobileHome';

export interface HomeProjectMachineIdentity {
  deviceId: string;
  displayLabel: string;
  disconnected: boolean;
  hideLabel: boolean;
}

type HomeProjectConnection = Pick<DeviceLinkContextValue, 'getPresenceAvailability'> & {
  unresponsiveDevices: ReadonlySet<string>;
  revokedDevices: ReadonlySet<string>;
};

export function buildHomeProjectMachineIdentities(
  home: Pick<MobileHomePresentation, 'projects' | 'deviceFilters' | 'selectedDeviceId'>,
  connection: HomeProjectConnection,
  groupedByDevice = false,
): ReadonlyMap<string, HomeProjectMachineIdentity> {
  const filters = new Map(home.deviceFilters.map((device) => [device.deviceId, device]));
  const deviceName = (project: MobileHomePresentation['projects'][number]) =>
    (filters.get(project.deviceId)?.label ?? project.deviceName).trim();
  const devices = home.projects.flatMap((project) => project.deviceId
    ? [{ deviceId: project.deviceId, name: deviceName(project) }] : []);
  const identities = new Map<string, HomeProjectMachineIdentity>();
  for (const project of home.projects) {
    if (!project.deviceId) continue;
    const name = deviceName(project);
    identities.set(project.key, {
      deviceId: project.deviceId,
      displayLabel: deviceDisplayName(project.deviceId, name, devices),
      disconnected: connection.getPresenceAvailability(project.deviceId) === false
        || connection.unresponsiveDevices.has(project.deviceId)
        || connection.revokedDevices.has(project.deviceId),
      hideLabel: groupedByDevice || home.selectedDeviceId === project.deviceId,
    });
  }
  return identities;
}
