import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';

const log = desktopMakerLogger.child('interrupted-turn-auto-resume-store');

export interface InterruptedTurnAutoResumeSettings {
  enabled: boolean;
}

const DEFAULTS: InterruptedTurnAutoResumeSettings = {
  enabled: true,
};

function normalize(raw: unknown): InterruptedTurnAutoResumeSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
  };
}

export function readInterruptedTurnAutoResumeSettingsFrom(userDataDir: string): InterruptedTurnAutoResumeSettings {
  try {
    const file = path.join(userDataDir, 'interrupted-turn-auto-resume-settings.json');
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      return normalize(raw);
    }
  } catch (err) {
    log.debug('interrupted turn auto resume settings unreadable — using defaults', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { ...DEFAULTS };
}
