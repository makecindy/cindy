import type { ProviderShareOwned } from '@cindy/device-link';

import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

interface OpenLinks { openUntil: number }
export type ProviderShareOpenLinksOptions = Pick<Parameters<typeof createOverrideSettingsFile<OpenLinks>>[0], 'filePath' | 'scopeKey' | 'log'>;

export function providerShareLinksOpenUntil(shares: readonly ProviderShareOwned[]): number {
  return Math.max(0, ...shares.flatMap(share => [...share.links ?? [], ...share.requests])
    .map(item => Date.parse(item.expiresAt)).filter(Number.isFinite));
}

export function createProviderShareOpenLinks(options: ProviderShareOpenLinksOptions) {
  const file = createOverrideSettingsFile<OpenLinks>({
    ...options,
    defaults: { openUntil: 0 },
    normalize: raw => {
      const openUntil = (raw as { openUntil?: unknown } | null)?.openUntil;
      return { openUntil: typeof openUntil === 'number' && Number.isFinite(openUntil) ? openUntil : 0 };
    },
    label: 'provider-share-open-links',
    maxBytes: 1024,
    preserveUnreadableFile: 'until-write',
  });
  return {
    record(shares: readonly ProviderShareOwned[]): void {
      const openUntil = providerShareLinksOpenUntil(shares);
      if (file.read().openUntil !== openUntil || file.isUnreadable()) file.writePatch({ openUntil });
    },
    mayBeOpen: (now = Date.now()): boolean => file.read().openUntil > now || file.isUnreadable(),
  };
}
