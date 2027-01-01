import type { createHostDeviceLink } from '../../device-link.js';
import type { HostRemoteDesktop } from '../../device-link/remoteDesktopCore.js';

export interface DeviceLinkReadsServices {
  readonly deviceLink?: () => ReturnType<typeof createHostDeviceLink> | null;
  readonly hostRemoteDesktop?: HostRemoteDesktop;
}

export function wireDeviceLinkReads(services: DeviceLinkReadsServices) {
  return {
    deviceLinkReads: () => services.deviceLink?.() ?? null,
    remoteDesktopService: services.hostRemoteDesktop,
  };
}
