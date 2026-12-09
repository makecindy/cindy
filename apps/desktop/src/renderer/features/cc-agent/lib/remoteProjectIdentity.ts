import { deviceDisplayName } from '@/lib/deviceName';
import type { DeviceNameSource } from '@cindy/maker-shared/device-list';

export interface RemoteProjectMachineIdentity {
  kind: 'ssh' | 'device-link';
  label: string;
  detail: string | null;
  displayLabel: string;
}

interface RemoteProjectIdentitySource {
  scope: 'local' | 'remote';
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  deviceLinkDeviceName: string | null;
  remoteMachineIdentity?: RemoteProjectMachineIdentity | null;
}

function joinIdentity(label: string, detail: string | null): string {
  return detail ? `${label} · ${detail}` : label;
}

export interface ResolveRemoteProjectIdentityOptions {
  devices?: readonly DeviceNameSource[];
}

export function collectProjectDevices(
  projects: readonly Pick<RemoteProjectIdentitySource, 'deviceLinkDeviceId' | 'deviceLinkDeviceName'>[],
): DeviceNameSource[] {
  const devices = new Map<string, DeviceNameSource>();
  for (const project of projects) {
    if (project.deviceLinkDeviceId) devices.set(project.deviceLinkDeviceId, {
      deviceId: project.deviceLinkDeviceId, name: project.deviceLinkDeviceName,
    });
  }
  return [...devices.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
}

export function resolveRemoteProjectMachineIdentity(
  project: Omit<RemoteProjectIdentitySource, 'remoteMachineIdentity'>,
  sshHosts: readonly RemoteHostSnapshot[],
  options?: ResolveRemoteProjectIdentityOptions,
): RemoteProjectMachineIdentity | null {
  if (project.scope !== 'remote') return null;

  if (project.deviceLinkDeviceId) {
    const name = deviceDisplayName(project.deviceLinkDeviceId, project.deviceLinkDeviceName, options?.devices);
    const detail = null;
    return {
      kind: 'device-link',
      label: name,
      detail,
      displayLabel: joinIdentity(name, detail),
    };
  }

  if (!project.remoteHostId) return null;
  const host = sshHosts.find((candidate) => candidate.config.id === project.remoteHostId);
  if (!host) {
    return {
      kind: 'ssh',
      label: project.remoteHostId,
      detail: null,
      displayLabel: project.remoteHostId,
    };
  }

  const endpoint = `${host.config.user}@${host.config.hostname}${
    host.config.port === 22 ? '' : `:${host.config.port}`
  }`;
  const displayName = host.config.displayName?.trim() || host.config.id;
  const label = displayName === host.config.id
    ? host.config.id
    : `${displayName} (${host.config.id})`;
  return {
    kind: 'ssh',
    label,
    detail: endpoint,
    displayLabel: joinIdentity(label, endpoint),
  };
}

export function getRemoteProjectMachineIdentity(
  project: RemoteProjectIdentitySource,
): RemoteProjectMachineIdentity | null {
  if (project.remoteMachineIdentity !== undefined) return project.remoteMachineIdentity;
  return resolveRemoteProjectMachineIdentity(project, []);
}

export function projectDisplayLabelWithMachine(
  project: RemoteProjectIdentitySource & { displayName: string },
): string {
  const identity = getRemoteProjectMachineIdentity(project);
  return identity ? `${project.displayName} (${identity.displayLabel})` : project.displayName;
}
