import { deviceDisplayName } from '@/device-link/deviceName';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import type { LocalNetworkStatus } from '@/device-link/localNetworkStatus';
import type { MobileHomePresentation } from './mobileHome';

export interface HomeProjectMachineIdentity {
  deviceId: string;
  displayLabel: string;
  disconnected: boolean;
  hideLabel: boolean;
}

type HomeProjectConnection = Pick<DeviceLinkContextValue, 'getPresenceAvailability' | 'status'> & {
  network: LocalNetworkStatus;
  revokedDevices: ReadonlySet<string>;
};

export function isHomeDeviceDisconnected(deviceId: string, connection: HomeProjectConnection): boolean {
  // Cached presence is not authoritative while the phone cannot reach the relay.
  return connection.revokedDevices.has(deviceId)
    || (connection.network !== 'unavailable' && connection.status === 'online'
      && connection.getPresenceAvailability(deviceId) === false);
}

/** Mirrors Desktop remoteProjectIdentity: only visible, distinct devices disambiguate names. */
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
      disconnected: isHomeDeviceDisconnected(project.deviceId, connection),
      // As on Desktop, an explicit device heading makes the inline label redundant.
      hideLabel: groupedByDevice || home.selectedDeviceId === project.deviceId,
    });
  }
  return identities;
}
