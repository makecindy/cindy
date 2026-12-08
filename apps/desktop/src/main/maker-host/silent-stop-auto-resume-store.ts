import { app } from 'electron';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import {
  SILENT_STOP_AUTO_RESUME_DEFAULTS as DEFAULTS,
  normalizeSilentStopAutoResumeSettings as normalize,
  readSilentStopAutoResumeSettingsFrom,
  SILENT_STOP_AUTO_RESUME_SETTINGS_FILE,
  type SilentStopAutoResumeSettings,
} from './silentStopAutoResumeSettingsCore.js';

export type { SilentStopAutoResumeSettings } from './silentStopAutoResumeSettingsCore.js';

const log = desktopMakerLogger.child('silent-stop-auto-resume-store');

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), SILENT_STOP_AUTO_RESUME_SETTINGS_FILE);
}

const store = createOverrideSettingsFile<SilentStopAutoResumeSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'silent stop auto resume',
});

export function readSilentStopAutoResumeSettings(): SilentStopAutoResumeSettings {
  return readSilentStopAutoResumeSettingsFrom(app.getPath('userData'));
}

export function readSilentStopAutoResumeSettingsState(): OverrideSettingsState<SilentStopAutoResumeSettings> {
  return store.readState();
}

export function writeSilentStopAutoResumeEnabled(enabled: boolean): void {
  store.writePatch({ enabled });
  log.info('silent stop auto resume setting written', { enabled });
}

export function resetSilentStopAutoResumeSettings(): SilentStopAutoResumeSettings {
  return store.reset();
}

export const silentStopAutoResumePortableSettings = portableOverrideSettings(store);
