import { getUserDataDir } from '../userDataPath.js';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

const log = desktopMakerLogger.child('shared-global-skills-settings');

export interface SharedGlobalSkillsSettings {
  crossAgentSyncEnabled: boolean;
}

const DEFAULTS: SharedGlobalSkillsSettings = {
  crossAgentSyncEnabled: false,
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'shared-global-skills-settings.json');
}

function normalize(raw: unknown): SharedGlobalSkillsSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    crossAgentSyncEnabled:
      typeof r.crossAgentSyncEnabled === 'boolean'
        ? r.crossAgentSyncEnabled
        : DEFAULTS.crossAgentSyncEnabled,
  };
}

const store = createOverrideSettingsFile<SharedGlobalSkillsSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'shared global skills',
});

export function readSharedGlobalSkillsSettings(): SharedGlobalSkillsSettings {
  store.invalidateIfChanged();
  return store.read();
}

export function readSharedGlobalSkillsSettingsState(): OverrideSettingsState<SharedGlobalSkillsSettings> {
  store.invalidateIfChanged();
  return store.readState();
}

export const sharedGlobalSkillsPortableSettings = portableOverrideSettings(store);
