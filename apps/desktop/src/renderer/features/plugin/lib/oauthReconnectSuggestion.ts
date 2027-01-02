import type { TFunction } from 'i18next';

import type { InstalledGhost } from '../../../../shared/ghost';
import type { RemoteInstalledGhost } from '../../../../shared/pluginManagement';

export type OauthReconnectSuggestion = NonNullable<InstalledGhost['oauthReauthorizationSuggested']>;

export function oauthReconnectSuggestionText(t: TFunction, suggestion: OauthReconnectSuggestion): string {
  return suggestion.sourcePluginName
    ? t('settings.ghosts.page.oauthReconnectSuggestedInSource', { name: suggestion.sourcePluginName })
    : t('settings.ghosts.page.oauthReconnectSuggested');
}

export function remoteAccountReconnectText(t: TFunction, ghost: RemoteInstalledGhost, device: string): string | undefined {
  if (!ghost.accountReconnect || !ghost.enabled) return undefined;
  return t(ghost.accountReconnect === 'source'
    ? 'settings.ghosts.remote.accountReconnectInSource' : 'settings.ghosts.remote.accountReconnect', { device });
}
