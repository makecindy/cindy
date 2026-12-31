import type { DesktopInstalledGhost, InstalledGhost } from '../../shared/ghost.js';
import { withoutReconnectSuggestions } from './ghostOauthReconnectHints.js';

export function withoutTrustedGhostHints(ghosts: readonly DesktopInstalledGhost[]): InstalledGhost[] {
  return withoutReconnectSuggestions(ghosts.map(ghost => {
    if (!ghost.restartRequired) return ghost;
    const { restartRequired: _restartRequired, ...rest } = ghost;
    return rest;
  }));
}
