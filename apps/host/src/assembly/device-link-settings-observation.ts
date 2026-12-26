import { DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import type { HostFamilyAssembly } from './context.js';
import type { wireDeviceLinkSettingsObservation } from './wiring/device-link-settings-observation.js';

type Source = ReturnType<typeof wireDeviceLinkSettingsObservation>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

export const deviceLinkSettingsObservationFamily = {
  family: 'device-link-settings-observation',
  ports: { deviceLinkSettingsObservation: 'lazy' },
  resultFields: {},
  bind: ctx => ({
    [DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL]: (args, request) => ctx.deviceLinkSettingsObservation(args, request),
  }),
} satisfies HostFamilyAssembly;
