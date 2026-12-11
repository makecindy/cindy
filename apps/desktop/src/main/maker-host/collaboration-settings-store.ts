import { normalizeCollaborationSettings as normalize, collaborationSettingsDefaults as DEFAULTS, type CollaborationSettings } from './collaborationSettingsCore.js';
export type { CollaborationSettings } from './collaborationSettingsCore.js';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { inspectSettingsFile, isSettingNumber, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('collaboration-settings-store');

export function inspectCollaborationSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      workerSoftLimit: isSettingNumber, workerHardLimit: isSettingNumber, workerIdleReleaseMinutes: isSettingNumber,
    }),
  });
}

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'collaboration-settings.json');
}

const store = createOverrideSettingsFile<CollaborationSettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('collaboration', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'collaboration',
});

export function readCollaborationSettings(): CollaborationSettings {
  return store.read();
}

export function readCollaborationSettingsState(): OverrideSettingsState<CollaborationSettings> {
  return store.readState();
}

export function writeCollaborationSetting<K extends keyof CollaborationSettings>(
  key: K,
  value: CollaborationSettings[K],
): void {
  store.writePatch({ [key]: value } as Partial<CollaborationSettings>);
  log.info('collaboration setting written', { key, value });
}

export function resetCollaborationSettings(): CollaborationSettings {
  return store.reset();
}

export const __testing = { normalize };

export const collaborationPortableSettings = portableOverrideSettings(store);
export function getCollaborationSettingsStore() { return store; }
