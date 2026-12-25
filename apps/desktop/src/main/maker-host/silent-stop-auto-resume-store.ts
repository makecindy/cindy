import { getUserDataDir } from '../userDataPath.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import {
  createSilentStopAutoResumeSettingsFile,
  readSilentStopAutoResumeSettingsFrom,
  type SilentStopAutoResumeSettings,
} from './silentStopAutoResumeSettingsCore.js';

export type { SilentStopAutoResumeSettings } from './silentStopAutoResumeSettingsCore.js';

const log = desktopMakerLogger.child('silent-stop-auto-resume-store');

const store = createSilentStopAutoResumeSettingsFile(getUserDataDir, log);

export function readSilentStopAutoResumeSettings(): SilentStopAutoResumeSettings {
  return readSilentStopAutoResumeSettingsFrom(getUserDataDir());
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
