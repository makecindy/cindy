export interface RecentWorkdirRow {
  path: string;
  lastUsedAt: string;
  exists?: boolean;
  hidden?: boolean;
  knownAgentKinds?: readonly string[];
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
