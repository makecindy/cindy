import type { ProviderShareOwned } from '@cindy/device-link';

import { isOpenProviderShare } from './providerShareDeletionCleanupCore.js';

export type ProviderShareActivity = 'sharing' | 'unknown' | 'none';

export interface ProviderShareActivityInput {
  shares: readonly ProviderShareOwned[];
  complete: boolean;
  withdrawn(share: ProviderShareOwned): boolean;
  recorded: boolean;
  now?: number;
}

export function providerShareActivity({ shares, complete, withdrawn, recorded, now = Date.now() }: ProviderShareActivityInput): ProviderShareActivity {
  const live = (item: { expiresAt: string }) => !(Date.parse(item.expiresAt) <= now);
  if (shares.some(share => isOpenProviderShare({
    ...share, links: share.links?.filter(live), requests: share.requests.filter(live),
  }) && !withdrawn(share))) return 'sharing';
  return complete || !recorded ? 'none' : 'unknown';
}

export function providerShareLinksOpenUntil(shares: readonly ProviderShareOwned[]): number {
  return Math.max(0, ...shares.flatMap(share => [...share.links ?? [], ...share.requests])
    .map(item => Date.parse(item.expiresAt)).filter(Number.isFinite));
}
