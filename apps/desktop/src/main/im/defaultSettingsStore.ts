import path from 'node:path';
import { app } from 'electron';
import { claimLegacyImPath, ownerScopedImUserDataPath } from './ownerScopedStorage.js';
import { createHostImDefaultsStore as createClosedStore, createImDefaultSettingsStore } from './defaultSettingsStoreCore.js';

export { __testing, inspectImDefaultSettings, interpretHostImDefaults } from './defaultSettingsStoreCore.js';

const ownerSettingsPath = () => ownerScopedImUserDataPath('im-default-settings.json');
export const {
  isImDefaultSettingsUnreadable,
  readImDefaultSettings,
  readImDefaultSettingsState,
  writeImDefaultSettingsPatch,
  previewImDefaultSettingsPatch,
  resetImDefaultSettings,
  resetImDefaultSettingsGlobal,
  resetImDefaultSettingsChannel,
} = createImDefaultSettingsStore(() => {
  const scoped = ownerSettingsPath();
  claimLegacyImPath(path.join(app.getPath('userData'), 'im-default-settings.json'), scoped);
  return scoped;
});

export function createHostImDefaultsStore() {
  return createClosedStore(ownerSettingsPath);
}
