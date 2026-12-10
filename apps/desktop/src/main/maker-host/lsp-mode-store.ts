import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('lsp-mode-store');

export interface LspModeSettings {
  enabled: boolean;
}

const DEFAULTS: LspModeSettings = {
  enabled: false,
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'lsp-mode-settings.json');
}

function normalize(raw: unknown): LspModeSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
  };
}

let cached: LspModeSettings | null = null;

export function readLspModeSettings(): LspModeSettings {
  if (cached) return cached;
  const file = settingsFilePath();
  try {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf-8');
      const parsed = JSON.parse(text);
      cached = normalize(parsed);
      log.info('lsp mode settings loaded', { ...cached, path: file });
      return cached;
    }
  } catch (err) {
    log.warn('lsp-mode-settings.json read failed → falling back to defaults', {
      error: err instanceof Error ? err.message : String(err),
      path: file,
    });
    try { fs.unlinkSync(file); } catch { }
  }
  cached = { ...DEFAULTS };
  return cached;
}

export function writeLspModeEnabled(enabled: boolean): void {
  const next: LspModeSettings = { ...readLspModeSettings(), enabled };
  const file = settingsFilePath();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  cached = next;
  log.info('lsp mode setting written', { enabled });
}

export function inspectLspModeSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, savedSource: 'unknown',
    validate: (raw) => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
  });
}
const cloudStore = createOverrideSettingsFile<LspModeSettings>({
  filePath: settingsFilePath, defaults: DEFAULTS, normalize, log, label: 'lsp-mode',
  preserveUnreadableFile: true,
  validateOverrides: raw => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
});
cloudStore.onChanged(() => { cached = null; });
export function getLspSettingsStore() { return cloudStore; }

export const lspModePortableSettings = portableOverrideSettings(cloudStore);
