import { getApprovedGhostHostUi, type InstalledGhost } from '../../../../../shared/ghost';
import { installedGhostStoragePart, parsePluginStoragePart } from '../../../../../shared/pluginIdentity';

export const MAX_COMPANION_TABS_PER_PLUGIN = 6;

export interface CompanionPluginTab {
  id: `plugin:${string}:${string}`;
  contributionId: string;
  viewId: string;
  label: string;
  visible: boolean;
  icon?: string;
  input?: Record<string, unknown>;
  ghost: InstalledGhost;
}

function remoteCompanionAllowed(ghost: InstalledGhost): boolean {
  if (ghost.manifest.deviceSync !== true || ghost.manifest.agent?.companions !== true ||
      !ghost.companionsCapabilityApproved || ghost.namespaceState !== 'confirmed' || ghost.namespace === undefined) return false;
  const identity = parsePluginStoragePart(installedGhostStoragePart(ghost));
  return identity?.ghostId === ghost.manifest.id && identity.namespace === ghost.namespace;
}

export function companionTabs(ghosts: readonly InstalledGhost[], remote = false): CompanionPluginTab[] {
  return ghosts.flatMap((ghost) => {
    if (!ghost.enabled || (remote && !remoteCompanionAllowed(ghost))) return [];
    const host = getApprovedGhostHostUi(ghost);
    if (!host?.views?.length || !host.contributions?.length) return [];
    const views = new Set(host.views.map((view) => view.id));
    const instance = installedGhostStoragePart(ghost);
    const seen = new Set<string>();
    const tabs: CompanionPluginTab[] = [];
    for (const item of host.contributions) {
      if (tabs.length >= MAX_COMPANION_TABS_PER_PLUGIN) break;
      if (item.position !== 'companion.tab' || !item.view || !views.has(item.view)) continue;
      if (item.kind !== undefined && item.kind !== 'button') continue;
      if (remote && (item.remoteSessions !== true || item.visible === false ||
          !host.capabilities?.includes('context') ||
          !host.views.some(view => view.id === item.view && (view.scope ?? 'global') === 'global'))) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      tabs.push({
        id: `plugin:${instance}:${item.id}`,
        contributionId: item.id,
        viewId: item.view,
        label: item.title.trim(),
        visible: item.visible ?? true,
        icon: item.icon,
        ...(item.arguments ? { input: item.arguments } : {}),
        ghost,
      });
    }
    return tabs;
  });
}
