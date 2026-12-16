import { createHash } from 'node:crypto';
import type { HookPrefsPatch, HookWorkspacePrefs } from '../../shared/hookControlIpc.js';
import { OverrideSettingsError, type OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';
import {
  SHARED_PREFS_CHANNEL,
  SHARED_PREF_EDITED,
  applyWorkspacePrefPatchInStore,
  applyWorkspacePrefsBatchInStore,
  getHostWorkspacePrefsStore,
  getSharedPrefOrigin,
  getWorkspacePref,
  getWorkspacePrefFromStore,
  isLegacyGlobalDefaultsCleared,
  isSharedPrefsAdopted,
  isWorkspacePrefsMigrated,
  listReleasedProjectNames,
  listWorkspacePrefs,
  listWorkspacePrefsFromStore,
  markLegacyGlobalDefaultsCleared,
  markSharedPrefsAdopted,
  markSharedPrefsAdoptedInStore,
  setSharedPrefOrigin,
  setWorkspacePref,
  setWorkspacePrefsBatch,
  withSharedPrefOriginInStore,
  type HookPrefsChannel,
  type WorkspacePrefsStoreFile,
} from './workspacePrefsStore.js';
import {
  applyWorkspaceProviderSourceEntry,
  findWorkspaceProviderRoute,
  getHostWorkspaceProviderSourceStore,
  getWorkspaceProviderRoute,
  listWorkspaceProviderSources,
  setWorkspaceProviderSource,
  type WorkspaceProviderSourceEntry,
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

function computeSharedChannelProjectionUpdates(
  store: WorkspacePrefsStoreFile,
  channel: HookPrefsChannel,
  teamIds: ReadonlyArray<string | null>,
): Array<{ teamId: string | null; workspace: string; patch: HookPrefsPatch }> {
  const shared = listWorkspacePrefsFromStore(store, SHARED_PREFS_CHANNEL).filter((row) => !isBlank(row));
  const channelRows = listWorkspacePrefsFromStore(store, channel);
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
  return updates;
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

function sharedOwnerRankInStore(
  store: WorkspacePrefsStoreFile,
  entries: readonly WorkspaceProviderSourceEntry[],
  workspace: string,
): number {
  const origin = store.sharedOrigin?.[workspace] ?? null;
  if (origin === SHARED_PREF_EDITED) return -1;
  const configured =
    !isBlank(getWorkspacePrefFromStore(store, SHARED_PREFS_CHANNEL, null, workspace)) ||
    findWorkspaceProviderRoute(entries, SHARED_PREFS_CHANNEL, null, workspace) !== null;
  if (!configured) return Number.POSITIVE_INFINITY;
  return origin === null ? -1 : channelRank(origin);
}

function tightenSharedPermissionInStore(
  store: WorkspacePrefsStoreFile,
  workspace: string,
  permissionMode: string | null,
): WorkspacePrefsStoreFile {
  const shared = getWorkspacePrefFromStore(store, SHARED_PREFS_CHANNEL, null, workspace);
  const next = stricterPermission(shared.permissionMode, permissionMode);
  if (next === shared.permissionMode) return store;
  const origin = store.sharedOrigin?.[workspace] ?? null;
  const updated = applyWorkspacePrefPatchInStore(store, SHARED_PREFS_CHANNEL, null, workspace, { permissionMode: next }).store;
  return withSharedPrefOriginInStore(updated, workspace, origin);
}

function projectionProof(channel: HookPrefsChannel, row: WorkspaceProviderSourceEntry) {
  return createHash('sha256').update(JSON.stringify([
    channel, row.workspace, row.providerId, row.agentDeviceId ?? null, row.modelGroup ?? null,
  ])).digest('hex');
}

function computeAdoptReadyChannels(
  initialPrefs: WorkspacePrefsStoreFile,
  initialSources: readonly WorkspaceProviderSourceEntry[],
): {
  adopted: HookPrefsChannel[];
  prefs: WorkspacePrefsStoreFile;
  sources: WorkspaceProviderSourceEntry[];
  sourcesChanged: boolean;
} {
  let store = initialPrefs;
  const pending = OFFICIAL_PREFS_CHANNELS.filter(
    channel => store.migrated[channel] && !store.sharedAdopted?.[channel],
  );
  let entries = initialSources.filter(row =>
    row.channel !== SHARED_PREFS_CHANNEL || row.teamId !== null ||
    store.sharedOrigin?.[row.workspace] === SHARED_PREF_EDITED ||
    !row.adoptionProof || !pending.some(channel => row.adoptionProof === projectionProof(channel, row)),
  );
  const adopted: HookPrefsChannel[] = [];
  for (const channel of OFFICIAL_PREFS_CHANNELS) {
    if (store.migrated?.[channel] !== true || store.sharedAdopted?.[channel] === true) continue;
    const rows = listWorkspacePrefsFromStore(store, channel).filter((row) => !isBlank(row));
    const sources = entries.filter((entry) => entry.channel === channel);
    rows.sort((a, b) => Number((a.teamId ?? null) !== null) - Number((b.teamId ?? null) !== null));
    sources.sort((a, b) => Number(a.teamId !== null) - Number(b.teamId !== null));
    const workspaces = new Set([...rows.map((row) => row.workspace), ...sources.map((entry) => entry.workspace)]);
    const released = new Set(store.releasedNames ?? []);
    for (const workspace of workspaces) {
      if (released.has(workspace)) continue;
      const projectRows = rows.filter((row) => row.workspace === workspace);
      const row = projectRows[0];
      const route =
        row !== undefined
          ? findWorkspaceProviderRoute(entries, channel, row.teamId ?? null, workspace)
          : (sources.find((entry) => entry.workspace === workspace) ?? null);
      const permissionMode = projectRows.reduce<string | null>(
        (strictest, entry) => stricterPermission(strictest, entry.permissionMode),
        null,
      );
      if (channelRank(channel) >= sharedOwnerRankInStore(store, entries, workspace)) {
        store = tightenSharedPermissionInStore(store, workspace, permissionMode);
        continue;
      }
      const shared = getWorkspacePrefFromStore(store, SHARED_PREFS_CHANNEL, null, workspace);
      store = applyWorkspacePrefPatchInStore(store, SHARED_PREFS_CHANNEL, null, workspace, {
        agentKind: row?.agentKind ?? null,
        model: row?.model ?? null,
        effort: row?.effort ?? null,
        permissionMode: stricterPermission(shared.permissionMode, permissionMode),
      }).store;
      if (route !== null || findWorkspaceProviderRoute(entries, SHARED_PREFS_CHANNEL, null, workspace) !== null) {
        entries = applyWorkspaceProviderSourceEntry(
          entries,
          SHARED_PREFS_CHANNEL,
          null,
          workspace,
          route?.providerId ?? null,
          route?.agentDeviceId ?? null,
          route?.modelGroup ?? null,
        );
        if (route) {
          const projected = entries[entries.length - 1];
          projected.adoptionProof = projectionProof(channel, projected);
        }
      }
      store = withSharedPrefOriginInStore(store, workspace, channel);
    }
    store = markSharedPrefsAdoptedInStore(store, channel);
    adopted.push(channel);
  }
  const sourcesChanged = JSON.stringify(entries) !== JSON.stringify(initialSources);
  return { adopted, prefs: store, sources: entries, sourcesChanged };
}

const MAX_ADOPTION_SOURCE_CONFLICT_RETRIES = 3;

export async function commitHostSharedProjectPrefs(
  update: { workspace: string; patch: HookPrefsPatch } | null,
  options: OverrideSettingsCommitOptions = {},
): Promise<{ adopted: HookPrefsChannel[]; prefs: HookWorkspacePrefs[] }> {
  const prefsStore = getHostWorkspacePrefsStore();
  const sourceStore = getHostWorkspaceProviderSourceStore();
  for (let attempt = 0; attempt < MAX_ADOPTION_SOURCE_CONFLICT_RETRIES; attempt += 1) {
    options.assertWritable?.();
    options.assertCurrent?.();
    let adopted: HookPrefsChannel[] = [];
    let pendingSourceCommit: { entries?: WorkspaceProviderSourceEntry[]; expectedRevision: string } | null = null;
    let lockedRevision: string | undefined;
    let sourceConflict = false;
    try {
      const saved = await prefsStore.commitAtomic(
        (current) => {
          adopted = [];
          pendingSourceCommit = null;
          let next = current.value;
          const needsAdoption = OFFICIAL_PREFS_CHANNELS.some(
            (channel) => next.migrated?.[channel] === true && next.sharedAdopted?.[channel] !== true,
          );
          if (needsAdoption) {
            const sourceSnap = sourceStore.inspect();
            if (sourceSnap.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
            const plan = computeAdoptReadyChannels(next, sourceSnap.value.entries);
            adopted = plan.adopted;
            next = plan.prefs;
            pendingSourceCommit = {
              expectedRevision: sourceSnap.revision,
              ...(plan.sourcesChanged ? { entries: plan.sources } : {}),
            };
          }
          if (update !== null) {
            next = applyWorkspacePrefPatchInStore(next, SHARED_PREFS_CHANNEL, null, update.workspace, update.patch).store;
          }
          if (adopted.length === 0 && update === null) return {};
          const set: Partial<WorkspacePrefsStoreFile> = { entries: next.entries };
          const clear: Array<keyof WorkspacePrefsStoreFile> = [];
          if (next.sharedAdopted && Object.keys(next.sharedAdopted).length > 0) set.sharedAdopted = next.sharedAdopted;
          if (next.sharedOrigin && Object.keys(next.sharedOrigin).length > 0) set.sharedOrigin = next.sharedOrigin;
          else clear.push('sharedOrigin');
          if (next.releasedNames && next.releasedNames.length > 0) set.releasedNames = next.releasedNames;
          else if (current.value.releasedNames !== undefined) clear.push('releasedNames');
          return clear.length > 0 ? { set, clear } : { set };
        },
        {
          ...options,
          assertCurrent: () => {
            options.assertCurrent?.();
            if (lockedRevision !== undefined && sourceStore.inspect().revision !== lockedRevision) {
              throw new OverrideSettingsError('CONFLICT');
            }
          },
          coordinatePublish: async publishPrefs => {
            if (!pendingSourceCommit) {
              publishPrefs();
              return;
            }
            const { entries, expectedRevision } = pendingSourceCommit;
            try {
              await sourceStore.commitAtomic(entries ? { set: { entries } } : {}, {
                expectedRevision,
                assertWritable: options.assertWritable,
                assertCurrent: options.assertCurrent,
                coordinatePublish: async publishSources => {
                  lockedRevision = publishSources();
                  publishPrefs();
                },
              });
            } catch (error) {
              if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') sourceConflict = true;
              throw error;
            }
          },
        },
      );
      return {
        adopted,
        prefs: listWorkspacePrefsFromStore(saved.value, SHARED_PREFS_CHANNEL).filter((row) => !isBlank(row)),
      };
    } catch (error) {
      if (sourceConflict && attempt < MAX_ADOPTION_SOURCE_CONFLICT_RETRIES - 1) continue;
      throw error;
    }
  }
  throw new OverrideSettingsError('CONFLICT');
}

export function hasSharedChannelProjectionChanges(
  store: WorkspacePrefsStoreFile,
  channel: HookPrefsChannel,
  teamIds: ReadonlyArray<string | null>,
): boolean {
  return computeSharedChannelProjectionUpdates(store, channel, teamIds).length > 0;
}

export async function projectHostSharedOntoChannel(
  channel: HookPrefsChannel,
  teamIds: ReadonlyArray<string | null>,
  options: OverrideSettingsCommitOptions & { requireAdopted?: boolean } = {},
): Promise<boolean> {
  const { requireAdopted, ...commitOptions } = options;
  let changed = false;
  await getHostWorkspacePrefsStore().commitAtomic((current) => {
    if (requireAdopted && current.value.sharedAdopted?.[channel] !== true) {
      changed = false;
      return {};
    }
    const updates = computeSharedChannelProjectionUpdates(current.value, channel, teamIds);
    if (updates.length === 0) {
      changed = false;
      return {};
    }
    const result = applyWorkspacePrefsBatchInStore(current.value, channel, updates);
    changed = result.changed;
    if (!result.changed) return {};
    return { set: { entries: result.store.entries } };
  }, commitOptions);
  return changed;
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
