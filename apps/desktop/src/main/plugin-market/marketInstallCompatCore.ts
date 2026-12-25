import { compareCindyVersions, type VisiblePluginDetail, type VisiblePluginSummary } from '@cindy/plugin-protocol';
import type { InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace, installedGhostPhysicalRelId, knownDeliveryNamespacesDiffer, pluginLedgerRecordKey } from '../../shared/pluginIdentity.js';
import { LEGACY_SIMULATOR_ID, isSimulatorMigrationTarget } from '../../shared/simulatorIdentityMigration.js';
import type { GhostManager } from '../cindy-brain/GhostManager.js';
import { isRetainedSeedMarketTarget } from '../cindy-brain/builtinSeedStoreInstall.js';
import { type InstalledMarketManifestIdentity, verifyInstalledMarketManifest } from './installedManifestIdentity.js';
import { installedGhostMatchingMarketPlugin } from './marketRemovalCore.js';
import type { PluginMarketInstallationRecord } from './ledger.js';

export function snapshotInstallation(
  local: { installations: Readonly<Record<string, PluginMarketInstallationRecord>> },
  plugin: { ghostId: string; namespace?: string | null; scope?: string; id?: string },
): PluginMarketInstallationRecord | undefined {
  const current = local.installations[pluginLedgerRecordKey(plugin)];
  if (current?.installed || !isSimulatorMigrationTarget(plugin)) return current;
  const previous = Object.values(local.installations).filter(record => record.installed &&
    record.ghostId === LEGACY_SIMULATOR_ID && record.namespace == null && record.scope === 'public' &&
    record.pluginId === plugin.id && (record.source === 'market' || record.source === 'legacy-adopted'));
  return previous.length === 1 ? previous[0] : current;
}

export function legacyOrganizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  plugin: T,
  ghosts: readonly InstalledGhost[], records: readonly PluginMarketInstallationRecord[],
  identity: (ghost: InstalledGhost) => InstalledMarketManifestIdentity | null,
): T {
  if (hasDeliveryNamespace(plugin) || plugin.scope !== 'organization') return plugin;
  const matches = records.flatMap((record) => {
    if (
      !hasDeliveryNamespace(record) || record.namespace === null ||
      (record.rawManifestSha256 === undefined && record.manifestDigest === undefined) ||
      !serverRecordMatchesSummaryRoute(plugin, record)
    ) return [];
    return ghosts.filter((ghost) =>
      hasDeliveryNamespace(ghost) && ghost.namespace === record.namespace &&
      installedGhostPhysicalRelId(ghost) === plugin.ghostId &&
      serverRecordMatchesInstalledGhost(plugin.id, ghost, record, identity(ghost)),
    );
  });
  if (matches.length !== 1) return plugin;
  return { ...plugin, namespace: matches[0]!.namespace };
}

export function organizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  target: T,
  ghosts: readonly InstalledGhost[], namespaceFor: () => string | undefined,
): T {
  if (hasDeliveryNamespace(target) || target.scope !== 'organization' ||
      ghosts.some((ghost) => ghost.manifest.id === target.ghostId && !hasDeliveryNamespace(ghost))) {
    return target;
  }
  const namespace = namespaceFor();
  if (namespace === undefined) return target;
  const resolved = { ...target, namespace };
  const installed = installedGhostMatchingMarketPlugin(resolved, ghosts);
  if (installed && installedGhostPhysicalRelId(installed) === target.ghostId) return target;
  return resolved;
}

export function serverRecordMatchesInstalledGhost(
  pluginId: string,
  ghost: InstalledGhost,
  record: PluginMarketInstallationRecord | null,
  identity: InstalledMarketManifestIdentity | null,
): boolean {
  if (
    !record?.installed ||
    (record.source !== 'market' && record.source !== 'legacy-adopted') ||
    record.pluginId !== pluginId
  ) {
    return false;
  }
  return Boolean(
    identity &&
    verifyInstalledMarketManifest(record, identity, {
      allowLegacyRecordWithoutDigest: true,
    })
  );
}

export function serverRecordMatchesDelivery(
  plugin: VisiblePluginSummary, ghost: InstalledGhost, record: PluginMarketInstallationRecord | null,
  identity: InstalledMarketManifestIdentity | null,
  manager: () => Pick<GhostManager, 'approvedInstallEvidence'>,
): boolean {
  if (!serverRecordMatchesInstalledGhost(plugin.id, ghost, record, identity)) return false;
  if (!isSimulatorMigrationTarget(plugin) || ghost.manifest.id !== LEGACY_SIMULATOR_ID) return true;
  if (ghost.approval.state !== 'approved' || !record || !serverRecordMatchesSummaryRoute(plugin, record)) return false;
  const evidence = manager().approvedInstallEvidence(installedGhostPhysicalRelId(ghost));
  return Boolean(evidence && (evidence.packageSha256 === record.sha256 ||
    (evidence.packageSha256 === null && evidence.legacyMigrated)));
}

export function seededBuiltinYieldsToRelease(
  plugin: VisiblePluginSummary,
  ghost: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null | undefined,
  manager: () => GhostManager, seedYields: (id: string, version: string) => boolean,
): boolean {
  return Boolean(
    ghost &&
    record?.installed &&
    (record.source === 'market' || record.source === 'legacy-adopted') &&
    record.ghostId === plugin.ghostId &&
    ghost.manifest.id === plugin.ghostId &&
    ((!hasDeliveryNamespace(ghost) || ghost.namespace === null) ||
      isRetainedSeedMarketTarget(ghost, record, manager())) &&
    ghost.approval.state === 'approved' &&
    serverRecordMatchesSummaryRoute(plugin, record) &&
    seedYields(plugin.ghostId, plugin.currentRelease.version),
  );
}

export function serverRecordMatchesSummaryRoute(
  plugin: VisiblePluginSummary,
  record: PluginMarketInstallationRecord | null,
): boolean {
  return Boolean(
    record &&
    record.pluginId === plugin.id &&
    (record.ghostId === plugin.ghostId || (isSimulatorMigrationTarget(plugin) && record.ghostId === LEGACY_SIMULATOR_ID)) &&
    record.scope === plugin.scope &&
    record.organizationId === plugin.organizationId &&
    !knownDeliveryNamespacesDiffer(record, plugin),
  );
}

export function isPluginDowngrade(version: string, installed: InstalledGhost | null | undefined): boolean {
  return Boolean(installed && compareCindyVersions(version, installed.manifest.version) === -1);
}
