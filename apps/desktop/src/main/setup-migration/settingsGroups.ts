import type { PortableOverrideSettings } from '../maker-host/override-settings-file.js';
import { appShortcutsPortableSettings } from '../app-shortcuts/index.js';
import { appearancePortableSettings } from '../appearance-settings-store.js';
import { autoUpdatePortableSettings } from '../auto-update-settings-store.js';
import { browserBackendPortableSettings } from '../browser-backend-settings-store.desktop.js';
import { pluginConcurrencyPortableSettings } from '../cindy-brain/cindyPrefsStore.js';
import { displayLanguagePortableSettings } from '../display-language-preference.js';
import { menubarPortableSettings } from '../menubar/settingsStore.js';
import { agentResourcePortableSettings } from '../maker-host/agent-resource-settings-store.js';
import { collaborationPortableSettings } from '../maker-host/collaboration-settings-store.js';
import { compactionPortableSettings } from '../maker-host/compaction-settings-store.js';
import { gitSafetyPortableSettings } from '../maker-host/git-safety-settings-store.js';
import { goalPortableSettings } from '../maker-host/goal-settings-store.js';
import { lspModePortableSettings } from '../maker-host/lsp-mode-store.js';
import { memoryPortableSettings } from '../maker-host/memory-settings-store.js';
import { modelCatalogOverridePortableSettings } from '../maker-host/model-catalog-override-store.js';
import { modelDisablePortableSettings } from '../maker-host/model-disable-store.js';
import { pluginEnginePrefsPortableSettings } from '../maker-host/plugin-engine-prefs-store.js';
import { providerFastPolicyPortableSettings } from '../maker-host/provider-fast-policy-store.js';
import { providerOrderPortableSettings } from '../maker-host/provider-order-store.js';
import { portableOverrideSettings } from '../maker-host/override-settings-file.js';
import { createSessionRuntimeFallbackSettingsFile } from '../maker-host/sessionRuntimeFallbackSettingsCore.js';
import { sharedGlobalSkillsPortableSettings } from '../maker-host/shared-global-skills-settings.js';
import { createSilentEncryptedRetryStore } from '../maker-host/silentEncryptedRetryCore.js';
import { silentStopAutoResumePortableSettings } from '../maker-host/silent-stop-auto-resume-store.js';
import { subagentModelPortableSettings } from '../maker-host/subagent-model-settings-store.js';
import { screenshotTranslationPortableSettings } from '../region-screenshot/translationPreferences.js';
import { updateChannelPortableSettings } from '../updateChannelStore.js';
import { modelPriceOverridePortableSettings } from '../usage/modelPriceOverrideStore.js';
import { auxiliaryModelPortableSettings } from '../utility-model/auxiliary-model-settings-store.js';
import { getUserDataDir } from '../userDataPath.js';
import { windowBehaviorPortableSettings } from '../window-behavior-settings-store.js';

const sessionRuntimeFallbackPortableSettings = portableOverrideSettings(createSessionRuntimeFallbackSettingsFile(getUserDataDir));
const { silentEncryptedRetryPortableSettings } = createSilentEncryptedRetryStore({ getUserDataDir });

export interface SetupSettingsGroup {
  id: string;
  platforms?: readonly NodeJS.Platform[];
  samePlatformOnly?: boolean;
  settings: PortableOverrideSettings;
}

export const SETUP_SETTINGS_GROUPS: readonly SetupSettingsGroup[] = [
  { id: 'appearance', settings: appearancePortableSettings },
  { id: 'displayLanguage', settings: displayLanguagePortableSettings },
  { id: 'windowBehavior', settings: windowBehaviorPortableSettings },
  { id: 'appShortcuts', samePlatformOnly: true, settings: appShortcutsPortableSettings },
  { id: 'menubar', platforms: ['darwin', 'win32'], settings: menubarPortableSettings },
  { id: 'screenshotTranslation', settings: screenshotTranslationPortableSettings },
  { id: 'browserBackend', settings: browserBackendPortableSettings },
  { id: 'collaboration', settings: collaborationPortableSettings },
  { id: 'agentResource', settings: agentResourcePortableSettings },
  { id: 'gitSafety', settings: gitSafetyPortableSettings },
  { id: 'goal', settings: goalPortableSettings },
  { id: 'memory', settings: memoryPortableSettings },
  { id: 'compaction', settings: compactionPortableSettings },
  { id: 'lspMode', settings: lspModePortableSettings },
  { id: 'sharedGlobalSkills', settings: sharedGlobalSkillsPortableSettings },
  { id: 'silentEncryptedRetry', settings: silentEncryptedRetryPortableSettings },
  { id: 'silentStopAutoResume', settings: silentStopAutoResumePortableSettings },
  { id: 'sessionRuntimeFallback', settings: sessionRuntimeFallbackPortableSettings },
  { id: 'subagentModels', settings: subagentModelPortableSettings },
  { id: 'auxiliaryModels', settings: auxiliaryModelPortableSettings },
  { id: 'modelVisibility', settings: modelDisablePortableSettings },
  { id: 'pluginEnginePrefs', settings: pluginEnginePrefsPortableSettings },
  { id: 'providerOrder', settings: providerOrderPortableSettings },
  { id: 'providerFastPolicy', settings: providerFastPolicyPortableSettings },
  { id: 'modelCatalogOverrides', settings: modelCatalogOverridePortableSettings },
  { id: 'modelPriceOverrides', settings: modelPriceOverridePortableSettings },
  { id: 'pluginConcurrency', settings: pluginConcurrencyPortableSettings },
  { id: 'autoUpdate', settings: autoUpdatePortableSettings },
  { id: 'updateChannel', settings: updateChannelPortableSettings },
];
