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

type MarketGhostIdentity = Pick<PluginMarketItem, 'ghostId' | 'namespace'> &
  Partial<Pick<PluginMarketItem, 'sourceType' | 'scope'>>;

type InstalledGhostIdentity = {
  manifest: { id: string };
  dir?: string;
  namespace?: string | null;
};

function findInstalledGhostForTargetId<T extends InstalledGhostIdentity>(
  ghosts: readonly T[],
  targetGhostId: string,
  item: Pick<PluginMarketItem, 'namespace'>,
): T | undefined {
  const sameId = ghosts.filter((ghost) => ghost.manifest.id === targetGhostId);
  if (sameId.length === 0) return undefined;
  if (hasDeliveryNamespace(item)) {
    return findInstalledGhostByIdentity(
      sameId,
      createPluginLogicalIdentity(item.namespace, targetGhostId),
    );
  }
  return sameId.find((ghost) => installedGhostStoragePart(ghost) === targetGhostId);
}

function marketItemMatchesTargetGhostId(
  targetGhostId: string,
  item: Pick<PluginMarketItem, 'namespace'>,
  ghost: InstalledGhostIdentity,
): boolean {
  if (targetGhostId !== ghost.manifest.id) return false;
  if (hasDeliveryNamespace(item) && hasDeliveryNamespace(ghost)) {
    return item.namespace === ghost.namespace;
  }
  if (hasDeliveryNamespace(item) && item.namespace !== null) return false;
  return installedGhostStoragePart(ghost) === targetGhostId;
}

function marketItemOwnedByInstalledGhost(
  item: MarketGhostIdentity,
  ghost: InstalledGhostIdentity,
  installedGhosts?: readonly InstalledGhostIdentity[],
): boolean {
  if (marketItemMatchesTargetGhostId(item.ghostId, item, ghost)) return true;
  const counterpart = simulatorMigrationCounterpart(item);
  if (counterpart === undefined || !marketItemMatchesTargetGhostId(counterpart, item, ghost)) {
    return false;
  }
  return (
    !installedGhosts ||
    findInstalledGhostForTargetId(installedGhosts, item.ghostId, item) === undefined
  );
}

export function findInstalledGhostForMarketItem<T extends InstalledGhostIdentity>(
  ghosts: readonly T[],
  item: MarketGhostIdentity,
): T | undefined {
  const exact = findInstalledGhostForTargetId(ghosts, item.ghostId, item);
  if (exact) return exact;
  const counterpart = simulatorMigrationCounterpart(item);
  return counterpart ? findInstalledGhostForTargetId(ghosts, counterpart, item) : undefined;
}

export function marketItemMatchesInstalledGhost(
  item: MarketGhostIdentity,
  ghost: InstalledGhostIdentity,
  installedGhosts?: readonly InstalledGhostIdentity[],
): boolean {
  return marketItemOwnedByInstalledGhost(item, ghost, installedGhosts);
}

export function simulatorMigrationCounterpart(item: MarketGhostIdentity): string | undefined {
  if (item.sourceType !== 'server') return undefined;
  if (isSimulatorMigrationTarget(item)) return LEGACY_SIMULATOR_ID;
  if (isLegacySimulatorListing(item)) return SIMULATOR_ID;
  return undefined;
}

export function marketItemForInstalledGhost(
  items: readonly PluginMarketItem[],
  ghost: InstalledGhostIdentity,
  installedGhosts?: readonly InstalledGhostIdentity[],
): PluginMarketItem | null {
  const eligible = items.filter(
    (item) => item.installState === 'installed' || item.installState === 'update-available',
  );
  return (
    eligible.find((item) => marketItemMatchesTargetGhostId(item.ghostId, item, ghost)) ??
    eligible.find((item) => marketItemOwnedByInstalledGhost(item, ghost, installedGhosts)) ??
    null
  );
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
    const counterpart = simulatorMigrationCounterpart(marketItem);
    const installedItem =
      installedByGhostId.get(marketItem.ghostId) ??
      (counterpart ? installedByGhostId.get(counterpart) : undefined);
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
