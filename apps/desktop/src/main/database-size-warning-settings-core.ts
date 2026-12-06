import path from 'node:path';

import {
  createOverrideSettingsFile,
  type OverrideSettingsCommitOptions,
  type OverrideSettingsMutation,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';
import { throwIpcError } from './utils/ipcValidate.js';

export const DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB = 10;
export const MIN_DATABASE_SIZE_WARNING_THRESHOLD_GIB = 1;
export const MAX_DATABASE_SIZE_WARNING_THRESHOLD_GIB = 1024;

export interface DatabaseSizeWarningSettings {
  thresholdGiB: number;
  disabled: boolean;
}

export interface DatabaseSizeWarningSettingsWire extends DatabaseSizeWarningSettings {
  isCustomized: boolean;
  defaultThresholdGiB: number;
}

export type DatabaseSizeWarningSettingsPatch = Partial<DatabaseSizeWarningSettings>;

export type DatabaseSizeWarningSettingsPatchParseResult =
  | { patch: DatabaseSizeWarningSettingsPatch }
  | { error: string };

export const DATABASE_SIZE_WARNING_DEFAULTS: DatabaseSizeWarningSettings = {
  thresholdGiB: DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  disabled: false,
};

export function parseDatabaseSizeWarningSettingsPatch(
  raw: unknown,
): DatabaseSizeWarningSettingsPatchParseResult {
  if (!raw || typeof raw !== 'object') {
    return { error: 'database size warning settings payload required' };
  }
  const value = raw as Record<string, unknown>;
  const patch: DatabaseSizeWarningSettingsPatch = {};
  if (value.thresholdGiB !== undefined) {
    if (
      typeof value.thresholdGiB !== 'number' ||
      !Number.isFinite(value.thresholdGiB) ||
      value.thresholdGiB < MIN_DATABASE_SIZE_WARNING_THRESHOLD_GIB ||
      value.thresholdGiB > MAX_DATABASE_SIZE_WARNING_THRESHOLD_GIB
    ) {
      return { error: 'thresholdGiB must be between 1 and 1024' };
    }
    patch.thresholdGiB = value.thresholdGiB;
  }
  if (value.disabled !== undefined) {
    if (typeof value.disabled !== 'boolean') {
      return { error: 'disabled must be a boolean' };
    }
    patch.disabled = value.disabled;
  }
  if (Object.keys(patch).length === 0) {
    return { error: 'at least one setting is required' };
  }
  return { patch };
}

export function normalizeDatabaseSizeWarningSettings(raw: unknown): DatabaseSizeWarningSettings {
  if (!raw || typeof raw !== 'object') return { ...DATABASE_SIZE_WARNING_DEFAULTS };
  const value = raw as Record<string, unknown>;
  const thresholdGiB =
    typeof value.thresholdGiB === 'number' &&
    Number.isFinite(value.thresholdGiB) &&
    value.thresholdGiB >= MIN_DATABASE_SIZE_WARNING_THRESHOLD_GIB &&
    value.thresholdGiB <= MAX_DATABASE_SIZE_WARNING_THRESHOLD_GIB
      ? value.thresholdGiB
      : DATABASE_SIZE_WARNING_DEFAULTS.thresholdGiB;
  return {
    thresholdGiB,
    disabled: typeof value.disabled === 'boolean' ? value.disabled : DATABASE_SIZE_WARNING_DEFAULTS.disabled,
  };
}

export interface DatabaseSizeWarningSettingsLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

const NOOP_LOGGER: DatabaseSizeWarningSettingsLogger = {
  info() {},
  warn() {},
};

export interface DatabaseSizeWarningSettingsStore {
  getFilePath(): string;
  inspect: ReturnType<typeof createOverrideSettingsFile<DatabaseSizeWarningSettings>>['inspect'];
  onChanged: ReturnType<typeof createOverrideSettingsFile<DatabaseSizeWarningSettings>>['onChanged'];
  commitAtomic: ReturnType<typeof createOverrideSettingsFile<DatabaseSizeWarningSettings>>['commitAtomic'];
  read(): DatabaseSizeWarningSettings;
  readState(): OverrideSettingsState<DatabaseSizeWarningSettings>;
  readWire(): DatabaseSizeWarningSettingsWire;
  writePatch(patch: Partial<DatabaseSizeWarningSettings>): Promise<DatabaseSizeWarningSettings>;
  reset(): Promise<DatabaseSizeWarningSettings>;
}

/** Zero-Electron store shared by Desktop main and Node Host. */
export function createDatabaseSizeWarningSettingsStore(deps: {
  getUserDataDir: () => string;
  log?: DatabaseSizeWarningSettingsLogger;
}): DatabaseSizeWarningSettingsStore {
  const log = deps.log ?? NOOP_LOGGER;
  const filePath = () => path.join(deps.getUserDataDir(), 'database-size-warning-settings.json');
  const store = createOverrideSettingsFile<DatabaseSizeWarningSettings>({
    filePath,
    defaults: DATABASE_SIZE_WARNING_DEFAULTS,
    normalize: normalizeDatabaseSizeWarningSettings,
    log,
    label: 'database-size-warning',
    // Cloud settings commits only (inspect / commitAtomic); their caller checks the owner on each
    // step, so ordinary writes are unchanged, without a store-wide scope.
    validateOverrides: (raw) => {
      if (Object.keys(raw).length === 0) return;
      if (
        Object.keys(raw).some((key) => key !== 'thresholdGiB' && key !== 'disabled') ||
        'error' in parseDatabaseSizeWarningSettingsPatch(raw)
      ) {
        throw new Error('invalid database warning settings');
      }
    },
  });

  const readState = () => {
    store.invalidateIfChanged();
    return store.readState();
  };

  return {
    getFilePath: filePath,
    inspect: store.inspect,
    onChanged: store.onChanged,
    commitAtomic: (mutation, options) => store.commitAtomic(mutation, options),
    read: () => {
      store.invalidateIfChanged();
      return store.read();
    },
    readState,
    readWire: () => {
      const state = readState();
      return {
        ...state.value,
        isCustomized: state.isCustomized,
        defaultThresholdGiB: DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
      };
    },
    writePatch: async (patch) => {
      try {
        await store.writePatchAtomic(patch);
        return store.read();
      } catch {
        log.warn('database size warning settings write failed');
        throwIpcError('INTERNAL', 'failed to save database size warning settings');
      }
    },
    reset: async () => {
      try {
        return await store.resetAtomic();
      } catch {
        log.warn('database size warning settings reset failed');
        throwIpcError('INTERNAL', 'failed to reset database size warning settings');
      }
    },
  };
}
