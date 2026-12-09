import { ghostAppContextLanguages, type GhostAppContextOrganization, type GhostAppRegion } from '../../shared/ghost.js';
import type { SupportedLocale } from '../../shared/locale.js';

export interface GhostLocalizationRefreshDeps<G> {
  region: GhostAppRegion;
  organization?: GhostAppContextOrganization;
  previousLocale: SupportedLocale;
  currentLocale: SupportedLocale;
  list: () => G[];
  broadcastChanged: (ghosts: G[]) => void;
  sendContextChanged: (ghost: G, message: Record<string, unknown>) => void;
}

export function refreshGhostLocalizationIfChanged<G>(deps: GhostLocalizationRefreshDeps<G>): boolean {
  const before = ghostAppContextLanguages(deps.previousLocale);
  const after = ghostAppContextLanguages(deps.currentLocale);
  if (before.locale === after.locale && before.uiLocale === after.uiLocale) return false;
  const ghosts = deps.list();
  deps.broadcastChanged(ghosts);
  const context = {
    ok: true as const,
    context: {
      region: deps.region,
      ...after,
      ...(deps.organization ? { organization: deps.organization } : {}),
    },
  };
  for (const ghost of ghosts) {
    deps.sendContextChanged(ghost, { type: 'host-context-changed', ...context });
  }
  return true;
}
