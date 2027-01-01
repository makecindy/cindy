import { refreshAfterSettingsRecovery } from '../../../desktop/src/main/settingsRecoveryCore.js';
import { APP_SETTINGS_CHANGED, RECOVERED_SETTINGS_SECTION } from '../../../desktop/src/shared/appPreferenceControl.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { SidebarSettingsValue } from '../sidebar-settings-change.js';

export interface HostSettingsRecoveryPorts {
  publish(event: { type: string } & Record<string, unknown>): void;
  ownerStamp(): DataOwnerPushStamp | null;
  readSidebar(): SidebarSettingsValue;
  memoryChanged(): void;
  providersChanged(): void;
  warn(message: string): void;
}

export function startHostSettingsRecovery(ports: HostSettingsRecoveryPorts): () => void {
  return refreshAfterSettingsRecovery({
    refreshOne: {
      sidebar: () => ports.publish({ type: 'settings_changed', domain: 'sidebar', value: ports.readSidebar() }),
      memory: ports.memoryChanged,
    },
    providersChanged: ports.providersChanged,
    settingsPageChanged: () => {
      const ownerStamp = ports.ownerStamp();
      if (!ownerStamp) return;
      ports.publish({
        type: 'plugin_push',
        channel: APP_SETTINGS_CHANGED,
        payload: { section: RECOVERED_SETTINGS_SECTION, ownerStamp },
        ownerStamp,
      });
    },
    failed: label => ports.warn(`settings recovery refresh failed: ${label}`),
  });
}
