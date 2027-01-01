import { getActiveCatalog } from './active-catalog.js';

export function isCodexLoginConnection(providerId: string): boolean {
  return getActiveCatalog().providers.some(provider =>
    provider.id === providerId && provider.source === 'user' && provider.auth.native === 'codex');
}
