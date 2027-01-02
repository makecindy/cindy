import type { ProviderShareOwned } from '@cindy/device-link';

import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

interface OpenLinks { openUntil: number }
export type ProviderShareOpenLinksOptions = Pick<Parameters<typeof createOverrideSettingsFile<OpenLinks>>[0], 'filePath' | 'scopeKey' | 'log'>
  & { ownerKey(): string };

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
  const owners = new Map<string, { opening: number; openings: number; checkedOpenings: number; openedAt: number }>();
  const openingsOf = (owner = options.ownerKey()) => {
    const known = owners.get(owner) ?? { opening: 0, openings: 0, checkedOpenings: 0, openedAt: 0 };
    owners.set(owner, known);
    return known;
  };
  return {
    record(shares: readonly ProviderShareOwned[]): void {
      openingsOf().openedAt = 0;
      save(() => providerShareLinksOpenUntil(shares));
    },
    async open<T extends object>(work: () => Promise<T>): Promise<T> {
      const owner = options.ownerKey(), own = openingsOf(owner);
      own.opening++;
      own.openings++;
      try {
        const opened = await work();
        if ('expiresAt' in opened && options.ownerKey() === owner) save(saved => Math.max(saved, Date.parse(String(opened.expiresAt)) || 0));
        return opened;
      } finally {
        own.opening--;
        own.openedAt = performance.now();
      }
    },
    unconfirmedSince(): number {
      const own = openingsOf();
      return own.opening ? Infinity : own.openedAt;
    },
    checked(): void {
      const own = openingsOf();
      own.checkedOpenings = own.openings;
    },
    openedSinceCheck(): boolean {
      const own = openingsOf();
      return own.openings !== own.checkedOpenings;
    },
    mayBeOpen: (now = Date.now()): boolean => file.read().openUntil > now || file.isUnreadable(),
  };
}
