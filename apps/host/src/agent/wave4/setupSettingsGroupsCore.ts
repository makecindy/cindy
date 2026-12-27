import type { PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import type { SetupSettingsGroup } from '../../../../desktop/src/main/setup-migration/settingsGroups.js';
import {
  SETUP_HOST_SETTINGS_GROUPS, SETUP_HOST_V8_SETTINGS_GROUPS,
} from '../../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';

export type SetupHostSettingsId = typeof SETUP_HOST_SETTINGS_GROUPS[number];
export type SetupHostV8SettingsId = typeof SETUP_HOST_V8_SETTINGS_GROUPS[number];

export function guardedSetupSettings(settings: PortableOverrideSettings, assert: () => void): PortableOverrideSettings {
  return {
    readCustomized() {
      assert();
      return settings.readCustomized();
    },
    applyPatch: (select, assertWritable, publishLocked, reportWritten) => settings.applyPatch(select, () => {
      assert();
      assertWritable?.();
    }, publishLocked, reportWritten),
  };
}

export function setupHostV8SettingsGroups(
  stores: Readonly<Record<SetupHostV8SettingsId, PortableOverrideSettings>>, assert: () => void,
): readonly SetupSettingsGroup[] {
  return SETUP_HOST_V8_SETTINGS_GROUPS.map(id => ({ id, settings: guardedSetupSettings(stores[id], assert) }));
}

export function setupHostSettingsGroups(
  stores: Readonly<Record<SetupHostSettingsId, PortableOverrideSettings>>,
): readonly SetupSettingsGroup[] {
  return SETUP_HOST_SETTINGS_GROUPS.map(id => ({ id, settings: stores[id] }));
}
