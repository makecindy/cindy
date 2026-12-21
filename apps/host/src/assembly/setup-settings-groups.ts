import { agentResourcePortableSettings } from '../../../desktop/src/main/maker-host/agent-resource-settings-store.js';
import { compactionPortableSettings } from '../../../desktop/src/main/maker-host/compaction-settings-store.js';
import { gitSafetyPortableSettings } from '../../../desktop/src/main/maker-host/git-safety-settings-store.js';
import { modelCatalogOverridePortableSettings } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { modelDisablePortableSettings } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { pluginEnginePrefsPortableSettings } from '../../../desktop/src/main/maker-host/plugin-engine-prefs-store.js';
import { portableOverrideSettings } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { providerOrderPortableSettings } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { subagentModelPortableSettings } from '../../../desktop/src/main/maker-host/subagent-model-settings-store.js';
import { modelPriceOverridePortableSettings } from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { setupHostSettingsGroups } from '../agent/wave4/setupSettingsGroupsCore.js';

export function hostSetupSettingsGroups() {
  return setupHostSettingsGroups({
    agentResource: agentResourcePortableSettings,
    compaction: compactionPortableSettings,
    gitSafety: gitSafetyPortableSettings,
    modelCatalogOverrides: modelCatalogOverridePortableSettings,
    modelPriceOverrides: modelPriceOverridePortableSettings,
    modelVisibility: modelDisablePortableSettings,
    pluginEnginePrefs: pluginEnginePrefsPortableSettings,
    providerOrder: providerOrderPortableSettings,
    sessionRuntimeFallback: portableOverrideSettings(createSessionRuntimeFallbackSettingsFile(getUserDataDir)),
    silentEncryptedRetry: createSilentEncryptedRetryStore({ getUserDataDir }).silentEncryptedRetryPortableSettings,
    subagentModels: subagentModelPortableSettings,
  });
}
