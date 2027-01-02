import { createHash } from 'node:crypto';
import {
  HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES,
  type HookPrefsPatch,
  type HookWorkspacePrefs,
} from '../../shared/hookControlIpc.js';
import {
  OverrideSettingsError,
  type OverrideSettingsCommitOptions,
  type OverrideSettingsMutation,
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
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
  type SharedPrefOrigin,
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
  type WorkspaceProviderSourceStoreFile,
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

function isRemoteSyncBlank(row: HookWorkspacePrefs): boolean {
  return FIELDS.every((field) => row[field] === null);
}

function isBlank(row: HookWorkspacePrefs): boolean {
  return isRemoteSyncBlank(row) && (row.worktreeMode ?? null) === null;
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
  const shared = listWorkspacePrefsFromStore(store, SHARED_PREFS_CHANNEL).filter((row) => !isRemoteSyncBlank(row));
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
  const shared = listSharedProjectPrefs().filter((row) => !isRemoteSyncBlank(row));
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

function adoptionPendingInStore(store: WorkspacePrefsStoreFile): boolean {
  return OFFICIAL_PREFS_CHANNELS.some((channel) => store.sharedAdopted?.[channel] !== true);
}

function editedOriginInStore(store: WorkspacePrefsStoreFile): SharedPrefOrigin | null {
  return adoptionPendingInStore(store) ? SHARED_PREF_EDITED : null;
}

function projectionProof(channel: HookPrefsChannel, row: WorkspaceProviderSourceEntry): string {
  return createHash('sha256').update(JSON.stringify([
    channel, row.workspace, row.providerId, row.agentDeviceId ?? null, row.modelGroup ?? null,
  ])).digest('hex');
}

function sharedEditProof(workspace: string, route: WorkspaceProviderSourceEntry | null): string {
  return createHash('sha256').update(JSON.stringify([
    SHARED_PREF_EDITED,
    workspace,
    route?.providerId ?? null,
    route?.agentDeviceId ?? null,
    route?.modelGroup ?? null,
  ])).digest('hex');
}

export function needsHostSharedAdoption(store: WorkspacePrefsStoreFile): boolean {
  return OFFICIAL_PREFS_CHANNELS.some(
    (channel) => store.migrated?.[channel] === true && store.sharedAdopted?.[channel] !== true,
  );
}

export function hasPendingHostSharedSourceProofs(
  prefs: WorkspacePrefsStoreFile,
  sources: WorkspaceProviderSourceStoreFile,
): boolean {
  if (!adoptionPendingInStore(prefs)) return false;
  const pending = OFFICIAL_PREFS_CHANNELS.filter(
    (channel) => prefs.migrated?.[channel] === true && prefs.sharedAdopted?.[channel] !== true,
  );
  if (
    pending.length > 0 &&
    sources.entries.some(
      (row) =>
        row.channel === SHARED_PREFS_CHANNEL &&
        row.teamId === null &&
        prefs.sharedOrigin?.[row.workspace] !== SHARED_PREF_EDITED &&
        Boolean(row.adoptionProof) &&
        pending.some((channel) => row.adoptionProof === projectionProof(channel, row)),
    )
  ) {
    return true;
  }
  const editedProofs = sources.editedProofs;
  if (!editedProofs) return false;
  return Object.entries(editedProofs).some(
    ([workspace, proof]) =>
      prefs.sharedOrigin?.[workspace] !== SHARED_PREF_EDITED &&
      proof === sharedEditProof(workspace, findWorkspaceProviderRoute(sources.entries, SHARED_PREFS_CHANNEL, null, workspace)),
  );
}

function recoverEditedProofsInStore(
  initialPrefs: WorkspacePrefsStoreFile,
  initialSources: readonly WorkspaceProviderSourceEntry[],
  initialEditedProofs: Record<string, string> | undefined,
): {
  prefs: WorkspacePrefsStoreFile;
  prefsChanged: boolean;
  editedProofs: Record<string, string>;
  proofsChanged: boolean;
} {
  let store = initialPrefs;
  let prefsChanged = false;
  const nextProofs: Record<string, string> = {};
  let proofsChanged = false;
  const pendingAdoption = adoptionPendingInStore(initialPrefs);
  for (const [workspace, proof] of Object.entries(initialEditedProofs ?? {})) {
    const currentOrigin = initialPrefs.sharedOrigin?.[workspace] ?? null;
    if (!pendingAdoption || currentOrigin === SHARED_PREF_EDITED) {
      proofsChanged = true;
      continue;
    }
    const route = findWorkspaceProviderRoute(initialSources, SHARED_PREFS_CHANNEL, null, workspace);
    if (proof === sharedEditProof(workspace, route)) {
      store = withSharedPrefOriginInStore(store, workspace, SHARED_PREF_EDITED);
      prefsChanged = true;
      nextProofs[workspace] = proof;
    } else {
      proofsChanged = true;
    }
  }
  return { prefs: store, prefsChanged, editedProofs: nextProofs, proofsChanged };
}

function computeAdoptReadyChannels(
  initialPrefs: WorkspacePrefsStoreFile,
  initialSources: readonly WorkspaceProviderSourceEntry[],
  initialEditedProofs?: Record<string, string>,
): {
  adopted: HookPrefsChannel[];
  prefs: WorkspacePrefsStoreFile;
  prefsChanged: boolean;
  sources: WorkspaceProviderSourceEntry[];
  sourcesChanged: boolean;
  editedProofs: Record<string, string>;
  proofsChanged: boolean;
} {
  const recovered = recoverEditedProofsInStore(initialPrefs, initialSources, initialEditedProofs);
  let store = recovered.prefs;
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
  return {
    adopted,
    prefs: store,
    prefsChanged: recovered.prefsChanged || adopted.length > 0,
    sources: entries,
    sourcesChanged,
    editedProofs: recovered.editedProofs,
    proofsChanged: recovered.proofsChanged,
  };
}

const MAX_ADOPTION_SOURCE_CONFLICT_RETRIES = 3;

interface PendingSourceCommit {
  expectedRevision: string;
  set?: Partial<WorkspaceProviderSourceStoreFile>;
  clear?: Array<keyof WorkspaceProviderSourceStoreFile>;
}

function buildSourceCommit(
  expectedRevision: string,
  entries: WorkspaceProviderSourceEntry[],
  editedProofs: Record<string, string>,
  hadEditedProofs: boolean,
): PendingSourceCommit {
  const hasProofs = Object.keys(editedProofs).length > 0;
  const set: Partial<WorkspaceProviderSourceStoreFile> = {
    entries,
    ...(hasProofs ? { editedProofs } : {}),
  };
  const clear: Array<keyof WorkspaceProviderSourceStoreFile> =
    !hasProofs && hadEditedProofs ? ['editedProofs'] : [];
  return clear.length > 0 ? { expectedRevision, set, clear } : { expectedRevision, set };
}

async function commitHostPrefsWithSources<T>(
  plan: (
    current: OverrideSettingsState<WorkspacePrefsStoreFile>,
    sourceStore: ReturnType<typeof getHostWorkspaceProviderSourceStore>,
  ) => {
    prefsChange: OverrideSettingsMutation<WorkspacePrefsStoreFile>;
    sourceCommit: PendingSourceCommit | null;
    result: T;
  },
  options: OverrideSettingsCommitOptions = {},
): Promise<{
  prefs: WorkspacePrefsStoreFile;
  sources: WorkspaceProviderSourceStoreFile | null;
  result: T;
}> {
  const prefsStore = getHostWorkspacePrefsStore();
  const sourceStore = getHostWorkspaceProviderSourceStore();
  for (let attempt = 0; attempt < MAX_ADOPTION_SOURCE_CONFLICT_RETRIES; attempt += 1) {
    options.assertWritable?.();
    options.assertCurrent?.();
    let pendingSourceCommit: PendingSourceCommit | null = null;
    let savedSources: WorkspaceProviderSourceStoreFile | null = null;
    let planResult!: T;
    let lockedRevision: string | undefined;
    let sourceConflict = false;
    try {
      const savedPrefs = await prefsStore.commitAtomic(
        (current) => {
          pendingSourceCommit = null;
          savedSources = null;
          const planned = plan(current, sourceStore);
          pendingSourceCommit = planned.sourceCommit;
          planResult = planned.result;
          return planned.prefsChange;
        },
        {
          ...options,
          assertCurrent: () => {
            options.assertCurrent?.();
            if (lockedRevision !== undefined && sourceStore.inspect().revision !== lockedRevision) {
              throw new OverrideSettingsError('CONFLICT');
            }
          },
          coordinatePublish: async (publishPrefs) => {
            if (!pendingSourceCommit) {
              publishPrefs();
              return;
            }
            const { expectedRevision, set, clear } = pendingSourceCommit;
            const mutation: OverrideSettingsMutation<WorkspaceProviderSourceStoreFile> = {
              ...(set ? { set } : {}),
              ...(clear && clear.length > 0 ? { clear } : {}),
            };
            try {
              const saved = await sourceStore.commitAtomic(mutation, {
                expectedRevision,
                assertWritable: options.assertWritable,
                assertCurrent: options.assertCurrent,
                coordinatePublish: async (publishSources) => {
                  lockedRevision = publishSources();
                  publishPrefs();
                },
              });
              savedSources = saved.value;
            } catch (error) {
              if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') sourceConflict = true;
              throw error;
            }
          },
        },
      );
      return { prefs: savedPrefs.value, sources: savedSources, result: planResult };
    } catch (error) {
      if (sourceConflict && attempt < MAX_ADOPTION_SOURCE_CONFLICT_RETRIES - 1) continue;
      throw error;
    }
  }
  throw new OverrideSettingsError('CONFLICT');
}

export async function commitHostSharedProjectPrefs(
  update: { workspace: string; patch: HookPrefsPatch } | null,
  options: OverrideSettingsCommitOptions = {},
): Promise<{ adopted: HookPrefsChannel[]; prefs: HookWorkspacePrefs[] }> {
  const committed = await commitHostPrefsWithSources<HookPrefsChannel[]>(
    (current, sourceStore) => {
      let next = current.value;
      let adopted: HookPrefsChannel[] = [];
      let recoveredPrefs = false;
      let sourceCommit: PendingSourceCommit | null = null;
      const needsAdoption = needsHostSharedAdoption(next);
      const adoptionPending = adoptionPendingInStore(next);
      if (needsAdoption || adoptionPending) {
        const sourceSnap = sourceStore.inspect();
        if (sourceSnap.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
        if (needsAdoption) {
          const plan = computeAdoptReadyChannels(next, sourceSnap.value.entries, sourceSnap.value.editedProofs);
          adopted = plan.adopted;
          next = plan.prefs;
          recoveredPrefs = plan.prefsChanged;
          sourceCommit =
            plan.sourcesChanged || plan.proofsChanged
              ? buildSourceCommit(
                  sourceSnap.revision,
                  plan.sources,
                  plan.editedProofs,
                  sourceSnap.value.editedProofs !== undefined,
                )
              : { expectedRevision: sourceSnap.revision };
        } else {
          const recovered = recoverEditedProofsInStore(next, sourceSnap.value.entries, sourceSnap.value.editedProofs);
          if (recovered.prefsChanged) {
            next = recovered.prefs;
            recoveredPrefs = true;
            sourceCommit = { expectedRevision: sourceSnap.revision };
          }
        }
      }
      if (update !== null) {
        next = applyWorkspacePrefPatchInStore(next, SHARED_PREFS_CHANNEL, null, update.workspace, update.patch).store;
      }
      if (adopted.length === 0 && !recoveredPrefs && update === null) {
        return { prefsChange: {}, sourceCommit: null, result: [] };
      }
      const set: Partial<WorkspacePrefsStoreFile> = { entries: next.entries };
      const clear: Array<keyof WorkspacePrefsStoreFile> = [];
      if (next.sharedAdopted && Object.keys(next.sharedAdopted).length > 0) set.sharedAdopted = next.sharedAdopted;
      if (next.sharedOrigin && Object.keys(next.sharedOrigin).length > 0) set.sharedOrigin = next.sharedOrigin;
      else clear.push('sharedOrigin');
      if (next.releasedNames && next.releasedNames.length > 0) set.releasedNames = next.releasedNames;
      else if (current.value.releasedNames !== undefined) clear.push('releasedNames');
      return {
        prefsChange: clear.length > 0 ? { set, clear } : { set },
        sourceCommit,
        result: adopted,
      };
    },
    options,
  );
  return {
    adopted: committed.result,
    prefs: listWorkspacePrefsFromStore(committed.prefs, SHARED_PREFS_CHANNEL).filter((row) => !isBlank(row)),
  };
}

export interface HostSharedProviderSourceInput {
  teamId: string | null;
  workspace: string;
  providerId: string | null;
  agentDeviceId?: string | null;
  modelGroup?: string | null;
}

export async function commitHostSharedProviderSource(
  input: HostSharedProviderSourceInput,
  options: OverrideSettingsCommitOptions = {},
): Promise<WorkspaceProviderSourceEntry[]> {
  const committed = await commitHostPrefsWithSources<void>(
    (current, sourceStore) => {
      const sourceSnap = sourceStore.inspect();
      if (sourceSnap.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
      const rest = sourceSnap.value.entries.filter(
        (row) =>
          row.channel !== SHARED_PREFS_CHANNEL ||
          row.workspace !== input.workspace ||
          row.teamId !== input.teamId,
      );
      if (input.providerId !== null && rest.length >= HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES) {
        throwIpcError('INVALID_PARAMS', 'Too many Hook routes');
      }
      const nextEntries = applyWorkspaceProviderSourceEntry(
        sourceSnap.value.entries,
        SHARED_PREFS_CHANNEL,
        input.teamId,
        input.workspace,
        input.providerId,
        input.agentDeviceId,
        input.modelGroup,
      );
      const recovered = recoverEditedProofsInStore(
        current.value,
        sourceSnap.value.entries,
        sourceSnap.value.editedProofs,
      );
      let nextPrefs = recovered.prefs;
      const nextProofs = { ...recovered.editedProofs };
      const targetOrigin = editedOriginInStore(nextPrefs);
      const originChanged = (nextPrefs.sharedOrigin?.[input.workspace] ?? null) !== targetOrigin;
      if (originChanged) {
        nextPrefs = withSharedPrefOriginInStore(nextPrefs, input.workspace, targetOrigin);
      }
      if (adoptionPendingInStore(nextPrefs)) {
        const persistedOrigin = current.value.sharedOrigin?.[input.workspace] ?? null;
        if (persistedOrigin !== SHARED_PREF_EDITED) {
          const route = findWorkspaceProviderRoute(nextEntries, SHARED_PREFS_CHANNEL, null, input.workspace);
          nextProofs[input.workspace] = sharedEditProof(input.workspace, route);
        } else {
          delete nextProofs[input.workspace];
        }
      }
      const sourceCommit = buildSourceCommit(
        sourceSnap.revision,
        nextEntries,
        nextProofs,
        sourceSnap.value.editedProofs !== undefined,
      );
      const prefsChange: OverrideSettingsMutation<WorkspacePrefsStoreFile> =
        !recovered.prefsChanged && !originChanged
          ? {}
          : nextPrefs.sharedOrigin
            ? { set: { sharedOrigin: nextPrefs.sharedOrigin } }
            : { clear: ['sharedOrigin'] };
      return { prefsChange, sourceCommit, result: undefined };
    },
    options,
  );
  return committed.sources?.entries ?? [];
}

export interface HostSharedSettleSnapshot {
  before: readonly HookWorkspacePrefs[];
  after?: readonly HookWorkspacePrefs[];
  server: readonly HookWorkspacePrefs[];
}

function computeAbsorbChannelPlan(
  store: WorkspacePrefsStoreFile,
  channel: HookPrefsChannel,
  snapshot: HostSharedSettleSnapshot,
): {
  next: WorkspacePrefsStoreFile;
  clearedWorkspaces: Set<string>;
  touched: string[];
} {
  const beforeByKey = new Map(snapshot.before.map((row) => [keyOf(row), row] as const));
  const stored = snapshot.after ?? listWorkspacePrefsFromStore(store, channel);
  const afterRows = rowsAfterServerSnapshot(stored, snapshot.server);
  let next = store;
  const clearedWorkspaces = new Set<string>();
  const touched = new Set<string>();
  for (const row of afterRows) {
    const previous = beforeByKey.get(keyOf(row));
    const shared = getWorkspacePrefFromStore(next, SHARED_PREFS_CHANNEL, null, row.workspace);
    const patch: HookPrefsPatch = {};
    for (const field of FIELDS) {
      const from = previous?.[field] ?? null;
      const to = row[field];
      if (from !== to && to !== shared[field]) patch[field] = to;
    }
    if (Object.keys(patch).length === 0) continue;
    next = applyWorkspacePrefPatchInStore(next, SHARED_PREFS_CHANNEL, null, row.workspace, patch).store;
    if (patch.agentKind !== undefined || patch.model !== undefined) {
      clearedWorkspaces.add(row.workspace);
    }
    touched.add(row.workspace);
  }
  return { next, clearedWorkspaces, touched: [...touched] };
}

export function hasHostSharedAbsorbChanges(
  store: WorkspacePrefsStoreFile,
  channel: HookPrefsChannel,
  snapshot: HostSharedSettleSnapshot,
): boolean {
  return computeAbsorbChannelPlan(store, channel, snapshot).touched.length > 0;
}

export async function settleHostSharedProjectPrefs(
  channel: HookPrefsChannel,
  snapshot: HostSharedSettleSnapshot | null,
  options: OverrideSettingsCommitOptions = {},
): Promise<{ adopted: HookPrefsChannel[]; absorbed: string[]; adoptedReady: boolean }> {
  const prefsStore = getHostWorkspacePrefsStore();
  const sourceStore = getHostWorkspaceProviderSourceStore();
  options.assertWritable?.();
  options.assertCurrent?.();
  const prefsSnap = prefsStore.inspect();
  const sourceSnap = sourceStore.inspect();
  if (prefsSnap.status !== 'ready' || sourceSnap.status !== 'ready') {
    throw new OverrideSettingsError('UNREADABLE');
  }
  const wasChannelAdopted = prefsSnap.value.sharedAdopted?.[channel] === true;
  let adopted: HookPrefsChannel[] = [];
  if (
    !wasChannelAdopted ||
    needsHostSharedAdoption(prefsSnap.value) ||
    hasPendingHostSharedSourceProofs(prefsSnap.value, sourceSnap.value)
  ) {
    adopted = (await commitHostSharedProjectPrefs(null, options)).adopted;
  }
  const afterAdoption = prefsStore.inspect();
  if (afterAdoption.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
  const adoptedReady = afterAdoption.value.sharedAdopted?.[channel] === true;
  if (!wasChannelAdopted || !adoptedReady || !snapshot) {
    return { adopted, absorbed: [], adoptedReady };
  }
  if (computeAbsorbChannelPlan(afterAdoption.value, channel, snapshot).touched.length === 0) {
    return { adopted, absorbed: [], adoptedReady };
  }
  const committed = await commitHostPrefsWithSources<string[]>(
    (current, currentSourceStore) => {
      if (current.value.sharedAdopted?.[channel] !== true) {
        return { prefsChange: {}, sourceCommit: null, result: [] };
      }
      const plan = computeAbsorbChannelPlan(current.value, channel, snapshot);
      if (plan.touched.length === 0) {
        return { prefsChange: {}, sourceCommit: null, result: [] };
      }
      let sourceCommit: PendingSourceCommit | null = null;
      if (plan.clearedWorkspaces.size > 0) {
        const currentSources = currentSourceStore.inspect();
        if (currentSources.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
        let nextEntries = currentSources.value.entries;
        const nextProofs = { ...currentSources.value.editedProofs };
        let sourcesChanged = false;
        for (const workspace of plan.clearedWorkspaces) {
          if (findWorkspaceProviderRoute(nextEntries, SHARED_PREFS_CHANNEL, null, workspace) !== null) {
            nextEntries = applyWorkspaceProviderSourceEntry(
              nextEntries,
              SHARED_PREFS_CHANNEL,
              null,
              workspace,
              null,
            );
            sourcesChanged = true;
            if (adoptionPendingInStore(plan.next)) {
              nextProofs[workspace] = sharedEditProof(workspace, null);
            }
          }
        }
        if (sourcesChanged) {
          sourceCommit = buildSourceCommit(
            currentSources.revision,
            nextEntries,
            nextProofs,
            currentSources.value.editedProofs !== undefined,
          );
        }
      }
      const set: Partial<WorkspacePrefsStoreFile> = { entries: plan.next.entries };
      const clear: Array<keyof WorkspacePrefsStoreFile> = [];
      if (plan.next.sharedOrigin && Object.keys(plan.next.sharedOrigin).length > 0) set.sharedOrigin = plan.next.sharedOrigin;
      else if (current.value.sharedOrigin !== undefined) clear.push('sharedOrigin');
      return {
        prefsChange: clear.length > 0 ? { set, clear } : { set },
        sourceCommit,
        result: plan.touched,
      };
    },
    options,
  );
  return { adopted, absorbed: committed.result, adoptedReady };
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
  isUnreadable: () => boolean;
  reset: () => void;
}): boolean {
  if (isLegacyGlobalDefaultsCleared()) return false;
  const customized = deps.isCustomized();
  if (deps.isUnreadable()) return false;
  if (customized) deps.reset();
  markLegacyGlobalDefaultsCleared();
  return customized;
}
