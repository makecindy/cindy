export const COMPANION_CLOUD_SYNC_FIELD = 'cloudSync';
export const COMPANION_CLOUD_SYNC_SINCE_FIELD = 'cloudSyncSince';

export interface CompanionCloudSyncSetting {
  off: boolean;
  since?: number;
}

export function readCompanionCloudSync(config: Record<string, unknown> | null | undefined): CompanionCloudSyncSetting {
  const since = config?.[COMPANION_CLOUD_SYNC_SINCE_FIELD];
  return {
    off: config?.[COMPANION_CLOUD_SYNC_FIELD] === false,
    ...(typeof since === 'number' && Number.isFinite(since) && since > 0 ? { since } : {}),
  };
}

export function carryCompanionCloudSync(
  next: Record<string, unknown>,
  previous: Record<string, unknown>,
  change?: { enabled: boolean; at: number | undefined; restoreSince?: boolean },
): void {
  delete next[COMPANION_CLOUD_SYNC_FIELD];
  delete next[COMPANION_CLOUD_SYNC_SINCE_FIELD];
  const saved = readCompanionCloudSync(previous);
  const off = change ? !change.enabled : saved.off;
  const since = change?.enabled || change?.restoreSince ? change.at : saved.since;
  if (off) next[COMPANION_CLOUD_SYNC_FIELD] = false;
  if (since !== undefined) next[COMPANION_CLOUD_SYNC_SINCE_FIELD] = since;
}
