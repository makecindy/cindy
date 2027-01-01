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
  const save = (until: (saved: number) => number) => {
    try {
      const saved = file.read().openUntil, openUntil = until(saved);
      if (saved !== openUntil || file.isUnreadable()) file.writePatch({ openUntil }, { repairMalformedFile: true });
    } catch (error) {
      options.log.warn('open share links could not be recorded', { error: String(error) });
    }
  };
  let opening = 0, openings = 0, checkedOpenings = 0, openedAt = 0;
  return {
    record(shares: readonly ProviderShareOwned[]): void {
      openedAt = 0;
      save(() => providerShareLinksOpenUntil(shares));
    },
    async open<T extends object>(work: () => Promise<T>): Promise<T> {
      opening++;
      openings++;
      try {
        const opened = await work();
        if ('expiresAt' in opened) save(saved => Math.max(saved, Date.parse(String(opened.expiresAt)) || 0));
        return opened;
      } finally {
        opening--;
        openedAt = performance.now();
      }
    },
    unconfirmedSince: (): number => opening ? Infinity : openedAt,
    checked(): void { checkedOpenings = openings; },
    openedSinceCheck: (): boolean => openings !== checkedOpenings,
    mayBeOpen: (now = Date.now()): boolean => file.read().openUntil > now || file.isUnreadable(),
  };
}
