import fs from 'node:fs';
import path from 'node:path';
import { createLspPreferences } from '../stage5LocalPreferencesCore.js';
import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';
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

export function createLspSettingsOwner(
  profileDir: () => string,
  log: Parameters<typeof createLspPreferences>[1],
  runtime: 'host' | { isHostClientMode(): boolean },
) {
  const delegated = () => runtime !== 'host' && runtime.isHostClientMode();
  function assertWriter() {
    if (delegated()) throw new Error('LSP settings are managed by Host');
  }
  const filePath = () => path.join(profileDir(), 'lsp-mode-settings.json');
  const preferences = createLspPreferences(filePath, log);
  const cloudStore = createOverrideSettingsFile<LspModeSettings>({
    filePath, defaults, normalize, log, label: 'lsp-mode', assertWritable: assertWriter, preserveUnreadableFile: true, validateOverrides: validate,
  });
  cloudStore.onChanged(preferences.invalidate);

  function captureWriter(authority: SettingsAuthority) {
    const { lease, signal } = authority;
    function caller() {
      assertWriter();
      signal.throwIfAborted();
      authority.assertCallerCurrent();
    }
    caller();
    lease.assertCurrent();
    authority.assertWritable();
    const root = profileDir();
    const initialResolution = resolveApprovedUserDataRoot(root);
    if (initialResolution.status === 'invalidated' || initialResolution.status === 'missing') {
      throw new Error('LSP settings directory changed');
    }
    const original = initialResolution.status === 'approved'
      ? initialResolution.physicalStat
      : fs.lstatSync(root, { bigint: true });
    function current() {
      caller();
      const live = resolveApprovedUserDataRoot(root);
      if (initialResolution.status === 'approved') {
        if (profileDir() !== root || live.status !== 'approved'
            || live.physicalPath !== initialResolution.physicalPath
            || lease.profile !== live.physicalPath
            || live.logicalStat.dev !== initialResolution.logicalStat.dev
            || live.logicalStat.ino !== initialResolution.logicalStat.ino
            || !live.physicalStat.isDirectory() || !live.physicalStat.ino
            || live.physicalStat.dev !== original.dev || live.physicalStat.ino !== original.ino)
          throw new Error('LSP settings directory changed');
        return;
      }
      const now = fs.lstatSync(root, { bigint: true });
      if (profileDir() !== root || live.status !== 'not-approved' || lease.profile !== fs.realpathSync.native(root)
          || !now.isDirectory() || !original.isDirectory() || !original.ino || original.dev !== now.dev || original.ino !== now.ino)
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

  function inspectLspModeSettings() {
    return inspectSettingsFile({ filePath, defaults, normalize, savedSource: 'unknown', validate });
  }

  return {
    captureWriter,
    readLspModeSettings() {
      if (!delegated()) return preferences.read(assertWriter);
      const saved = inspectLspModeSettings();
      return saved.status === 'ready' ? saved.value : { ...defaults };
    },
    writeLspModeEnabled(enabled: boolean, check = () => {}) {
      preferences.write(enabled, () => { check(); assertWriter(); });
    },
    inspectLspModeSettings,
    getLspSettingsStore: () => cloudStore,
    lspModePortableSettings: portableOverrideSettings(cloudStore),
  };
}
