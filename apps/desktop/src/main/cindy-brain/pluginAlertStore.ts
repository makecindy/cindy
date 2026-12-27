import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { normalizeAlertList, setAlertChoice, selectedPhones, type AlertList } from './pluginAlertTargets.js';

const choices = createOverrideSettingsFile<AlertList>({
  filePath: () => ownerScopedUserDataPath('plugin-alerts.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { targets: [] },
  normalize: normalizeAlertList,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
  label: 'plugin-alerts',
  log: desktopMakerLogger.child('plugin-alerts'),
});

export function readPluginAlert(key: string, device: string): boolean | undefined {
  if (isAppSessionBoundaryPending()) return;
  try {
    return choices.readStrict().targets.some((t) => t.key === key && t.device === device);
  } catch {
    return undefined;
  }
}

export async function writePluginAlert(
  key: string,
  device: string,
  enabled: boolean,
  assertCurrent: () => void,
) {
  const result = await choices.commitAtomic(
    (state) => ({
      set: setAlertChoice(state.value, key, device, enabled, Date.now()),
    }),
    {
      assertCurrent,
      assertWritable: () => {
        if (isAppSessionBoundaryPending()) throw Error('OWNER_CHANGED');
      },
    },
  );
  return result.value.targets.some((t) => t.key === key && t.device === device);
}

export function pluginAlertPhones(key: string, at: number): string[] {
  if (isAppSessionBoundaryPending()) return [];
  try {
    return selectedPhones(choices.readStrict(), key, at, Date.now());
  } catch {
    return [];
  }
}
