import type { AgentNetSharingRoute } from './agentNetSharing.js';

export interface ProviderShareSourceList {
  readonly source: string;
  readonly key: string;
}

type SourceRoute = Pick<AgentNetSharingRoute, 'v' | 'networkId' | 'rootPublicKey' | 'region'>;

export function providerShareSource(route: SourceRoute | null, region: string): string {
  if (!route) return JSON.stringify(['legacy', region]);
  return JSON.stringify([route.v, route.networkId, route.rootPublicKey, ...(route.networkId.startsWith('private:') ? [] : [route.region])]);
}

export function shareSourceConfirmed(lists: readonly ProviderShareSourceList[], source: string, confirmed: (key: string) => boolean): boolean {
  const own = lists.filter(list => list.source === source);
  return own.length > 0 && own.every(list => confirmed(list.key));
}
