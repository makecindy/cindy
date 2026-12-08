import Store from 'electron-store';
import { app } from 'electron';
import path from 'node:path';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { inspectSettingsFile, validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import { createLogger } from '../logger.js';

import type { ShellId } from './shellResolver.js';

interface TerminalPrefsShape {
  defaultShellPref: ShellId;
}

const VALID_SHELL_IDS: ReadonlySet<ShellId> = new Set<ShellId>([
  'auto',
  'zsh',
  'bash',
  'fish',
  'sh',
  'pwsh',
  'powershell',
  'cmd',
  'gitbash',
  'wsl',
]);

let storeInstance: Store<TerminalPrefsShape> | null = null;

function getStore(): Store<TerminalPrefsShape> {
  if (!storeInstance) {
    storeInstance = new Store<TerminalPrefsShape>({
      name: 'terminal-prefs',
      defaults: { defaultShellPref: 'auto' },
      schema: {
        defaultShellPref: { type: 'string' },
      },
      clearInvalidConfig: true,
    });
  }
  return storeInstance;
}

export function getDefaultShellPref(): ShellId {
  const raw = getStore().get('defaultShellPref', 'auto');
  return VALID_SHELL_IDS.has(raw as ShellId) ? (raw as ShellId) : 'auto';
}

export function setDefaultShellPref(value: ShellId): void {
  if (!VALID_SHELL_IDS.has(value)) {
    throw new Error(`invalid shell id: ${value}`);
  }
  getStore().set('defaultShellPref', value);
}

export function inspectTerminalPrefs() {
  return inspectSettingsFile<TerminalPrefsShape>({
    filePath: () => path.join(app.getPath('userData'), 'terminal-prefs.json'),
    defaults: { defaultShellPref: 'auto' },
    normalize: (raw) => ({ defaultShellPref: (raw as TerminalPrefsShape).defaultShellPref }),
    savedSource: 'unknown',
    validate: (raw) => validateOptionalSettingsFields(raw, {
      defaultShellPref: (value) => VALID_SHELL_IDS.has(value as ShellId),
    }),
  });
}
const cloudStore = createOverrideSettingsFile<TerminalPrefsShape>({
  filePath: () => path.join(app.getPath('userData'), 'terminal-prefs.json'),
  defaults: { defaultShellPref: 'auto' },
  normalize: raw => ({ defaultShellPref: VALID_SHELL_IDS.has((raw as TerminalPrefsShape).defaultShellPref) ? (raw as TerminalPrefsShape).defaultShellPref : 'auto' }),
  validateOverrides: raw => validateOptionalSettingsFields(raw, { defaultShellPref: value => VALID_SHELL_IDS.has(value as ShellId) }),
  preserveUnreadableFile: true, log: createLogger('terminal-prefs'), label: 'terminal-prefs',
});
export function getTerminalSettingsStore() { return cloudStore; }
