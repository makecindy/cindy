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

export function pluginUpdateAttentionHoldKey(
  hold: PluginUpdateAttentionHold,
): string {
  return [hold.source, hold.pluginId, hold.releaseKey, hold.contentKey].join('\u0000');
}

function holdPluginIdentityKey(
  hold: Pick<PluginUpdateAttentionHold, 'source' | 'pluginId'>,
): string {
  return [hold.source, hold.pluginId].join('\u0000');
}

function storedHoldPluginIdentityKey(entry: string): string | null {
  const parts = entry.split('\u0000');
  if (parts.length < 4) return null;
  return [parts[0], parts[1]].join('\u0000');
}

export function pluginUpdateAttentionBatchKey(
  holds: readonly PluginUpdateAttentionHold[],
): string {
  return holds
    .map(pluginUpdateAttentionHoldKey)
    .sort()
    .join('\n');
}

export function mergeIgnoredPluginUpdateAttentionBatch(
  previousBatchKey: string | null,
  holds: readonly PluginUpdateAttentionHold[],
): string {
  if (holds.length === 0) return '';
  const incomingPlugins = new Set(holds.map(holdPluginIdentityKey));
  const keys = new Set<string>();
  if (previousBatchKey) {
    for (const entry of previousBatchKey.split('\n')) {
      if (!entry) continue;
      const pluginKey = storedHoldPluginIdentityKey(entry);
      if (pluginKey !== null && incomingPlugins.has(pluginKey)) continue;
      keys.add(entry);
    }
  }
  for (const hold of holds) {
    keys.add(pluginUpdateAttentionHoldKey(hold));
  }
  return [...keys].sort().join('\n');
}

export function ignoredUpdateAttentionStorageKey(
  mode: 'signed-out' | 'local' | 'cloud',
  dataOwnerId: string | null,
): string {
  return `cindy.pluginUpdates.ignoredAttention.${mode}.${dataOwnerId ?? 'anonymous'}`;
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
  ignoredBatchKey: string | null;
  sameOwner: boolean;
  secondaryOrSidebarWindow: boolean;
}): boolean {
  if (!input.sameOwner || input.secondaryOrSidebarWindow) return false;
  if (input.holds.length === 0) return false;
  if (!input.ignoredBatchKey) return true;
  const ignoredKeys = new Set(input.ignoredBatchKey.split('\n').filter(Boolean));
  return input.holds.some((hold) => !ignoredKeys.has(pluginUpdateAttentionHoldKey(hold)));
}
