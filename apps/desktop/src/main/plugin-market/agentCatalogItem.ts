import type { PluginMarketItem } from '../../shared/pluginMarket.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';

export function catalogItem(item: PluginMarketItem, installed: {
  exists: boolean; errorCode: string | null; ghost?: Pick<InstalledGhost, 'enabled' | 'manifest' | 'namespace'>;
}) {
  const enabled = installed.exists ? installed.ghost?.enabled ?? item.enabled : null;
  const installedGhost = installed.ghost?.manifest.id !== item.ghostId ? installed.ghost : undefined;
  return {
    plugin_id: item.pluginId, ghost_id: item.ghostId, ...deliveryNamespaceFields(item), release_id: item.releaseId,
    name: item.name, description: item.description, author: item.author,
    version: item.version, scope: item.scope,
    publisher_kind: item.publisherKind ?? null,
    ...(item.organizationAdopted === true ? { organization_adopted: true } : {}),
    ...(item.marketCategory ? { market_category: item.marketCategory } : {}),
    ...(item.whenToUse ? { when_to_use: item.whenToUse } : {}),
    source: item.sourceType, marketplace: item.sourceMarketName,
    install_state: item.installState,
    installed: installed.exists,
    ...(installedGhost ? {
      installed_ghost_id: installedGhost.manifest.id,
      ...(installedGhost.namespace !== undefined ? { installed_namespace: installedGhost.namespace } : {}),
    } : {}),
    enabled,
    availability: installed.exists ? installed.errorCode ?? (enabled === false ? 'disabled' : 'available') : 'not-installed',
  };
}
