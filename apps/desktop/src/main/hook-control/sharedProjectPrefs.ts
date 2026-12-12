import type { HookPrefsPatch, HookWorkspacePrefs } from '../../shared/hookControlIpc.js';
import {
  SHARED_PREFS_CHANNEL,
  SHARED_PREF_EDITED,
  getSharedPrefOrigin,
  getWorkspacePref,
  isLegacyGlobalDefaultsCleared,
  isSharedPrefsAdopted,
  isWorkspacePrefsMigrated,
  listReleasedProjectNames,
  listWorkspacePrefs,
  markLegacyGlobalDefaultsCleared,
  markSharedPrefsAdopted,
  setSharedPrefOrigin,
  setWorkspacePref,
  setWorkspacePrefsBatch,
  type HookPrefsChannel,
} from './workspacePrefsStore.js';
import {
  getWorkspaceProviderRoute,
  listWorkspaceProviderSources,
  setWorkspaceProviderSource,
} from './workspaceProviderSourceStore.js';

export const OFFICIAL_PREFS_CHANNELS: readonly HookPrefsChannel[] = ['feishu', 'telegram', 'slack', 'x'];

const FIELDS = ['agentKind', 'model', 'effort', 'permissionMode'] as const;

const PERMISSION_ORDER = ['ask', 'default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions'];

function permissionRank(mode: string): number {
  const index = PERMISSION_ORDER.indexOf(mode);
  return index === -1 ? -1 : index;
}

export function stricterPermission(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return permissionRank(b) < permissionRank(a) ? b : a;
}

function isBlank(row: HookWorkspacePrefs): boolean {
  return FIELDS.every((field) => row[field] === null);
}

function sameValues(a: HookWorkspacePrefs, b: HookWorkspacePrefs): boolean {
  return FIELDS.every((field) => a[field] === b[field]);
}

export function getSharedProjectPref(workspace: string): HookWorkspacePrefs {
  return getWorkspacePref(SHARED_PREFS_CHANNEL, null, workspace);
}

export function listSharedProjectPrefs(): HookWorkspacePrefs[] {
  return listWorkspacePrefs(SHARED_PREFS_CHANNEL).filter((row) => !isBlank(row));
}

export function setSharedProjectPref(workspace: string, patch: HookPrefsPatch): void {
  setWorkspacePref(SHARED_PREFS_CHANNEL, null, workspace, patch);
}

function channelRank(channel: HookPrefsChannel): number {
  return OFFICIAL_PREFS_CHANNELS.indexOf(channel);
}

function sharedOwnerRank(workspace: string): number {
  const origin = getSharedPrefOrigin(workspace);
  if (origin === SHARED_PREF_EDITED) return -1;
  const configured =
    !isBlank(getSharedProjectPref(workspace)) ||
    getWorkspaceProviderRoute(SHARED_PREFS_CHANNEL, null, workspace) !== null;
  if (!configured) return Number.POSITIVE_INFINITY;
  return origin === null ? -1 : channelRank(origin);
}

export function adoptChannelPrefs(channel: HookPrefsChannel): boolean {
  if (isSharedPrefsAdopted(channel)) return false;
  const rows = listWorkspacePrefs(channel).filter((row) => !isBlank(row));
  const sources = listWorkspaceProviderSources().filter((entry) => entry.channel === channel);
  rows.sort((a, b) => Number((a.teamId ?? null) !== null) - Number((b.teamId ?? null) !== null));
  sources.sort((a, b) => Number(a.teamId !== null) - Number(b.teamId !== null));
  const workspaces = new Set([...rows.map((row) => row.workspace), ...sources.map((entry) => entry.workspace)]);
  const released = new Set(listReleasedProjectNames());
  for (const workspace of workspaces) {
    if (released.has(workspace)) continue;
    const projectRows = rows.filter((row) => row.workspace === workspace);
    const row = projectRows[0];
    const route =
      row !== undefined
        ? getWorkspaceProviderRoute(channel, row.teamId ?? null, workspace)
        : (sources.find((entry) => entry.workspace === workspace) ?? null);
    const permissionMode = projectRows.reduce<string | null>(
      (strictest, entry) => stricterPermission(strictest, entry.permissionMode),
      null,
    );
    if (channelRank(channel) >= sharedOwnerRank(workspace)) {
      tightenSharedPermission(workspace, permissionMode);
      continue;
    }
    const shared = getSharedProjectPref(workspace);
    setSharedProjectPref(workspace, {
      agentKind: row?.agentKind ?? null,
      model: row?.model ?? null,
      effort: row?.effort ?? null,
      permissionMode: stricterPermission(shared.permissionMode, permissionMode),
    });
    if (route !== null || getWorkspaceProviderRoute(SHARED_PREFS_CHANNEL, null, workspace) !== null) {
      setWorkspaceProviderSource(
        SHARED_PREFS_CHANNEL,
        null,
        workspace,
        route?.providerId ?? null,
        route?.agentDeviceId ?? null,
        route?.modelGroup ?? null,
      );
    }
    setSharedPrefOrigin(workspace, channel);
  }
  markSharedPrefsAdopted(channel);
  return true;
}

