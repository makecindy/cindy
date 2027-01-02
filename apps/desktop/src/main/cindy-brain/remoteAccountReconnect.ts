import type { PluginAccountReconnect } from '@cindy/device-link';
import type { InstalledGhost } from '../../shared/ghost.js';

export type ReconnectSuggestionLookup = (ghost: InstalledGhost) => InstalledGhost['oauthReauthorizationSuggested'];

export function remoteAccountReconnect(
  ghost: InstalledGhost,
  lookup: ReconnectSuggestionLookup | undefined,
): PluginAccountReconnect | undefined {
  if (!ghost.enabled || ghost.approval.state !== 'approved' || ghost.retirement || ghost.oauthAuthorizationExpired) return undefined;
  try {
    const suggestion = lookup?.(ghost);
    return suggestion && (suggestion.sourcePluginName === undefined ? 'here' : 'source');
  } catch {
    return undefined;
  }
}
