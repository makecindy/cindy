import { type InstalledGhost } from '../../../../shared/ghost';
import { LOCAL_PLUGIN_NAMESPACE } from '../../../../shared/pluginIdentity';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';

export function localPublishingUnavailableKey(
  ghost: InstalledGhost | null | undefined,
  market?: (Pick<PluginMarketItem, 'scope' | 'organizationId'> & Partial<Pick<PluginMarketItem, 'sourceType' | 'publisherKind'>>) | null,
) {
  if (!ghost) return 'installationUnavailable';
  if (ghost.namespace === null && (
    (ghost.publishingSource?.kind === 'public-market' && ghost.trust?.level === 'cindy-official') ||
    (market?.scope === 'public' && market.sourceType === 'server' && market.publisherKind === 'official')
  )) return 'officialGithubRequired';
  if (ghost.builtin) return 'reservedId';
  if (ghost.namespaceState !== 'confirmed') return 'identityPending';
  if ((ghost.namespace !== null && ghost.namespace !== LOCAL_PLUGIN_NAMESPACE) || (market && (market.scope !== 'public' || market.organizationId !== null))) return 'privatePlugin';
  if (ghost.approval.state !== 'approved') return 'approvalRequired';
  if (!ghost.publishingSource || ghost.publishingSource.kind === 'unavailable') return 'sourceUnverified';
  if (ghost.publishingSource.kind === 'public-market') return 'publishingPermissionRequired';
  return null;
}

export function teamPublishingUnavailableKey(ghost: InstalledGhost | null | undefined) {
  if (!ghost) return 'installationUnavailable';
  if (ghost.builtin) return 'reservedId';
  if (ghost.namespaceState !== 'confirmed') return 'identityPending';
  if (ghost.namespace !== null && ghost.namespace !== LOCAL_PLUGIN_NAMESPACE) return 'privatePlugin';
  if (ghost.approval.state !== 'approved') return 'approvalRequired';
  if (ghost.publishingSource?.kind !== 'local') return 'sourceUnverified';
  return null;
}

export function ghostPluginSummary(description: string, fallback: string): string {
  const normalized = description.replace(/\s+/g, ' ').trim();
  return normalized || fallback;
}
