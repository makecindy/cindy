import type { DeviceLinkCloseEpochs } from '@cindy/maker-shared/device-link-revocation';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { deviceLinkSettingsObservation } from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { createLinkSettingsObservations } from '../device-link/settingsObservationLinksCore.js';
import { onHostMainWindowConnected } from '../ipc/document-lifetime.js';
import { createHostSettingsObservation, createHostSettingsOwnership } from './settings-observation.js';

type SettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;
type Attached = ReturnType<ReturnType<typeof createHostSettingsObservation>['attach']>;

export function createHostLinkSettingsObservations<Link extends object>(ports: Omit<Parameters<typeof createHostSettingsObservation>[0], 'committed'> & {
  enabled?: boolean;
  onProfileHold?(listener: () => void): () => void;
  desktopGone?(pid: number): boolean;
}) {
  const enabled = ports.enabled === true;
  const ownership = enabled ? createHostSettingsOwnership(ports.profileDir, ports.desktopGone) : undefined;
  const links = createLinkSettingsObservations<SettingsStore, DeviceLinkCloseEpochs, Attached, HostIpcHandlerContext, Link>({
    enabled,
    create(committed) {
      const host = createHostSettingsObservation({ ...ports, committed, ownership });
      return { attach: host.attach, binding: host.binding, retire: host.observation.retire };
    },
    boundaries: [onAppSessionInvalidated, ...ports.onProfileHold ? [ports.onProfileHold] : []],
    onMainWindow: listener => onHostMainWindowConnected(ports.instanceId, listener),
  });
  return {
    entry: deviceLinkSettingsObservation,
    enabled,
    ownership: ownership?.ownership,
    start: links.start,
    stop: links.stop,
    retire: links.retire,
    current: links.current,
    onDesktopSettingsCommitted: links.onDesktopSettingsCommitted,
    dispose: links.dispose,
    binding: links.binding,
    bindings: enabled ? { [deviceLinkSettingsObservation.channel]: links.binding } : {},
  };
}
