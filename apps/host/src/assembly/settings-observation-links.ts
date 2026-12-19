import type { DeviceLinkCloseEpochs } from '@cindy/maker-shared/device-link-revocation';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { deviceLinkSettingsObservation } from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { createLinkSettingsObservations } from '../device-link/settingsObservationLinksCore.js';
import { createHostSettingsObservation } from './settings-observation.js';

type SettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;
type Attached = ReturnType<ReturnType<typeof createHostSettingsObservation>['attach']>;

export function createHostLinkSettingsObservations<Link extends object>(ports: Parameters<typeof createHostSettingsObservation>[0] & {
  enabled?: boolean;
  onProfileHold?(listener: () => void): () => void;
}) {
  const enabled = ports.enabled === true;
  const links = createLinkSettingsObservations<SettingsStore, DeviceLinkCloseEpochs, Attached, HostIpcHandlerContext, Link>({
    enabled,
    create() {
      const host = createHostSettingsObservation(ports);
      return { attach: host.attach, binding: host.binding, retire: host.observation.retire };
    },
    boundaries: [onAppSessionInvalidated, ...ports.onProfileHold ? [ports.onProfileHold] : []],
  });
  return {
    entry: deviceLinkSettingsObservation,
    enabled,
    start: links.start,
    stop: links.stop,
    retire: links.retire,
    current: links.current,
    dispose: links.dispose,
    binding: links.binding,
    bindings: enabled ? { [deviceLinkSettingsObservation.channel]: links.binding } : {},
  };
}
