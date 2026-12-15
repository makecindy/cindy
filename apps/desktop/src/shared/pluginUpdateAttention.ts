export interface PluginUpdateAttentionHold {
  source: 'server' | 'custom';
  pluginId: string;
  releaseKey: string;
  contentKey: string;
}

export function automaticUpdateRequiresConsent(
  held: { releaseKey: string; contentKey: string } | undefined,
  releaseId: string,
  contentKey: string | undefined,
): boolean {
  return held !== undefined
    && contentKey !== undefined
    && held.releaseKey === releaseId
    && held.contentKey === contentKey;
}

export function visibleAttentionHolds(
  holds: readonly PluginUpdateAttentionHold[],
  unavailable: { server: boolean; customSourceNames: readonly string[] },
): PluginUpdateAttentionHold[] {
  const names = new Set(unavailable.customSourceNames);
  return holds.filter((hold) => {
    if (hold.source === 'server') return !unavailable.server;
    const market = hold.pluginId.startsWith('custom:')
      ? decodeURIComponent(hold.pluginId.slice('custom:'.length).split('/')[0] ?? '')
      : '';
    return market === '' || !names.has(market);
  });
}

export function pluginUpdateAttentionBatchKey(
  holds: readonly PluginUpdateAttentionHold[],
): string {
  return holds
    .map((hold) => [hold.source, hold.pluginId, hold.releaseKey, hold.contentKey].join('\u0000'))
    .sort()
    .join('\n');
}

export function dropMismatchedConsentHold(
  holds: Map<string, { releaseKey: string; contentKey: string }>,
  retryKey: string,
  releaseKey: string,
  contentKey: string,
  notify: () => void,
): boolean {
  const held = holds.get(retryKey);
  if (held === undefined) return false;
  if (held.releaseKey === releaseKey && held.contentKey === contentKey) return true;
  holds.delete(retryKey);
  notify();
  return false;
}

export function shouldShowPluginUpdateAttention(input: {
  holds: readonly PluginUpdateAttentionHold[];
  dismissedBatchKey: string | null;
  sameOwner: boolean;
  installedTab: boolean;
  secondaryOrSidebarWindow: boolean;
}): boolean {
  if (!input.sameOwner || input.installedTab || input.secondaryOrSidebarWindow) return false;
  if (input.holds.length === 0) return false;
  return pluginUpdateAttentionBatchKey(input.holds) !== input.dismissedBatchKey;
}
