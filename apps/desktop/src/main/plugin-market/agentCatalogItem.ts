import type { PluginMarketItem } from '../../shared/pluginMarket.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';

export function catalogItem(item: PluginMarketItem, installed: { exists: boolean; errorCode: string | null }) {
  return {
    plugin_id: item.pluginId, ghost_id: item.ghostId, ...deliveryNamespaceFields(item), release_id: item.releaseId,
    name: item.name, description: item.description, author: item.author,
    version: item.version, scope: item.scope,
    source: item.sourceType, marketplace: item.sourceMarketName,
    install_state: item.installState,
    installed: installed.exists,
    availability: installed.exists ? installed.errorCode ?? 'available' : 'not-installed',
  };
}
