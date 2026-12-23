import { GHOST_COMPANION_TAB_MAX, isGhostCompanionTab } from '@cindy/plugin-protocol';
import type { InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';

export function companionTabs(ghosts: readonly InstalledGhost[], language: string) {
  return ghosts.flatMap((ghost) => {
    const view = ghost.manifest.taskView;
    if (!ghost.enabled || ghost.approval?.state !== 'approved' || !view ||
      !Array.isArray(view.companionTabs)) return [];
    const instance = installedGhostStoragePart(ghost);
    const seen = new Set<string>();
    return view.companionTabs.slice(0, GHOST_COMPANION_TAB_MAX).flatMap(entry => {
      if (!isGhostCompanionTab(entry) || seen.has(entry.id)) return [];
      const { id, title, en, icon } = entry;
      const label = language.startsWith('zh') ? title : (en ?? title);
      seen.add(id);
      return [{
        id: `plugin:${instance}:${id}` as const,
        viewId: id,
        label: label.trim(),
        icon,
        ghost,
        html: view.html,
      }];
    });
  });
}
