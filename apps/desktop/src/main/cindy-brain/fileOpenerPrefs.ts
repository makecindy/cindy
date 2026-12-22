import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

const store = createOverrideSettingsFile<Record<string, boolean>>({
  filePath: () => ownerScopedUserDataPath('plugin-file-openers.json'),
  defaults: {},
  normalize: (raw) =>
    Object.fromEntries(
      Object.entries(raw && typeof raw === 'object' ? raw : {}).filter(
        ([key, value]) => key !== '__proto__' && typeof value === 'boolean',
      ),
    ),
  log: desktopMakerLogger.child('plugin-file-openers'),
  label: 'plugin-file-openers',
  preserveUnreadableFile: true,
});

export function isPluginFileOpenerEnabled(instance: string): boolean {
  store.invalidateIfChanged();
  return store.read()[instance] !== false;
}

export async function setPluginFileOpenerEnabled(
  instance: string,
  enabled: boolean,
  assertWritable?: () => void,
): Promise<void> {
  await store.writePatchAtomic({ [instance]: enabled }, { assertWritable });
}
