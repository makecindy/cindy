import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { findReceivedShare } from '../device-link/providerShareGuest.js';
import { readRemoteVisibleProviders } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { resolveRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.js';

export async function sharedTerra(
  source: CatalogModelPinRoute | undefined,
  current: () => boolean,
  tracking = false,
): Promise<{ route: CatalogModelPinRoute; effort?: 'low' } | undefined> {
  const device = source?.agentDeviceId;
  const shareId = providerShareIdOfAgentDeviceId(device);
  if (!device || !shareId || !source || source.agentKind !== 'codex' || (!tracking && source.model === 'gpt-6.1-terra'))
    return;
  const verify = () => {
    if (!current()) throw Error('SESSION_CHANGED');
    const share = findReceivedShare(shareId);
    if (!share?.hostOnline || share.status !== 'active' || share.providerId !== source.providerId)
      throw Error('INVALID_MODEL_ROUTE');
  };
  try {
    verify();
    const catalog = await readRemoteVisibleProviders(device, { live: true, preSend: verify });
    verify();
    if (catalog.stale) return;
    const terra = { ...source, model: 'gpt-6.1-terra' };
    if (source.model !== terra.model) {
      const resolved = resolveRemoteProviderRoute({ ...source, agentDeviceId: device }, catalog);
      if (resolved.model.id !== source.model || resolved.provider.id !== source.providerId) return;
    }
    const resolved = resolveRemoteProviderRoute({ ...terra, agentDeviceId: device }, catalog);
    if (resolved.model.id !== terra.model || resolved.provider.id !== source.providerId) return;
    return { route: terra, ...(tracking && resolved.model.efforts?.includes('low') ? { effort: 'low' as const } : {}) };
  } catch {
    return;
  }
}
