import type { SettingsSearchEntry } from '@/components/settings/settingsSearchTypes';
import {
  CLOUD_SETTINGS_GROUPS,
  type CloudSettingsDomain,
  type CloudSettingsTab,
} from '../../../shared/cloudSettings';
const targetDomain: Record<string, CloudSettingsDomain> = {
  'settings-collaboration': 'collaboration',
  'settings-agent-resource': 'agentResource',
  'settings-search-target-general-git-safety': 'gitSafety',
  'settings-search-target-general-experimental': 'lsp',
  'settings-search-target-personalization-user-prompt': 'personalization',
  'settings-search-target-personalization-memory': 'memory',
  'settings-search-target-codex-compaction': 'codexCompaction',
  'settings-search-target-personalization-subagents': 'subagentModel',
  'settings-search-target-personalization-auxiliary-models': 'auxiliaryModel',
  'settings-search-target-personalization-terminal-shell': 'terminal',
  'settings-search-target-general-language': 'desktopGeneral',
};
const PERSONALIZATION_MODEL_TARGETS = new Set([
  'settings-search-target-personalization-subagents',
  'settings-search-target-personalization-auxiliary-models',
]);
export function cloudSearchEntryHomeTab(entry: SettingsSearchEntry): CloudSettingsTab | null {
  if (PERSONALIZATION_MODEL_TARGETS.has(entry.fallbackTargetId ?? entry.targetId))
    return 'personalization';
  return entry.tab in CLOUD_SETTINGS_GROUPS ? (entry.tab as CloudSettingsTab) : null;
}
export function cloudSearchEntryAllowed(
  entry: SettingsSearchEntry,
  domains: readonly CloudSettingsDomain[],
  trial: boolean,
): boolean {
  if (!cloudSearchEntryHomeTab(entry)) return false;
  if (entry.id === 'settings.promptRecommendation.label') return false;
  if ((entry.fallbackTargetId ?? entry.targetId) === 'settings-search-target-personalization-tips')
    return domains.some((d) => d === 'silentEncryptedRetry' || d === 'chatEmbedding');
  if (entry.tab === 'storage')
    return (
      domains.includes('databaseWarning') &&
      [
        'storage',
        'settings.about.storage.dbSizeWarningThresholdLabel',
        'settings.about.storage.dbSizeWarningDisableLabel',
      ].includes(entry.id)
    );
  if (entry.tab === 'about') {
    if (entry.id === 'settings.about.analyticsLabel') return domains.includes('privacy');
    if (entry.id === 'settings.about.debugLogLabel') return domains.includes('desktopNotifications');
    if (entry.id === 'settings.about.logUpload.crashAutoLabel') return domains.includes('diagnostics');
    return (
      entry.id === 'about' &&
      domains.some((d) => d === 'privacy' || d === 'desktopNotifications' || d === 'diagnostics')
    );
  }
  if (entry.tab === 'computer-use') {
    if (entry.id === 'settings.computerUse.browser.title') return domains.includes('browserTools');
    if (entry.id === 'settings.computerUse.directControl.title')
      return domains.includes('computerTools');
    if (entry.id === 'settings.computerUse.android.title') return domains.includes('androidTools');
    return (
      entry.id === 'computerUse' &&
      domains.some((d) => d === 'browserTools' || d === 'computerTools' || d === 'androidTools')
    );
  }
  if (entry.tab === 'builtin-tools') return domains.includes('builtinTools');
  if (entry.id === 'general' || entry.id === 'personalization')
    return CLOUD_SETTINGS_GROUPS[entry.tab as CloudSettingsTab].some((d) => domains.includes(d));
  const domain = targetDomain[entry.fallbackTargetId ?? entry.targetId];
  if (domain === 'personalization') return !trial || domains.includes(domain);
  if (domain === 'gitSafety') return domains.includes(trial ? 'gitSafety' : 'gitSafetyMode');
  return !!domain && domains.includes(domain);
}
