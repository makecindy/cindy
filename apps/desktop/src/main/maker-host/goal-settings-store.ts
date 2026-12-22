import path from 'node:path';

import { getUserDataDir } from '../userDataPath.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { DEFAULT_GOAL_SETTINGS, normalizeGoalSettings, type GoalSettings } from '../goal-host/settings.js';
export type { GoalSettings } from '../goal-host/settings.js';

const log = desktopMakerLogger.child('goal-settings-store');

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'goal-settings.json');
}

const store = createOverrideSettingsFile<GoalSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULT_GOAL_SETTINGS,
  normalize: normalizeGoalSettings,
  log,
  label: 'goal',
});

export function readGoalSettings(): GoalSettings {
  return store.read();
}

export function readGoalSettingsState(): OverrideSettingsState<GoalSettings> {
  return store.readState();
}

export function writeGoalSettings(patch: Partial<GoalSettings>): void {
  store.writePatch(patch);
  log.info('goal settings written', { ...patch });
}

export function resetGoalSettings(): GoalSettings {
  return store.reset();
}

export const __testing = { normalize: normalizeGoalSettings, DEFAULTS: DEFAULT_GOAL_SETTINGS };

export const goalPortableSettings = portableOverrideSettings(store);
