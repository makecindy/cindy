import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export type FileOpenerMode = 'manual' | 'automatic';

function preferences(file: string) {
  return createOverrideSettingsFile<Record<string, boolean>>({
    filePath: () => ownerScopedUserDataPath(file),
    defaults: {},
    normalize: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
          Object.values(raw).some(value => typeof value !== 'boolean')) {
        throw new Error('Invalid file opener preferences');
      }
      return Object.fromEntries(Object.entries(raw).filter(([key]) => key !== '__proto__'));
    },
    log: desktopMakerLogger.child('plugin-file-openers'),
    label: 'plugin-file-openers',
    preserveUnreadableFile: true,
  });
}

const legacy = preferences('plugin-file-openers.json');
const store = preferences('plugin-file-openers-v2.json');

export async function snapshotFileOpeners(
  approvedInstances: () => string[],
  assertWritable: () => void,
): Promise<void> {
  store.invalidateIfChanged();
  if (store.readStrict().initialized) return;
  await store.updateAtomic(({ value }) => {
    if (value.initialized) return null;
    legacy.invalidateIfChanged();
    const old = legacy.readStrict();
    const snapshot: Record<string, boolean> = { initialized: true };
    for (const id of approvedInstances()) {
      snapshot[`manual:${id}`] = snapshot[`automatic:${id}`] = old[id] !== false;
    }
    return snapshot;
  }, { assertWritable });
}

export function isPluginFileOpenerEnabled(instance: string, mode: FileOpenerMode = 'manual'): boolean {
  store.invalidateIfChanged();
  const prefs = store.read();
  if (store.isUnreadable()) return false;
  if (prefs.initialized) return prefs[`${mode}:${instance}`] ?? mode === 'manual';
  legacy.invalidateIfChanged();
  return legacy.read()[instance] !== false && !legacy.isUnreadable();
}

export async function setPluginFileOpenerEnabled(
  instance: string,
  enabled: boolean,
  assertWritable: () => void,
  mode: FileOpenerMode,
): Promise<void> {
  await store.updateAtomic(({ value }) => {
    if (!value.initialized) throw new Error('Missing file opener snapshot');
    return { [`${mode}:${instance}`]: enabled };
  }, { assertWritable });
}
