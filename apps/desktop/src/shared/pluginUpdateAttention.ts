export interface PluginUpdateAttentionHold {
  source: 'server' | 'custom';
  pluginId: string;
  releaseKey: string;
  contentKey: string;
  busy?: boolean;
  sourceUnavailable?: boolean;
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

export function pluginUpdateAttentionHoldKey(
  hold: PluginUpdateAttentionHold,
): string {
  return [hold.source, hold.pluginId, hold.releaseKey, hold.contentKey].join('\u0000');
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
  const keys = new Set(previousBatchKey?.split('\n').filter(Boolean));
  for (const hold of holds) keys.add(pluginUpdateAttentionHoldKey(hold));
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
  const ignoredKeys = new Set(input.ignoredBatchKey?.split('\n'));
  return input.holds.some((hold) => !hold.busy
    && !hold.sourceUnavailable
    && !ignoredKeys.has(pluginUpdateAttentionHoldKey(hold)));
}
