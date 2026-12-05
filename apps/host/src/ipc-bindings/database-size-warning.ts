import {
  createDatabaseSizeWarningSettingsStore,
  parseDatabaseSizeWarningSettingsPatch,
  type DatabaseSizeWarningSettingsWire,
} from '../../../desktop/src/main/database-size-warning-settings-core.js';
import {
  collectDatabaseSizeWarningStatus,
  type DatabaseSizeWarningStatus,
} from '../../../desktop/src/main/database-size-warning-status.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

const log = createLogger('database-size-warning');

export interface DatabaseSizeWarningDeps {
  readonly getUserDataDir: () => string;
  readonly getCurrentDbPath: () => string | null;
  readonly getCurrentUserId: () => string | null;
  readonly resolveDbPathForUser: (userId: string) => string;
  readonly onSettingsChanged?: () => void;
}

const SETTINGS_WIRE_FIELDS = {
  defaultThresholdGiB: 'required',
  disabled: 'required',
  isCustomized: 'required',
  thresholdGiB: 'required',
} as const satisfies ResultFields<DatabaseSizeWarningSettingsWire>;

const STATUS_FIELDS = {
  databaseBytes: 'required',
} as const satisfies ResultFields<DatabaseSizeWarningStatus>;

export const DATABASE_SIZE_WARNING_RESULT_FIELDS = {
  'database-size-warning:get-settings': { result: SETTINGS_WIRE_FIELDS },
  'database-size-warning:get-status': { result: STATUS_FIELDS },
  'database-size-warning:measure': { result: STATUS_FIELDS },
  'database-size-warning:reset-settings': { result: SETTINGS_WIRE_FIELDS },
  'database-size-warning:set-settings': { result: SETTINGS_WIRE_FIELDS },
} as const satisfies HostIpcResultFields;

/** Registry family `database-size-warning`. */
export function databaseSizeWarningIpcBindings(deps: DatabaseSizeWarningDeps): Record<string, HostIpcBinding> {
  const store = createDatabaseSizeWarningSettingsStore({ getUserDataDir: deps.getUserDataDir, log });
  let startupSnapshot: { ownerKey: string; status: DatabaseSizeWarningStatus } | null = null;

  const measure = (): DatabaseSizeWarningStatus => collectDatabaseSizeWarningStatus({
    getCurrentDbPath: deps.getCurrentDbPath,
    getCurrentUserId: deps.getCurrentUserId,
    resolveDbPathForUser: deps.resolveDbPathForUser,
  });

  return {
    'database-size-warning:get-settings': () => store.readWire(),
    'database-size-warning:get-status': (_args, ctx) => {
      const ownerKey = `${ctx.owner.dataOwnerId ?? ''}:${ctx.owner.ownerGeneration}`;
      if (!startupSnapshot || startupSnapshot.ownerKey !== ownerKey) {
        startupSnapshot = { ownerKey, status: measure() };
      }
      return startupSnapshot.status;
    },
    'database-size-warning:measure': () => measure(),
    'database-size-warning:reset-settings': async () => {
      await store.reset();
      deps.onSettingsChanged?.();
      return store.readWire();
    },
    'database-size-warning:set-settings': async ([payload]) => {
      const parsed = parseDatabaseSizeWarningSettingsPatch(payload);
      if ('error' in parsed) throwIpcError('INVALID_PARAMS', parsed.error);
      await store.writePatch(parsed.patch);
      deps.onSettingsChanged?.();
      return store.readWire();
    },
  };
}
