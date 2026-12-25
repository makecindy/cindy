import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';

const log = desktopMakerLogger.child('right-sidebar-window-settings-store');

export interface RsbWindowSettings {
  detached: boolean;
  lastOpen: boolean;
}

const DEFAULTS: RsbWindowSettings = {
  detached: false,
  lastOpen: false,
};

let runtimeSettings: RsbWindowSettings = { ...DEFAULTS };

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'right-sidebar-window-settings.json');
}

export function normalizeRsbWindowSettings(raw: unknown): RsbWindowSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    detached: typeof r.detached === 'boolean' ? r.detached : DEFAULTS.detached,
    lastOpen: typeof r.lastOpen === 'boolean' ? r.lastOpen : DEFAULTS.lastOpen,
  };
}

export function readRsbWindowSettings(): RsbWindowSettings {
  return { ...runtimeSettings };
}

export function writeRsbWindowSettingsPatch(patch: Partial<RsbWindowSettings>): void {
  runtimeSettings = normalizeRsbWindowSettings({ ...runtimeSettings, ...patch });
}

export function resetRsbWindowSettingsForStartup(): void {
  runtimeSettings = { ...DEFAULTS };
  const legacyFile = settingsFilePath();
  try {
    fs.rmSync(legacyFile, { force: true });
  } catch (err) {
    log.warn('failed to remove legacy right-sidebar window settings', { legacyFile, err });
  }
}
