
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';


export interface SilentEncryptedRetrySettings {
  enabled: boolean;
}

export function createSilentEncryptedRetryStore(ports: {
  getUserDataDir: typeof import('../userDataPath.js').getUserDataDir;
}) {
const { getUserDataDir } = ports;


const log = desktopMakerLogger.child('silent-encrypted-retry-store');

const DEFAULTS: SilentEncryptedRetrySettings = {
  enabled: true,
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'silent-encrypted-retry-settings.json');
}

function normalize(raw: unknown): SilentEncryptedRetrySettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
  };
}

const store = createOverrideSettingsFile<SilentEncryptedRetrySettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('silentEncryptedRetry', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'silent encrypted retry',
}); function readSilentEncryptedRetrySettings(): SilentEncryptedRetrySettings {
  store.invalidateIfChanged();
  return store.read();
} function readSilentEncryptedRetrySettingsState(): OverrideSettingsState<SilentEncryptedRetrySettings> {
  store.invalidateIfChanged();
  return store.readState();
} function writeSilentEncryptedRetryEnabled(enabled: boolean): void {
  store.invalidateIfChanged();
  store.writePatch({ enabled });
  log.info('silent encrypted retry setting written', { enabled });
} function resetSilentEncryptedRetrySettings(): SilentEncryptedRetrySettings {
  return store.reset();
} const silentEncryptedRetryPortableSettings = portableOverrideSettings(store);
function inspectSilentEncryptedRetrySettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
  });
}
/** Internal Host settings adapter; no new IPC or persistence location. */
function getSilentEncryptedRetrySettingsStore() { return store; }
return { readSilentEncryptedRetrySettings, readSilentEncryptedRetrySettingsState, writeSilentEncryptedRetryEnabled, resetSilentEncryptedRetrySettings, silentEncryptedRetryPortableSettings, inspectSilentEncryptedRetrySettings, getSilentEncryptedRetrySettingsStore };
}
