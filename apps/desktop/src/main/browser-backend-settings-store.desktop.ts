import { app } from 'electron';
import { createBrowserBackendSettingsStore } from './browser-backend-settings-store.js';
import { portableOverrideSettings } from './maker-host/override-settings-file.js';
const runtime = createBrowserBackendSettingsStore(() => app.getPath('userData'));
export type { BrowserBackendSettings } from './browser-backend-settings-store.js';
export const { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, resetBrowserBackendSettings, __testing, inspectBrowserBackendSettings, getHostBrowserBackendStore } = runtime;
/** New-computer setup: backend choice only; `useRealProfile` is per-computer privacy consent. */
export const browserBackendPortableSettings = portableOverrideSettings(getHostBrowserBackendStore, {
  omitKeys: ['useRealProfile'],
});
