import { pluginCatalogPublisherGroup } from '@cindy/plugin-protocol';
import type { GhostInstallApproval } from '../../../../shared/ghost';
import {
  createPluginLogicalIdentity,
  findInstalledGhostByIdentity,
  hasDeliveryNamespace,
  installedGhostStoragePart,
} from '../../../../shared/pluginIdentity';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { installedPluginIdentitySource, type PluginIdentitySource } from '../../../../shared/ghostPermissionDetail';
import { isLegacySimulatorListing, isSimulatorMigrationTarget, LEGACY_SIMULATOR_ID, SIMULATOR_ID } from '../../../../shared/simulatorIdentityMigration';

export type PluginPresentationOrigin = 'public' | 'organization' | 'local' | 'custom';
export type PublicPublisherFilter = 'official' | 'community';
export type PluginCatalogFilter = 'all' | PublicPublisherFilter | 'organization' | 'custom';

export function publicPublisherFilter(item: Pick<PluginMarketItem, 'scope' | 'sourceType' | 'publisherKind'>): PublicPublisherFilter | null {
  return item.sourceType === 'server' ? pluginCatalogPublisherGroup(item.scope, item.publisherKind) : null;
}

export function pluginPresentationAuthor(
  item: Pick<PluginMarketItem, 'scope' | 'sourceType' | 'publisherKind' | 'author'>,
): string | null {
  return item.sourceType === 'server' && item.scope === 'public' && item.publisherKind !== 'official'
    ? null : item.author;
}

export type PluginCatalogPresentationItem<TInstalled> =
  { kind: 'installed'; item: TInstalled } | { kind: 'market'; item: PluginMarketItem };

export function pluginPresentationOrigin(
  item: Pick<PluginMarketItem, 'scope' | 'sourceType'> | null | undefined,
): PluginPresentationOrigin {
  if (item && item.sourceType !== 'server') return 'custom';
  if (item?.scope === 'public' || item?.scope === 'organization') {
    return item.scope;
  }
  return 'local';
}

export function pluginIdentitySourceOfOrigin(
  origin: PluginPresentationOrigin | undefined,
  installed?: { ghost: Parameters<typeof installedPluginIdentitySource>[0]; membershipKind: 'personal' | 'org' | null | undefined },
): PluginIdentitySource {
  if (origin === 'public') return 'public';
  if (origin !== 'organization' && installed) return installedPluginIdentitySource(installed.ghost, installed.membershipKind);
  return 'organization';
}

export function isOrganizationAdoptedPlugin(
  item: Pick<PluginMarketItem, 'scope' | 'sourceType' | 'organizationAdopted'> | null | undefined,
): boolean {
  return item?.sourceType === 'server' && item.scope === 'public' && item.organizationAdopted === true;
}

export function pluginUpdateForInstalledVersion(
  item: PluginMarketItem | null | undefined,
): PluginMarketItem | null {
  return item?.installState === 'update-available' ? item : null;
}

export function marketReviewTargetsInstalledGhost(
  item: Pick<PluginMarketItem, 'installState'> | null | undefined,
  approvalState: GhostInstallApproval['state'] | undefined,
): boolean {
  if (item?.installState === 'update-available') return true;
  return (
    item?.installState === 'installed' &&
    approvalState !== undefined &&
    approvalState !== 'approved'
  );
}

export function ghostReapprovalRoute(
  item: Pick<PluginMarketItem, 'installState'> | null | undefined,
): 'market' | 'local-package' {
  return item?.installState === 'installed' || item?.installState === 'update-available'
    ? 'market'
    : 'local-package';
}

export function findInstalledGhostForMarketItem<
  T extends {
    manifest: { id: string };
    dir?: string;
    namespace?: string | null;
  },
>(ghosts: readonly T[], item: Pick<PluginMarketItem, 'ghostId' | 'namespace'>): T | undefined {
  const sameId = ghosts.filter((ghost) => ghost.manifest.id === item.ghostId);
  if (sameId.length === 0) return undefined;
  if (hasDeliveryNamespace(item)) {
    return findInstalledGhostByIdentity(
      sameId,
      createPluginLogicalIdentity(item.namespace, item.ghostId),
    );
  }
  return sameId.find((ghost) => installedGhostStoragePart(ghost) === item.ghostId);
}

export function marketItemMatchesInstalledGhost(
  item: Pick<PluginMarketItem, 'ghostId' | 'namespace'>,
  ghost: { manifest: { id: string }; dir?: string; namespace?: string | null },
): boolean {
  if (item.ghostId !== ghost.manifest.id) return false;
  if (hasDeliveryNamespace(item) && hasDeliveryNamespace(ghost)) {
    return item.namespace === ghost.namespace;
  }
  if (hasDeliveryNamespace(item) && item.namespace !== null) return false;
  return installedGhostStoragePart(ghost) === item.ghostId;
}

export function simulatorMigrationCounterpart(item: Pick<PluginMarketItem, 'sourceType' | 'ghostId' | 'namespace' | 'scope'>): string | undefined {
  if (item.sourceType !== 'server') return undefined;
  if (isSimulatorMigrationTarget(item)) return LEGACY_SIMULATOR_ID;
  if (isLegacySimulatorListing(item)) return SIMULATOR_ID;
  return undefined;
}

export function marketItemForInstalledGhost(
  items: readonly PluginMarketItem[],
  ghost: { manifest: { id: string }; dir?: string; namespace?: string | null },
): PluginMarketItem | null {
  return items.find((item) =>
    (item.installState === 'installed' || item.installState === 'update-available') &&
    marketItemMatchesInstalledGhost(item, ghost)) ?? null;
}

export function orderPluginCatalogItems<TInstalled extends { id: string }>(
  marketItems: readonly PluginMarketItem[],
  installedItems: readonly TInstalled[],
  availableMarketItems: readonly PluginMarketItem[],
): PluginCatalogPresentationItem<TInstalled>[] {
  const installedByGhostId = new Map(installedItems.map((item) => [item.id, item]));
  const availableByPluginId = new Map(availableMarketItems.map((item) => [item.pluginId, item]));
  const emittedInstalledIds = new Set<string>();
  const ordered: PluginCatalogPresentationItem<TInstalled>[] = [];

  for (const marketItem of marketItems) {
    const availableItem = availableByPluginId.get(marketItem.pluginId);
    if (
      availableItem &&
      (marketItem.installState === 'not-installed' || marketItem.installState === 'conflict')
    ) {
      ordered.push({ kind: 'market', item: availableItem });
    }
    if (
      marketItem.installState !== 'installed' &&
      marketItem.installState !== 'update-available' &&
      marketItem.installState !== 'conflict'
    ) {
      continue;
    }
    const installedItem = installedByGhostId.get(marketItem.ghostId);
    if (!installedItem || emittedInstalledIds.has(installedItem.id)) continue;
    emittedInstalledIds.add(installedItem.id);
    ordered.push({ kind: 'installed', item: installedItem });
  }

  for (const installedItem of installedItems) {
    if (emittedInstalledIds.has(installedItem.id)) continue;
    ordered.push({ kind: 'installed', item: installedItem });
  }
  return ordered;
}

export function canOfferMarketInstall(
  mode: 'signed-out' | 'local' | 'cloud',
  _ghostId: string,
): boolean {
  if (mode === 'signed-out') return false;
  return true;
}
