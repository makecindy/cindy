import { RECOVERED_SETTINGS_SECTION } from '../shared/appPreferenceControl.js';
import { notifyAppSettingsChanged } from './app-settings/changes.js';
import { broadcastModelSettingsChanged } from './app-settings/models.js';
import { publishAppearanceFromOwner } from './appearance-settings-ipc.js';
import { readAppearanceSettings } from './appearance-settings-store.js';
import { createLogger } from './logger.js';
import { broadcastProjectOrderFromFile } from './projectOrderStore.js';
import { getQuotaOverviewService } from './quota-overview/service.js';
import { refreshAfterSettingsRecovery } from './settingsRecoveryCore.js';
import { broadcastSidebarSettingsFromFile } from './sidebarSettingsStore.js';

const log = createLogger('settings-recovery');
const refreshAppearance = () => publishAppearanceFromOwner(readAppearanceSettings());

export function registerSettingsRecoveryRefresh(): () => void {
  return refreshAfterSettingsRecovery({
    refreshOne: {
      sidebar: broadcastSidebarSettingsFromFile,
      'project-order': broadcastProjectOrderFromFile,
      menubar: () => getQuotaOverviewService().reloadSettings(),
      memory: () => notifyAppSettingsChanged('memory'),
      appearance: refreshAppearance,
      'custom-wallpaper': refreshAppearance,
      'wallpaper-playlist': refreshAppearance,
    },
    providersChanged: broadcastModelSettingsChanged,
    settingsPageChanged: () => notifyAppSettingsChanged(RECOVERED_SETTINGS_SECTION),
    failed: (label, error) => log.warn('could not refresh the screen after a settings file became readable again', {
      label,
      error: error instanceof Error ? error.message : String(error),
    }),
  });
}
