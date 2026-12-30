import type { createHostDeviceLink } from '../../device-link.js';

export interface DeviceLinkReadsServices {
  readonly deviceLink?: () => ReturnType<typeof createHostDeviceLink> | null;
}

export function wireDeviceLinkReads(services: DeviceLinkReadsServices) {
  return {
    deviceLinkReads: () => services.deviceLink?.() ?? null,
  };
}
