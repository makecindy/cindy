import fs from 'node:fs';
import path from 'node:path';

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

export { DEFAULTS as SILENT_STOP_AUTO_RESUME_DEFAULTS, normalize as normalizeSilentStopAutoResumeSettings };
