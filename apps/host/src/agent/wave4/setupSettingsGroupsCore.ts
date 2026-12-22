import type { PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import type { SetupSettingsGroup } from '../../../../desktop/src/main/setup-migration/settingsGroups.js';
import { SETUP_HOST_SETTINGS_GROUPS } from '../../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';

export type SetupHostSettingsId = typeof SETUP_HOST_SETTINGS_GROUPS[number];

export function setupHostSettingsGroups(
  stores: Readonly<Record<SetupHostSettingsId, PortableOverrideSettings>>,
): readonly SetupSettingsGroup[] {
  return SETUP_HOST_SETTINGS_GROUPS.map(id => ({ id, settings: stores[id] }));
}
