import { deliveryNamespaceFields } from '../../../../shared/pluginIdentity';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import type { GithubReleaseUpdate } from './githubReleaseUpdates';

export type NamedGithubReleaseUpdate = GithubReleaseUpdate & { name: string };

export function githubUpdateKey(instanceId: string): string {
  return `github:${instanceId}`;
}

export type UpdateAllRowStatus =
  | 'pending'
  | 'installing'
  | 'done'
  | 'skipped'
  | 'failed';

export interface UpdateAllRow {
  pluginId: string;
  ghostId: string;
  namespace?: string | null;
  sourceType?: PluginMarketItem['sourceType'];
  scope?: PluginMarketItem['scope'];
  name: string;
  fromVersion: string;
  toVersion: string;
  status: UpdateAllRowStatus;
  errorText?: string;
  source?: 'github';
  instanceId?: string;
  assetId?: number;
}

export function isUpdateWaiting(item: PluginMarketItem | null | undefined): boolean {
  return !!item?.pendingUpdateVersion || item?.updateScheduled === true;
}

export function buildUpdateAllRows(
  marketItems: readonly PluginMarketItem[],
  installedVersionByPluginId: ReadonlyMap<string, string>,
  githubUpdates: readonly NamedGithubReleaseUpdate[] = [],
): UpdateAllRow[] {
  const marketRows = marketItems
    .filter((item) => item.installState === 'update-available' && !isUpdateWaiting(item))
    .map((item) => ({
      pluginId: item.pluginId,
      ghostId: item.ghostId,
      ...deliveryNamespaceFields(item),
      sourceType: item.sourceType,
      scope: item.scope,
      name: item.name,
      fromVersion: installedVersionByPluginId.get(item.pluginId) ?? '',
      toVersion: item.version,
      status: 'pending' as const,
    }));
  const githubRows = githubUpdates.map((update) => ({
    pluginId: githubUpdateKey(update.instanceId),
    ghostId: update.ghostId,
    name: update.name,
    fromVersion: update.fromVersion,
    toVersion: update.version,
    status: 'pending' as const,
    source: 'github' as const,
    instanceId: update.instanceId,
    assetId: update.assetId,
  }));
  return [...marketRows, ...githubRows];
}

export function updateRow(
  rows: readonly UpdateAllRow[],
  pluginId: string,
  patch: Partial<UpdateAllRow>,
): UpdateAllRow[] {
  return rows.map((row) => (row.pluginId === pluginId ? { ...row, ...patch } : row));
}

export function isBatchSettled(rows: readonly UpdateAllRow[]): boolean {
  return rows.every((row) => row.status !== 'pending' && row.status !== 'installing');
}

export function isBatchFinished(rows: readonly UpdateAllRow[]): boolean {
  return isBatchSettled(rows);
}

export function batchSummary(rows: readonly UpdateAllRow[]): {
  done: number;
  skipped: number;
  failed: number;
} {
  let done = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    if (row.status === 'done') done += 1;
    else if (row.status === 'skipped') skipped += 1;
    else if (row.status === 'failed') failed += 1;
  }
  return { done, skipped, failed };
}

export function ignoredRoundStorageKey(
  mode: 'signed-out' | 'local' | 'cloud',
  dataOwnerId: string | null,
): string {
  return `cindy.pluginUpdates.ignoredRound.${mode}.${dataOwnerId ?? 'anonymous'}`;
}

export function updateRoundKey(
  marketItems: readonly PluginMarketItem[],
  githubUpdates: readonly Pick<GithubReleaseUpdate, 'instanceId' | 'version'>[] = [],
): string {
  return [
    ...marketItems
      .filter((item) => item.installState === 'update-available' && !isUpdateWaiting(item))
      .map((item) => `${item.pluginId}@${item.version}`),
    ...githubUpdates.map((update) => `${githubUpdateKey(update.instanceId)}@${update.version}`),
  ]
    .sort()
    .join('|');
}
