import { app } from 'electron';

import type {
  OverrideSettingsCommitOptions,
  OverrideSettingsMutation,
  OverrideSettingsState,
} from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import {
  createDatabaseSizeWarningSettingsStore,
  DATABASE_SIZE_WARNING_DEFAULTS,
  DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  MAX_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  MIN_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  normalizeDatabaseSizeWarningSettings,
  parseDatabaseSizeWarningSettingsPatch,
  type DatabaseSizeWarningSettings,
  type DatabaseSizeWarningSettingsPatch,
  type DatabaseSizeWarningSettingsPatchParseResult,
  type DatabaseSizeWarningSettingsWire,
} from './database-size-warning-settings-core.js';

export {
  DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  parseDatabaseSizeWarningSettingsPatch,
  type DatabaseSizeWarningSettings,
  type DatabaseSizeWarningSettingsPatch,
  type DatabaseSizeWarningSettingsPatchParseResult,
  type DatabaseSizeWarningSettingsWire,
};

const log = createLogger('database-size-warning');
const store = createDatabaseSizeWarningSettingsStore({
  getUserDataDir: () => app.getPath('userData'),
  log,
});

export function getDatabaseSizeWarningSettingsFilePath(): string {
  return store.getFilePath();
}

export const inspectDatabaseSizeWarningSettings = store.inspect;
export const onDatabaseSizeWarningSettingsChanged = store.onChanged;
export function commitDatabaseSizeWarningSettings(
  mutation: OverrideSettingsMutation<DatabaseSizeWarningSettings>,
  options?: OverrideSettingsCommitOptions,
) {
  return store.commitAtomic(mutation, options);
}

export function readDatabaseSizeWarningSettings(): DatabaseSizeWarningSettings {
  return store.read();
}

export function readDatabaseSizeWarningSettingsState(): OverrideSettingsState<DatabaseSizeWarningSettings> {
  return store.readState();
}

export async function writeDatabaseSizeWarningSettings(
  patch: Partial<DatabaseSizeWarningSettings>,
): Promise<DatabaseSizeWarningSettings> {
  return store.writePatch(patch);
}

/** Delete overrides under the same lock as writes, so future defaults remain effective. */
export async function resetDatabaseSizeWarningSettings(): Promise<DatabaseSizeWarningSettings> {
  return store.reset();
}

export const __testing = {
  normalize: normalizeDatabaseSizeWarningSettings,
  DEFAULTS: DATABASE_SIZE_WARNING_DEFAULTS,
  MIN_THRESHOLD_GIB: MIN_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  MAX_THRESHOLD_GIB: MAX_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
};
