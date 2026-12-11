import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { getUserDataDir } from '../userDataPath.js';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('git-safety-settings-store');

export type GitSafetyMode = 'off' | 'existing-git' | 'all-projects';
export function inspectGitSafetySettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: derive(DEFAULTS), normalize: raw => derive(normalize(raw)),
    validate: (raw) => validateOptionalSettingsFields(raw, { mode: value => ['off', 'existing-git', 'all-projects'].includes(String(value)), autoSnapshotEnabled: isSettingBoolean }),
  });
}

export interface GitSafetySettings {
  mode: GitSafetyMode;
  autoSnapshotEnabled: boolean;
  autoInitProjectGit: boolean;
}

interface PersistedGitSafetySettings {
  mode: GitSafetyMode;
}

const DEFAULTS: PersistedGitSafetySettings = {
  mode: 'existing-git',
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'git-safety-settings.json');
}

function normalize(raw: unknown): PersistedGitSafetySettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const legacyMode =
    typeof r.autoSnapshotEnabled === 'boolean'
      ? r.autoSnapshotEnabled
        ? 'all-projects'
        : 'off'
      : undefined;
  const mode: GitSafetyMode =
    legacyMode !== undefined && (r.mode === undefined || r.mode === DEFAULTS.mode)
      ? legacyMode
      : r.mode === 'off' || r.mode === 'existing-git' || r.mode === 'all-projects'
        ? r.mode
        : DEFAULTS.mode;
  return {
    mode,
  };
}

function derive(persisted: PersistedGitSafetySettings): GitSafetySettings {
  return {
    mode: persisted.mode,
    autoSnapshotEnabled: persisted.mode !== 'off',
    autoInitProjectGit: persisted.mode === 'all-projects',
  };
}

function mergeOverrides({
  patch,
  next,
  overrides,
}: {
  patch: Partial<PersistedGitSafetySettings>;
  next: PersistedGitSafetySettings;
  overrides: Record<string, unknown>;
}): Record<string, unknown> {
  const updated = { ...overrides };
  if (Object.prototype.hasOwnProperty.call(patch, 'mode')) {
    updated.mode = next.mode;
    delete updated.autoSnapshotEnabled;
  }
  return updated;
}

const store = createOverrideSettingsFile<PersistedGitSafetySettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('gitSafety', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  mergeOverrides,
  log,
  label: 'git safety',
});

export function readGitSafetySettings(): GitSafetySettings {
  store.invalidateIfChanged();
  return derive(store.read());
}

export function readGitSafetySettingsState(): OverrideSettingsState<GitSafetySettings> {
  store.invalidateIfChanged();
  const state = store.readState();
  return {
    ...state,
    value: derive(state.value),
    defaults: derive(state.defaults),
  };
}

export function writeGitSafetyMode(
  mode: GitSafetyMode,
): OverrideSettingsState<GitSafetySettings> {
  store.invalidateIfChanged();
  store.writePatch({ mode });
  log.info('git safety setting written', { mode });
  return readGitSafetySettingsState();
}

export function writeGitSafetyAutoSnapshotEnabled(
  autoSnapshotEnabled: boolean,
): OverrideSettingsState<GitSafetySettings> {
  return writeGitSafetyMode(autoSnapshotEnabled ? 'all-projects' : 'off');
}

export function resetGitSafetySettings(): GitSafetySettings {
  return derive(store.reset());
}

export const __testing = { mergeOverrides, normalize };

export const gitSafetyPortableSettings = portableOverrideSettings(store);
export function getGitSafetySettingsStore() { return store; }
