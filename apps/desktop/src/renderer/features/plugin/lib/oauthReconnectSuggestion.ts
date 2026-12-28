import type { TFunction } from 'i18next';

import type { InstalledGhost } from '../../../../shared/ghost';

export type OauthReconnectSuggestion = NonNullable<InstalledGhost['oauthReauthorizationSuggested']>;

export function oauthReconnectSuggestionText(t: TFunction, suggestion: OauthReconnectSuggestion): string {
  return suggestion.sourcePluginName
    ? t('settings.ghosts.page.oauthReconnectSuggestedInSource', { name: suggestion.sourcePluginName })
    : t('settings.ghosts.page.oauthReconnectSuggested');
}
