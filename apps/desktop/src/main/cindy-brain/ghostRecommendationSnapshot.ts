import type { InstalledGhost } from '../../shared/ghost.js';
import type { HomePluginRecommendationsSnapshot } from '../../shared/homePluginRecommendations.js';
import { validateGhostRecommendations, type GhostRecommendation } from '@cindy/plugin-protocol';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';

export function buildGhostRecommendationSnapshot(
  ownerId: string | null,
  ghosts: InstalledGhost[],
  entries: { id: string; items?: GhostRecommendation[]; installedAt?: number; addedAt?: number; updatedAt?: number }[],
  recentIds: string[],
  marketUpdatedAtById?: ReadonlyMap<string, number>,
): HomePluginRecommendationsSnapshot {
  const sources = ghosts.map((g) => {
    const instanceId = installedGhostStoragePart(g);
    const entry = entries.find((e) => e.id === instanceId);
    const candidates = entry?.items ?? g.manifest.recommendations;
    const validated =
      candidates === undefined ? undefined : validateGhostRecommendations(candidates);
    const items = validated?.ok ? validated.items : undefined;
    const updatedAt = Math.max(
      entry?.updatedAt ?? 0,
      entry?.addedAt ?? 0,
      entry?.installedAt ?? 0,
      marketUpdatedAtById?.get(instanceId) ?? 0,
    );
    return {
      ghostId: instanceId,
      name: g.manifest.name,
      enabled: g.enabled,
      ...(items !== undefined ? { items } : {}),
      ...(Number.isFinite(updatedAt) && updatedAt > 0 ? { updatedAt } : {}),
    };
  });
  const installed = new Set(sources.map((s) => s.ghostId));
  return {
    ownerId,
    sources,
    recentIds: recentIds.filter((id) => installed.has(id)),
    newlyInstalledId:
      entries
        .filter((e) => e.installedAt && installed.has(e.id))
        .sort((a, b) => b.installedAt! - a.installedAt!)[0]?.id ?? null,
  };
}
