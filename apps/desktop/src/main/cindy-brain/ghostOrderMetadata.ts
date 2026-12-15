import type { InstalledGhost } from '../../shared/ghost.js';
import type { GhostComposerOrderHints } from '../../shared/ghostComposer.js';
import { deliveryNamespaceFields, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { PluginMarketLedger } from '../plugin-market/ledger.js';
import { loadGhostRecentIds } from './ghostRecentUsageStore.js';
import { readGhostRecommendationEntries } from './ghostRecommendationStore.js';

export function readMarketGhostUpdatedAtById(
  ghosts: readonly InstalledGhost[],
  ledgerFilePath = ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
): Map<string, number> {
  const updatedAtById = new Map<string, number>();
  if (ghosts.length === 0) return updatedAtById;
  try {
    const { lookup } = new PluginMarketLedger(ledgerFilePath).createListingLookup();
    for (const ghost of ghosts) {
      const found = lookup({
        ghostId: ghost.manifest.id,
        ...deliveryNamespaceFields(ghost),
      });
      if (found.kind !== 'found' || !found.record.installed) continue;
      const parsed = Date.parse(found.record.updatedAt);
      if (!Number.isFinite(parsed) || parsed <= 0) continue;
      const instanceKey = installedGhostStoragePart(ghost);
      const previous = updatedAtById.get(instanceKey) ?? 0;
      if (parsed > previous) updatedAtById.set(instanceKey, parsed);
    }
  } catch {
  }
  return updatedAtById;
}

export function readGhostComposerOrderHints(
  ghosts: readonly InstalledGhost[],
  ledgerFilePath?: string,
): GhostComposerOrderHints {
  let recentIds: string[] = [];
  try {
    recentIds = loadGhostRecentIds();
  } catch {
  }
  const updatedAtById = readMarketGhostUpdatedAtById(ghosts, ledgerFilePath);
  try {
    for (const entry of readGhostRecommendationEntries()) {
      const ts = Math.max(entry.updatedAt ?? 0, entry.addedAt ?? 0, entry.installedAt ?? 0);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const previous = updatedAtById.get(entry.id) ?? 0;
      if (ts > previous) updatedAtById.set(entry.id, ts);
    }
  } catch {
  }
  return { recentIds, updatedAtById };
}
