import { validateOptionalSettingsFields } from './maker-host/settings-inspection.js';
import { inspectSettingsJson } from './maker-host/inspect-settings-json.js';

import path from 'node:path';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';
import type { BackendKind } from './mcp-integrations/browser-backend/index.js';


export interface BrowserBackendSettings {
  kind: BackendKind;
  useRealProfile: boolean;
}
export function createBrowserBackendSettingsStore(getUserDataDir: () => string) {
const app = { getPath: (_: string) => getUserDataDir() };


const log = desktopMakerLogger.child('browser-backend-settings-store');

const DEFAULTS: BrowserBackendSettings = {
  kind: 'external',
  useRealProfile: false,
};

const VALID_KINDS: readonly BackendKind[] = ['external', 'rsb-webview', 'user-browser'];

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'browser-backend-settings.json');
}

function normalize(raw: unknown): BrowserBackendSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const kind =
    typeof r.kind === 'string' && (VALID_KINDS as string[]).includes(r.kind)
      ? (r.kind as BackendKind)
      : DEFAULTS.kind;
  const useRealProfile = r.useRealProfile === true;
  return { kind, useRealProfile };
}

const store = createOverrideSettingsFile<BrowserBackendSettings>({
  validateOverrides: raw => validateOptionalSettingsFields(raw, { kind: value => VALID_KINDS.includes(value as BackendKind), useRealProfile: value => typeof value === 'boolean' }),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'browser-backend',
});

function inspectBrowserBackendSettings(root: string) {
  return inspectSettingsJson(path.join(root, 'browser-backend-settings.json'), raw => {
    validateOptionalSettingsFields(raw, { kind: value => VALID_KINDS.includes(value as BackendKind), useRealProfile: value => typeof value === 'boolean' });
    return normalize(raw);
  });
}

function readBrowserBackendSettings(): BrowserBackendSettings {
  return store.read();
}

function getHostBrowserBackendStore() { return store; }

function readBrowserBackendSettingsState(): OverrideSettingsState<BrowserBackendSettings> {
  return store.readState();
}

function writeBrowserBackendKind(kind: BackendKind): void {
  store.writePatch({ kind }, { preserveDefaults: true });
  log.info('browser-backend kind written', { kind });
}

function writeBrowserUseRealProfile(useRealProfile: boolean): void {
  store.writePatch({ useRealProfile });
  log.info('browser-backend useRealProfile written', { useRealProfile });
}

function resetBrowserBackendSettings(): BrowserBackendSettings {
  return store.reset();
}

const __testing = { normalize, DEFAULTS };
return { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, resetBrowserBackendSettings, __testing, inspectBrowserBackendSettings, getHostBrowserBackendStore };
}
