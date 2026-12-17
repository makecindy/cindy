import type { TFunction } from 'i18next';
import { useCallback, useMemo } from 'react';

import { providerShareAgentDeviceId } from './providerShareFormat';
import { useProviderShareReceived } from './providerShareStore';
import { useReceivedShareNotes } from './receivedShareNotes';

interface ShareNameSource {
  shareId: string;
  providerLabel: string;
  owner: { displayName: string };
}

export function providerShareDisplayNames(
  shares: readonly ShareNameSource[],
  t: TFunction,
): Map<string, string> {
  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  for (const share of shares) {
    const base = t('providerShare.received.fromOwner', { name: share.owner.displayName });
    const key = `${share.owner.displayName}\n${share.providerLabel}`;
    const index = (seen.get(key) ?? 0) + 1;
    seen.set(key, index);
    names.set(share.shareId, index > 1 ? t('providerShare.picker.numbered', { name: base, index }) : base);
  }
  return names;
}

export function useProviderShareDisplayNames(shares: readonly ShareNameSource[], t: TFunction, readNotes = true) {
  const notes = useReceivedShareNotes(readNotes);
  return useMemo(() => {
    const names = providerShareDisplayNames(shares, t);
    for (const { shareId } of shares) {
      const note = notes.get(shareId);
      if (note) names.set(shareId, note);
    }
    return names;
  }, [shares, t, notes]);
}

export function useProviderShareOwnerNameOf(): (agentDeviceId: string | null | undefined) => string | null {
  const { received } = useProviderShareReceived();
  return useCallback(
    (agentDeviceId: string | null | undefined) => {
      if (!agentDeviceId) return null;
      return received.find((share) => providerShareAgentDeviceId(share.shareId) === agentDeviceId)?.owner.displayName
        ?? null;
    },
    [received],
  );
}

export function providerShareComputerName(t: TFunction, ownerName: string | null | undefined): string {
  const name = ownerName?.trim();
  return name
    ? t('providerGroup.member.shareComputer', { name })
    : t('providerGroup.member.shareComputerUnknown');
}
