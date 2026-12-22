import path from 'node:path';
import { setupBrowserSettings, type SetupBrowser } from './setupBrowserSettingsCore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import type { SetupSnapshot } from '@cindy/device-link';
import { portableAppearanceOptions, portableAppearancePatch } from '../../../../desktop/src/main/appearance/portableAppearanceCore.js';
import { portableOverrideSettings, type LockedPublication, type PortableOverrideSettings, type PortableSettingsFile } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { AppearanceSettings } from '../../../../desktop/src/shared/appearanceSettings.js';

export function setupProfileSnapshot(snapshot: SetupSnapshot): SetupSnapshot {
  return { ...snapshot, settings: snapshot.settings.map(group => {
    if (group.id === 'browserBackend') return { ...group, values: Object.hasOwn(group.values, 'kind') ? { kind: group.values.kind } : {} };
    if (group.id === 'appearance') return { ...group, values: portableAppearancePatch(group.values) };
    if (group.id === 'lspMode') return { ...group, values: Object.hasOwn(group.values, 'enabled') ? { enabled: group.values.enabled } : {} };
    return group;
  }) };
}

type AppearanceFile = PortableSettingsFile<AppearanceSettings>;

export function setupProfileSettings(input: {
  profile: string;
  identity: string;
  check(): void;
  readAppearance: AppearanceFile['readState'];
  updateAppearance(update: Parameters<AppearanceFile['updateAtomic']>[0], check: () => void, publish: LockedPublication): Promise<AppearanceSettings>;
  changed(value: AppearanceSettings): void;
  browser(): SetupBrowser | null;
  readLsp(): Record<string, unknown>;
  writeLsp(enabled: boolean, publish: LockedPublication): Promise<unknown>;
}) {
  const current = () => {
    input.check();
    if (captureProfileDirectory(input.profile).identity !== input.identity) {
      throwIpcError('PRECONDITION_FAILED', 'Setup profile changed');
    }
  };
  const publication = (publish?: LockedPublication, check?: () => void): LockedPublication => {
    return commit => {
      if (!publish || !check) throwIpcError('PRECONDITION_FAILED', 'Setup writer required');
      return publish(() => {
        current();
        check();
        commit();
      });
    };
  };
  const appearance = portableOverrideSettings<AppearanceSettings>({
    invalidateIfChanged() {},
    readState() {
      current();
      return input.readAppearance();
    },
    async updateAtomic(update, options) {
      current();
      const applied = await input.updateAppearance(update, current, publication(options?.publishLocked, options?.assertWritable));
      current();
      input.changed(applied);
      return applied;
    },
  }, {
    omitKeys: portableAppearanceOptions.omitKeys,
    optionalKeys: [...portableAppearanceOptions.optionalKeys, 'uiFontTraits', 'codeFontTraits', 'bodyFont',
      'reading', 'contentStyle', 'themeColors'],
  });
  const lspMode: PortableOverrideSettings = {
    readCustomized() {
      current();
      return input.readLsp();
    },
    async applyPatch(select, check, publish) {
      current();
      if (!publish) {
        return withCrossProcessLock(path.join(input.profile, 'lsp-mode-settings.json.lock'),
          { label: 'lsp-mode-settings', waitMs: 12_000, beforeAttempt: current }, async lock => {
            current();
            check?.();
            if (!lock.held || Object.keys(select(input.readLsp())).length) {
              throwIpcError('PRECONDITION_FAILED', 'Cannot confirm LSP mode');
            }
            return false;
          });
      }
      const patch = select(input.readLsp());
      if (!Object.hasOwn(patch, 'enabled')) return false;
      if (typeof patch.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid LSP mode');
      await input.writeLsp(patch.enabled, publication(publish, check));
      return true;
    },
  };
  return { appearance, lspMode, browserBackend: setupBrowserSettings(input.browser, current) };
}
