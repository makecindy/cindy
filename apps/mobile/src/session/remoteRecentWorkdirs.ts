import { resolveProjectAliasForSessions, type ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';
import { workspacePathsEqual } from './workspaceSelection';
import type { RecentWorkspaceOption } from './newSession';

export const RECENT_WORKDIRS_LIST_CHANNEL = 'local-db:recent-workdirs:list';
export const RECENT_WORKDIRS_REMOVE_CHANNEL = 'local-db:recent-workdirs:remove';

export interface RemoteRecentWorkdirRow {
  path: string;
  lastUsedAt: string;
  exists?: boolean;
}

export interface MergedWorkspaceOption extends RecentWorkspaceOption {
  /** Whether the directory exists on the controlled computer (undefined when unknown). */
  exists?: boolean;
  /** True when this entry came from host recent_workdirs and can be removed remotely. */
  removable?: boolean;
}

type DeviceInvoke = <T = unknown>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

export function isRemoteRecentWorkdirRow(value: unknown): value is RemoteRecentWorkdirRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.path === 'string'
    && row.path.trim().length > 0
    && typeof row.lastUsedAt === 'string'
    && (row.exists === undefined || typeof row.exists === 'boolean')
  );
}

function directoryBasename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export type RemoteRecentWorkdirsResult =
  | { kind: 'ok'; rows: RemoteRecentWorkdirRow[] }
  | { kind: 'unsupported' }
  | { kind: 'error'; error: unknown };

export interface HostRecentWorkdirsState {
  deviceId: string;
  loaded: boolean;
  rows: RemoteRecentWorkdirRow[];
}

export const EMPTY_HOST_RECENT_WORKDIRS_STATE: HostRecentWorkdirsState = {
  deviceId: '',
  loaded: false,
  rows: [],
};

/**
 * Reconcile cached host recent-workdirs state with a probe result.
 * On `unsupported`, clears any previously loaded cache for the same device so
 * the picker downgrades cleanly to session-derived workspaces instead of
 * treating stale rows as authoritative or offering remote removal.
 */
export function applyRemoteRecentWorkdirsResult(
  prev: HostRecentWorkdirsState,
  deviceId: string,
  result: RemoteRecentWorkdirsResult,
): HostRecentWorkdirsState {
  if (result.kind === 'ok') {
    return { deviceId, loaded: true, rows: result.rows };
  }
  if (result.kind === 'unsupported') {
    return prev.deviceId === deviceId && (prev.loaded || prev.rows.length > 0)
      ? EMPTY_HOST_RECENT_WORKDIRS_STATE
      : prev;
  }
  return prev;
}

export async function loadRemoteRecentWorkdirs(
  invoke: DeviceInvoke,
  deviceId: string,
): Promise<RemoteRecentWorkdirsResult> {
  try {
    const raw = await invoke<unknown>(deviceId, RECENT_WORKDIRS_LIST_CHANNEL, []);
    if (!Array.isArray(raw) || !raw.every(isRemoteRecentWorkdirRow)) {
      return { kind: 'error', error: new Error('Invalid recent workdirs response') };
    }
    return { kind: 'ok', rows: raw };
  } catch (error) {
    if (isWorktreeChannelNotAllowedError(error)) {
      return { kind: 'unsupported' };
    }
    return { kind: 'error', error };
  }
}

export async function removeRemoteRecentWorkdir(
  invoke: DeviceInvoke,
  deviceId: string,
  path: string,
): Promise<{ ok: true } | { ok: false; unsupported?: boolean; error: unknown }> {
  try {
    await invoke(deviceId, RECENT_WORKDIRS_REMOVE_CHANNEL, [{ path }]);
    return { ok: true };
  } catch (error) {
    if (isWorktreeChannelNotAllowedError(error)) {
      return { ok: false, unsupported: true, error };
    }
    return { ok: false, error };
  }
}

/**
 * Merge session-derived workspaces with the controlled host's recent_workdirs table.
 * Preserves order from session activity first, then appends host recent directories
 * that have no active sessions yet (e.g. archived/empty projects), marking host-backed
 * rows as removable and propagating host `exists` status.
 */
export function mergeRecentWorkspaceOptions(input: {
  sessionWorkspaces: readonly RecentWorkspaceOption[];
  hostRecentWorkdirs: readonly RemoteRecentWorkdirRow[];
  /** True once the controlled host's `local-db:recent-workdirs:list` has loaded; entries removed from the host table are omitted instead of resurrected by session history. */
  hostAuthoritative?: boolean;
  deviceId: string;
  projectAliases?: ProjectAliasesByDevice;
  limit?: number;
}): MergedWorkspaceOption[] {
  const limit = input.limit ?? 12;
  const merged: MergedWorkspaceOption[] = [];

  for (const sessionWs of input.sessionWorkspaces) {
    const hostMatch = input.hostRecentWorkdirs.find((row) =>
      workspacePathsEqual(row.path, sessionWs.workingDir),
    );
    if (input.hostAuthoritative && !hostMatch) {
      continue;
    }
    merged.push({
      ...sessionWs,
      ...(hostMatch?.exists !== undefined ? { exists: hostMatch.exists } : {}),
      ...(hostMatch ? { removable: true } : {}),
    });
  }

  for (const row of input.hostRecentWorkdirs) {
    if (isTeammateProjectPath(row.path)) {
      continue;
    }
    if (merged.some((item) => workspacePathsEqual(item.workingDir, row.path))) {
      continue;
    }
    const aliasTitle = input.projectAliases
      ? resolveProjectAliasForSessions(
          [{ workingDir: row.path, deviceLinkDeviceId: input.deviceId }],
          input.projectAliases,
          input.deviceId,
        )
      : null;
    merged.push({
      workingDir: row.path,
      title: aliasTitle || directoryBasename(row.path),
      sessionCount: 0,
      lastActivityAt: row.lastUsedAt,
      ...(row.exists !== undefined ? { exists: row.exists } : {}),
      removable: true,
    });
  }

  return merged.slice(0, limit);
}
