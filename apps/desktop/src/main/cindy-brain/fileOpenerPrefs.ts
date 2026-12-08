import { randomUUID } from 'node:crypto';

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

let fileOpenerPrefEpoch = randomUUID();
let fileOpenerPrefRevision = 0;

export function getPluginFileOpenerEpoch(): string {
  return fileOpenerPrefEpoch;
}

export function getPluginFileOpenerRevision(): number {
  return fileOpenerPrefRevision;
}

export function _resetPluginFileOpenerRuntimeForTests(): void {
  fileOpenerPrefEpoch = randomUUID();
  fileOpenerPrefRevision = 0;
}

export function isPluginFileOpenerEnabled(instance: string): boolean {
  store.invalidateIfChanged();
  return store.read()[instance] !== false;
}

export function setPluginFileOpenerEnabled(instance: string, enabled: boolean): number {
  store.writePatch({ [instance]: enabled });
  fileOpenerPrefRevision += 1;
  return fileOpenerPrefRevision;
}
