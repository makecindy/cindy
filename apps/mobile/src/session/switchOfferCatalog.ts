import type { ProviderView } from '@cindy/model-providers/registry';
import type { HostModelGroupSwitchOffer } from './hostModelGroups';
import { restoredRemoteAgentUnusable, type RemoteAgentCatalog } from './remoteAgentCatalogs';

const NO_PROVIDERS: readonly ProviderView[] = [];

export interface LiveSwitchOffer {
  scope: string;
  offer: HostModelGroupSwitchOffer | null;
  catalogs: readonly RemoteAgentCatalog[];
  revokedDeviceIds: ReadonlySet<string>;
}

export function switchOfferStillCurrent(
  offer: HostModelGroupSwitchOffer,
  scope: string,
  live: LiveSwitchOffer,
): boolean {
  const deviceId = offer.agentDeviceId;
  if (live.scope !== scope || JSON.stringify(live.offer) !== JSON.stringify(offer)) return false;
  return !deviceId || !live.revokedDeviceIds.has(deviceId);
}

export function switchOfferCatalogProviders(
  offer: HostModelGroupSwitchOffer,
  scope: string,
  live: LiveSwitchOffer,
): readonly ProviderView[] {
  const deviceId = offer.agentDeviceId;
  if (!deviceId || offer.agentKind === 'acp' || !switchOfferStillCurrent(offer, scope, live)) return NO_PROVIDERS;
  const catalog = live.catalogs.find((item) => item.deviceId === deviceId);
  if (catalog?.status !== 'ready' || restoredRemoteAgentUnusable({
    pick: {
      deviceId,
      agentKind: offer.agentKind === 'cc' ? 'claude-code' : offer.agentKind,
      model: offer.model,
      providerId: offer.providerId,
      effort: offer.effort ?? '',
      fastMode: offer.fastMode ?? false,
    },
    catalog,
    settled: true,
  })) return NO_PROVIDERS;
  return catalog.providers;
}
