import {
  deliveryNamespaceFields,
  installedGhostStoragePart,
  knownDeliveryNamespacesDiffer,
} from '../../shared/pluginIdentity.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../shared/ghost.js';
import { findFeatureRetirement } from '../../shared/featureRetirements.js';
import type { PluginUsageIdentity } from '../../shared/pluginUsage.js';
import { readInstalledGhostManifestSnapshot } from '../installedGhostManifest.js';
import type { PluginMarketAuthorizationLookup, PluginMarketAuthorizationTarget, PluginMarketInstallationRecord } from '../plugin-market/ledger.js';
import {
  installedMarketManifestIdentity,
  verifyInstalledMarketManifest,
  type InstalledMarketManifestIdentity,
} from '../plugin-market/installedManifestIdentity.js';

export interface EnabledPluginUsageSample {
  identities: PluginUsageIdentity[];
  complete: boolean;
}

export function collectEnabledPluginUsageSample(
  ghosts: readonly InstalledGhost[],
  lookup: (target: PluginMarketAuthorizationTarget) => PluginMarketAuthorizationLookup,
  serverRoot: string,
): EnabledPluginUsageSample {
  const identities: PluginUsageIdentity[] = [];
  let complete = true;
  for (const ghost of ghosts) {
    if (!ghost.enabled || ghost.approval.state !== 'approved' || findFeatureRetirement(ghost.manifest) ||
        ghost.namespaceState === 'pending' || ghost.namespaceState === 'unconfirmed') continue;
    const result = lookup({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) });
    if (result.kind === 'invalid') {
      complete = false;
      continue;
    }
    if (result.kind !== 'found' || !result.record.installed || result.record.serverRoot !== serverRoot ||
        (result.record.source !== 'market' && result.record.source !== 'legacy-adopted')) continue;
    const manifest = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!manifest.ok) {
      complete = false;
      continue;
    }
    const identity = pluginUsageIdentity(ghost, result.record, installedMarketManifestIdentity(manifest.snapshot), serverRoot);
    if (identity?.releaseId) identities.push(identity);
  }
  return { identities, complete };
}

/** Distribution identity and trust labels are independent. Custom public scope stays custom. */
export function pluginUsageIdentity(
  ghost: InstalledGhost,
  record: PluginMarketInstallationRecord | null,
  installedIdentity: InstalledMarketManifestIdentity | null,
  serverRoot: string,
): PluginUsageIdentity | null {
  if (ghost.approval.state !== 'approved') return null;
  const base: PluginUsageIdentity = {
    ghostId: installedGhostStoragePart(ghost),
    displayName: ghost.manifest.name,
    revision: ghost.approval.revision,
    sourceKind: 'manual',
    stableKey: null,
    pluginId: null,
    organizationId: null,
    sourceKey: null,
    serverRoot: null,
    version: ghost.manifest.version ?? null,
    releaseId: null,
  };
  if (
    !record?.installed ||
    record.ghostId !== ghost.manifest.id ||
    knownDeliveryNamespacesDiffer(ghost, record) ||
    !installedIdentity ||
    !verifyInstalledMarketManifest(record, installedIdentity)
  )
    return base;
  if (record.source === 'git-market' || record.source === 'local-market') {
    if (!record.sourceKey) return base;
    return {
      ...base,
      sourceKind: record.source,
      sourceKey: record.sourceKey,
      stableKey: JSON.stringify([record.source, record.sourceKey, base.ghostId]),
      releaseId: record.releaseId,
    };
  }
  const verifiedRoot = typeof record.serverRoot === 'string' ? record.serverRoot : undefined;
  if (!verifiedRoot && !serverRoot) return base;
  return {
    ...base,
    sourceKind: 'server',
    reportingScope: record.scope,
    verifiedServerRoot: verifiedRoot,
    pluginId: record.pluginId,
    organizationId: record.organizationId,
    serverRoot: verifiedRoot || serverRoot,
    stableKey: JSON.stringify(['server', verifiedRoot || serverRoot, record.pluginId]),
    releaseId: record.releaseId,
  };
}