function tightenSharedPermission(workspace: string, permissionMode: string | null): void {
  const shared = getSharedProjectPref(workspace);
  const next = stricterPermission(shared.permissionMode, permissionMode);
  if (next === shared.permissionMode) return;
  const origin = getSharedPrefOrigin(workspace);
  setSharedProjectPref(workspace, { permissionMode: next });
  setSharedPrefOrigin(workspace, origin);
}

export function adoptReadyChannels(): HookPrefsChannel[] {
  const adopted: HookPrefsChannel[] = [];
  for (const channel of OFFICIAL_PREFS_CHANNELS) {
    if (isWorkspacePrefsMigrated(channel) && adoptChannelPrefs(channel)) adopted.push(channel);
  }
  return adopted;
}

export function settleSharedProjectPrefs(
  channel: HookPrefsChannel,
  snapshot: { before: HookWorkspacePrefs[]; server: HookWorkspacePrefs[] } | null,
): boolean {
  if (!isSharedPrefsAdopted(channel)) return adoptReadyChannels().length > 0;
  if (!snapshot) return false;
  const rows = rowsAfterServerSnapshot(listWorkspacePrefs(channel), snapshot.server);
  return absorbChannelChange(snapshot.before, rows).length > 0;
}

export function projectSharedOntoChannel(
  channel: HookPrefsChannel,
  teamIds: ReadonlyArray<string | null>,
): boolean {
  const shared = listSharedProjectPrefs();
  const channelRows = listWorkspacePrefs(channel);
  const currentByKey = new Map<string, HookWorkspacePrefs>();
  const rowKey = (teamId: string | null, workspace: string): string => JSON.stringify([teamId, workspace]);
  for (const row of channelRows) {
    const key = rowKey(row.teamId ?? null, row.workspace);
    if (!currentByKey.has(key)) currentByKey.set(key, row);
  }
  const updates: Array<{ teamId: string | null; workspace: string; patch: HookPrefsPatch }> = [];
  const write = (
    teamId: string | null,
    workspace: string,
    patch: Pick<HookWorkspacePrefs, (typeof FIELDS)[number]>,
  ): void => {
    updates.push({ teamId, workspace, patch });
    currentByKey.set(rowKey(teamId, workspace), { teamId, workspace, ...patch });
  };
  const sharedNames = new Set(shared.map((row) => row.workspace));
  for (const row of channelRows) {
    if (sharedNames.has(row.workspace) || isBlank(row)) continue;
    write(row.teamId ?? null, row.workspace, {
      agentKind: null,
      model: null,
      effort: null,
      permissionMode: null,
    });
  }
  for (const teamId of teamIds) {
    for (const row of shared) {
      const current = currentByKey.get(rowKey(teamId, row.workspace));
      if (current !== undefined && sameValues(current, row)) continue;
      write(teamId, row.workspace, {
        agentKind: row.agentKind,
        model: row.model,
        effort: row.effort,
        permissionMode: row.permissionMode,
      });
    }
  }
  return setWorkspacePrefsBatch(channel, updates);
}

function keyOf(row: HookWorkspacePrefs): string {
  return `${row.teamId ?? ''}::${row.workspace}`;
}

export function rowsAfterServerSnapshot(
  stored: readonly HookWorkspacePrefs[],
  serverRows: readonly HookWorkspacePrefs[],
): HookWorkspacePrefs[] {
  const storedKeys = new Set(stored.map(keyOf));
  return [...stored, ...serverRows.filter((row) => isBlank(row) && !storedKeys.has(keyOf(row)))];
}

export function absorbChannelChange(
  before: readonly HookWorkspacePrefs[],
  after: readonly HookWorkspacePrefs[],
): string[] {
  const beforeByKey = new Map(before.map((row) => [keyOf(row), row] as const));
  const touched = new Set<string>();
  for (const next of after) {
    const previous = beforeByKey.get(keyOf(next));
    const shared = getSharedProjectPref(next.workspace);
    const patch: HookPrefsPatch = {};
    for (const field of FIELDS) {
      const from = previous?.[field] ?? null;
      const to = next[field];
      if (from !== to && to !== shared[field]) patch[field] = to;
    }
    if (Object.keys(patch).length === 0) continue;
    setSharedProjectPref(next.workspace, patch);
    if (
      (patch.agentKind !== undefined || patch.model !== undefined) &&
      getWorkspaceProviderRoute(SHARED_PREFS_CHANNEL, null, next.workspace) !== null
    ) {
      setWorkspaceProviderSource(SHARED_PREFS_CHANNEL, null, next.workspace, null);
    }
    touched.add(next.workspace);
  }
  return [...touched];
}

export function clearLegacyGlobalDefaultsOnce(deps: {
  isCustomized: () => boolean;
  reset: () => void;
}): boolean {
  if (isLegacyGlobalDefaultsCleared()) return false;
  const customized = deps.isCustomized();
  if (customized) deps.reset();
  markLegacyGlobalDefaultsCleared();
  return customized;
}
