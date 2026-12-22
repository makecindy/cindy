import { app } from 'electron';
import { isHostClientMode } from './host-client-mode.js';
import { getUserDataDir } from './userDataPath.js';
import { createBrowserBackendSettingsStore } from './browser-backend-settings-store.js';
import { portableOverrideSettings, type PortableOverrideSettings } from './maker-host/override-settings-file.js';
const runtime = createBrowserBackendSettingsStore(() => app.getPath('userData'));
export type { BrowserBackendSettings } from './browser-backend-settings-store.js';
export const { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, resetBrowserBackendSettings, __testing, inspectBrowserBackendSettings, getHostBrowserBackendStore } = runtime;
const embedded = portableOverrideSettings(getHostBrowserBackendStore, {
  omitKeys: ['useRealProfile'],
});

export const browserBackendPortableSettings: PortableOverrideSettings = {
  readCustomized() {
    if (!isHostClientMode()) return embedded.readCustomized();
    const saved = inspectBrowserBackendSettings(getUserDataDir());
    return saved.status === 'ready' && Object.hasOwn(saved.raw, 'kind') ? { kind: saved.value.kind } : {};
  },
  async applyPatch(select, check, publish) {
    return embedded.applyPatch(select, () => {
      if (isHostClientMode()) throw new Error('Browser settings are owned by Host');
      check?.();
    }, publish);
  },
};
