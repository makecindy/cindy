import path from 'node:path';

import { getUserDataDir } from '../userDataPath.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './override-settings-file.js';

const log = desktopMakerLogger.child('automation-notification-settings-store');

export interface AutomationNotificationSettings {
  completionNotificationsEnabled: boolean;
}

const DEFAULTS: AutomationNotificationSettings = {
  completionNotificationsEnabled: true,
};

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'automation-notification-settings.json');
}

function normalize(raw: unknown): AutomationNotificationSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const record = raw as Record<string, unknown>;
  return {
    completionNotificationsEnabled:
      typeof record.completionNotificationsEnabled === 'boolean'
        ? record.completionNotificationsEnabled
        : DEFAULTS.completionNotificationsEnabled,
  };
}

const store = createOverrideSettingsFile<AutomationNotificationSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'automation notifications',
});

export function readAutomationNotificationSettings(): AutomationNotificationSettings {
  try {
    store.invalidateIfChanged(1000);
    return store.read();
  } catch {
    return { ...DEFAULTS };
  }
}

export function isAutomationCompletionNotificationsEnabled(): boolean {
  return readAutomationNotificationSettings().completionNotificationsEnabled;
}

export function readAutomationNotificationSettingsState(): OverrideSettingsState<AutomationNotificationSettings> {
  store.invalidateIfChanged(1000);
  return store.readState();
}

export function writeAutomationCompletionNotificationsEnabled(
  completionNotificationsEnabled: boolean,
): OverrideSettingsState<AutomationNotificationSettings> {
  store.writePatch({ completionNotificationsEnabled });
  log.info('automation completion notification setting written', { completionNotificationsEnabled });
  return store.readState();
}

export function resetAutomationNotificationSettings(): AutomationNotificationSettings {
  return store.reset();
}

export function onAutomationNotificationSettingsChanged(
  listener: (settings: AutomationNotificationSettings) => void,
): () => void {
  return store.onChanged(() => {
    listener(readAutomationNotificationSettings());
  });
}

export const __testing = {
  normalize,
  DEFAULTS,
  invalidateCache: () => store.invalidateIfChanged(0),
};
