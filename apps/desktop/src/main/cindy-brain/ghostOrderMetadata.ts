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

export interface GhostActivityTimestamps {
  installedAt?: number;
  updatedAt?: number;
}

function positiveTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function readGhostActivityTimestampsById(
  ghosts: readonly InstalledGhost[],
  ledgerFilePath?: string,
): Map<string, GhostActivityTimestamps> {
  const timestampsById = new Map<string, GhostActivityTimestamps>();
  for (const [id, updatedAt] of readMarketGhostUpdatedAtById(ghosts, ledgerFilePath)) {
    timestampsById.set(id, { updatedAt });
  }
  try {
    for (const entry of readGhostRecommendationEntries()) {
      const addedAt = positiveTimestamp(entry.addedAt);
      const entryInstalledAt = positiveTimestamp(entry.installedAt);
      const installedAt =
        addedAt !== undefined && entryInstalledAt !== undefined
          ? Math.max(addedAt, entryInstalledAt)
          : (addedAt ?? entryInstalledAt);
      const entryUpdatedAt = positiveTimestamp(entry.updatedAt);
      if (installedAt === undefined && entryUpdatedAt === undefined) continue;
      const previous = timestampsById.get(entry.id);
      const nextInstalledAt = installedAt ?? previous?.installedAt;
      const nextUpdatedAt =
        entryUpdatedAt !== undefined && previous?.updatedAt !== undefined
          ? Math.max(entryUpdatedAt, previous.updatedAt)
          : (entryUpdatedAt ?? previous?.updatedAt);
      timestampsById.set(entry.id, {
        ...(nextInstalledAt !== undefined ? { installedAt: nextInstalledAt } : {}),
        ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
      });
    }
  } catch {
    return timestampsById;
  }
  return timestampsById;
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
  const updatedAtById = new Map<string, number>();
  for (const [id, timestamps] of readGhostActivityTimestampsById(ghosts, ledgerFilePath)) {
    const latest = Math.max(timestamps.updatedAt ?? 0, timestamps.installedAt ?? 0);
    if (latest > 0) updatedAtById.set(id, latest);
  }
  return { recentIds, updatedAtById };
}
