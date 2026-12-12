import { cindyAiAccountName, cindyAiAccountLogoKind } from '../shared/cindyAiPresentation.js';
import { getAuthState } from './authManager.js';
import { t } from './i18n.desktop.js';

export function getCindyAiProviderName(): string {
  const state = getAuthState();
  return cindyAiAccountName(state.mode === 'cloud' ? state.user : null, t);
}

export function getCindyAiProviderLogoKind(): 'xd' | 'cindy' {
  const state = getAuthState();
  return cindyAiAccountLogoKind(state.mode === 'cloud' ? state.user : null);
}
