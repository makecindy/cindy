import fs from 'node:fs';
import path from 'node:path';
import { createOverrideSettingsFile } from './override-settings-file.js';

export interface SilentStopAutoResumeSettings {
  enabled: boolean;
}

const DEFAULTS: SilentStopAutoResumeSettings = {
  enabled: true,
};

export const SILENT_STOP_AUTO_RESUME_SETTINGS_FILE = 'silent-stop-auto-resume-settings.json';

function normalize(raw: unknown): SilentStopAutoResumeSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
  };
}

export function readSilentStopAutoResumeSettingsFrom(userDataDir: string): SilentStopAutoResumeSettings {
  try {
    const file = path.join(userDataDir, SILENT_STOP_AUTO_RESUME_SETTINGS_FILE);
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      return normalize(raw);
    }
  } catch {
  }
  return { ...DEFAULTS };
}

export function createSilentStopAutoResumeSettingsFile(
  userDataDir: () => string,
  log: Parameters<typeof createOverrideSettingsFile>[0]['log'],
) {
  return createOverrideSettingsFile<SilentStopAutoResumeSettings>({
    filePath: () => path.join(userDataDir(), SILENT_STOP_AUTO_RESUME_SETTINGS_FILE),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'silent stop auto resume',
  });
}

export { DEFAULTS as SILENT_STOP_AUTO_RESUME_DEFAULTS, normalize as normalizeSilentStopAutoResumeSettings };
