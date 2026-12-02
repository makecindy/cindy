import { app } from 'electron';
import { createBrowserBackendSettingsStore } from './browser-backend-settings-store.js';
import { portableOverrideSettings } from './maker-host/override-settings-file.js';
const runtime = createBrowserBackendSettingsStore(() => app.getPath('userData'));
export type { BrowserBackendSettings } from './browser-backend-settings-store.js';
export const { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, writeBrowserAutoCloseTaskTabs, resetBrowserBackendSettings, __testing, inspectBrowserBackendSettings, getHostBrowserBackendStore } = runtime;
/** New-computer setup copies the backend choice. Browser consent and tab cleanup stay local. */
export const browserBackendPortableSettings = portableOverrideSettings(getHostBrowserBackendStore, {
  omitKeys: ['useRealProfile', 'autoCloseTaskTabs'],
});
