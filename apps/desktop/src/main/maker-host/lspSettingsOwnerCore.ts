import fs from 'node:fs';
import path from 'node:path';
import { createLspPreferences } from '../stage5LocalPreferencesCore.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

export interface LspModeSettings {
  enabled: boolean;
}

interface SettingsAuthority {
  lease: {
    profile: string;
    assertCurrent(): void;
    assertDeliveryCurrent?: () => void;
  };
  signal: AbortSignal;
  assertCallerCurrent(): void;
  assertWritable(): void;
}

const defaults = { enabled: false };
const normalize = (raw: unknown): LspModeSettings => ({
  enabled: !!raw && typeof raw === 'object' && 'enabled' in raw && raw.enabled === true,
});
const validate = (raw: Record<string, unknown>) => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean });

export function createLspSettingsOwner(profileDir: () => string, log: Parameters<typeof createLspPreferences>[1]) {
  const filePath = () => path.join(profileDir(), 'lsp-mode-settings.json');
  const preferences = createLspPreferences(filePath, log);
  const cloudStore = createOverrideSettingsFile<LspModeSettings>({
    filePath, defaults, normalize, log, label: 'lsp-mode', preserveUnreadableFile: true, validateOverrides: validate,
  });
  cloudStore.onChanged(preferences.invalidate);

  function captureWriter(authority: SettingsAuthority) {
    const { lease, signal } = authority;
    function caller() {
      signal.throwIfAborted();
      authority.assertCallerCurrent();
    }
    caller();
    lease.assertCurrent();
    authority.assertWritable();
    const root = profileDir();
    const original = fs.lstatSync(root, { bigint: true });
    function current() {
      caller();
      const now = fs.lstatSync(root, { bigint: true });
      if (profileDir() !== root || lease.profile !== fs.realpathSync.native(root) || !now.isDirectory()
          || !original.isDirectory() || !original.ino || original.dev !== now.dev || original.ino !== now.ino)
        throw new Error('LSP settings directory changed');
    }
    function writable() {
      current();
      lease.assertCurrent();
      authority.assertWritable();
    }
    function deliver() {
      current();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    current();
    return {
      writeLspModeEnabled(enabled: boolean, before?: () => void) {
        preferences.write(enabled, () => { before?.(); writable(); }, original);
        deliver();
      },
      assertDeliveryCurrent: deliver,
    };
  }

  return {
    captureWriter,
    readLspModeSettings: () => preferences.read(() => {}),
    writeLspModeEnabled(enabled: boolean, check = () => {}) { preferences.write(enabled, check); },
    inspectLspModeSettings: () => inspectSettingsFile({ filePath, defaults, normalize, savedSource: 'unknown', validate }),
    getLspSettingsStore: () => cloudStore,
    lspModePortableSettings: portableOverrideSettings(cloudStore),
  };
}
