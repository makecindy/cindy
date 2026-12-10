import { deviceLinkProjectKey, projectKeyComparisonKey, type ProjectKeyComparisonScope } from '../../../shared/projectKeys';

export interface RecentWorkdirRow {
  path: string;
  lastUsedAt: string;
  exists?: boolean;
  hidden?: boolean;
  knownAgentKinds?: readonly string[];
}

export type RemoteProjectCatalogs = ReadonlyMap<string, readonly RecentWorkdirRow[]>;

export function keepUnavailableOrHiddenRemoteKeys(
  active: readonly string[],
  saved: readonly string[],
  localPlatform: ProjectKeyComparisonScope,
  catalogs?: RemoteProjectCatalogs,
  remoteOnly = false,
): readonly string[] {
  if (!catalogs) return active;
  const hidden = new Set([...catalogs].flatMap(([deviceId, rows]) => rows
    .filter(row => row.hidden === true && row.exists !== false)
    .map(row => projectKeyComparisonKey(deviceLinkProjectKey(deviceId, row.path), localPlatform))));
  return [...active, ...saved.filter(key => {
    const encodedDeviceId = /^device:([^:]+):/.exec(key)?.[1];
    if (!encodedDeviceId) return remoteOnly;
    try {
      return !catalogs.has(decodeURIComponent(encodedDeviceId))
        || hidden.has(projectKeyComparisonKey(key, localPlatform));
    } catch {
      return false;
    }
  })];
}

function isRecentWorkdirRow(value: unknown): value is RecentWorkdirRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.path === 'string' &&
    row.path.length > 0 &&
    typeof row.lastUsedAt === 'string' &&
    (row.exists === undefined || typeof row.exists === 'boolean') &&
    (row.hidden === undefined || typeof row.hidden === 'boolean') &&
    (row.knownAgentKinds === undefined || (Array.isArray(row.knownAgentKinds) &&
      row.knownAgentKinds.every(kind => typeof kind === 'string')))
  );
}

export async function readDeviceLinkRecentWorkdirs(deviceId: string): Promise<RecentWorkdirRow[]> {
  const rows: unknown = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:recent-workdirs:list', []);
  if (!Array.isArray(rows) || !rows.every(isRecentWorkdirRow)) {
    throw new Error('Invalid recent workdirs response');
  }
  return rows;
}
