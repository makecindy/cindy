import { createOverrideSettingsFile, type OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';

import fs from 'node:fs';
import path from 'node:path';

import {
  HOOK_WORKSPACE_ALIAS_RE,
  type HookPrefsPatch,
  type HookWorkspacePrefs,
  type HookWorkspaceWorktreeMode,
} from '../../shared/hookControlIpc.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { clearWorkspaceProviderSourcesForRemoteModelChanges } from './workspaceProviderSourceStore.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';

const log = createLogger('hook-control');

export type HookPrefsChannel = 'slack' | 'telegram' | 'x' | 'feishu';

export const SHARED_PREFS_CHANNEL = 'shared';
export type HookPrefsStoreChannel = HookPrefsChannel | typeof SHARED_PREFS_CHANNEL;
export const SHARED_PREF_EDITED = 'edited';
export type SharedPrefOrigin = HookPrefsChannel | typeof SHARED_PREF_EDITED;

export interface WorkspacePrefsEntry {
  channel: HookPrefsStoreChannel;
  teamId: string | null;
  workspace: string;
  model: string | null;
  effort: string | null;
  agentKind: string | null;
  permissionMode: string | null;
  worktreeMode?: HookWorkspaceWorktreeMode | null;
  rev?: number;
  dirty?: boolean;
  dirtyPatch?: HookPrefsPatch;
  renameTombstone?: boolean;
}

export interface WorkspacePrefsStoreFile {
  version: 1;
  migrated: Partial<Record<HookPrefsChannel, boolean>>;
  sharedAdopted?: Partial<Record<HookPrefsChannel, boolean>>;
  sharedOrigin?: Record<string, SharedPrefOrigin>;
  legacyGlobalDefaultsCleared?: boolean;
  releasedNames?: string[];
  entries: WorkspacePrefsEntry[];
}

type StoreFile = WorkspacePrefsStoreFile;

import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';

export function inspectWorkspacePrefs(ownerRoot: string) {
  return inspectSettingsJson(path.join(ownerRoot, 'hook-workspace-prefs.json'), (raw): StoreFile => {
    if (raw.version !== undefined && raw.version !== 1) throw new Error('unknown version');
    if (raw.entries !== undefined && (!Array.isArray(raw.entries) || !raw.entries.every(isEntry))) throw new Error('invalid entries');
    const migrated: StoreFile['migrated'] = {};
    if (isSettingsRecord(raw.migrated)) {
      for (const channel of ['slack', 'telegram', 'x'] as const) {
        if (raw.migrated[channel] === true) migrated[channel] = true;
      }
    }
    return { version: 1, migrated, entries: (raw.entries ?? []) as WorkspacePrefsEntry[] };
  });
}

const FILE_NAME = 'hook-workspace-prefs.json';
const FIELD_MAX = 128;
export const HOOK_WORKSPACE_PREFS_MAX_ENTRIES = 256;
const SHARED_ORIGIN_MAX = 4096;

function filePath(): string {
  return ownerScopedImUserDataPath(FILE_NAME);
}

function isChannel(value: unknown): value is HookPrefsStoreChannel {
  return (
    value === 'slack' ||
    value === 'telegram' ||
    value === 'x' ||
    value === 'feishu' ||
    value === SHARED_PREFS_CHANNEL
  );
}

function isNullablePrefField(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === 'string' && value.length > 0 && value.length <= FIELD_MAX)
  );
}

function isNullableWorktreeMode(value: unknown): value is HookWorkspaceWorktreeMode | null {
  return value === null || value === 'on-demand' || value === 'direct';
}

const PREF_FIELDS = ['model', 'effort', 'agentKind', 'permissionMode'] as const;
const PATCH_FIELDS = [...PREF_FIELDS, 'worktreeMode'] as const;
type PatchField = (typeof PATCH_FIELDS)[number];

function isDirtyPatch(value: unknown): value is HookPrefsPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const patch = value as Record<string, unknown>;
  if (Object.keys(patch).some((key) => !PATCH_FIELDS.includes(key as PatchField))) return false;
  return (
    PREF_FIELDS.every((field) => patch[field] === undefined || isNullablePrefField(patch[field])) &&
    (patch.worktreeMode === undefined || isNullableWorktreeMode(patch.worktreeMode))
  );
}

function isEntry(raw: unknown): raw is WorkspacePrefsEntry {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    isChannel(r.channel) &&
    (r.teamId === null ||
      (typeof r.teamId === 'string' && r.teamId.length > 0 && r.teamId.length <= 64)) &&
    typeof r.workspace === 'string' &&
    HOOK_WORKSPACE_ALIAS_RE.test(r.workspace) &&
    isNullablePrefField(r.model) &&
    isNullablePrefField(r.effort) &&
    isNullablePrefField(r.agentKind) &&
    isNullablePrefField(r.permissionMode) &&
    (r.worktreeMode === undefined || isNullableWorktreeMode(r.worktreeMode)) &&
    (r.rev === undefined ||
      (typeof r.rev === 'number' && Number.isInteger(r.rev) && r.rev >= 0 && r.rev <= 1_000_000_000)) &&
    (r.dirty === undefined || typeof r.dirty === 'boolean') &&
    (r.dirtyPatch === undefined || isDirtyPatch(r.dirtyPatch)) &&
    (r.renameTombstone === undefined || typeof r.renameTombstone === 'boolean')
  );
}

function exceedsPrefsCap(entries: readonly WorkspacePrefsEntry[]): boolean {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.renameTombstone === true || isBlankRow(entry)) continue;
    const scope = `${entry.channel}::${entry.teamId ?? ''}`;
    const count = (counts.get(scope) ?? 0) + 1;
    if (count > HOOK_WORKSPACE_PREFS_MAX_ENTRIES) return true;
    counts.set(scope, count);
  }
  return false;
}

function emptyStore(): StoreFile {
  return { version: 1, migrated: {}, entries: [] };
}

function readStore(fp: string, forWrite = false): StoreFile {
  let rawText: string | null;
  try {
    rawText = readAtomicFileSync(fp, { repair: false });
  } catch (err) {
    if (forWrite) throw err;
    return emptyStore();
  }
  if (rawText === null) return emptyStore();
  try {
    const raw: unknown = JSON.parse(rawText);
    if (!raw || typeof raw !== 'object') return emptyStore();
    const r = raw as Record<string, unknown>;
    const migrated: StoreFile['migrated'] = {};
    if (r.migrated && typeof r.migrated === 'object') {
      for (const channel of ['slack', 'telegram', 'x', 'feishu'] as const) {
        if ((r.migrated as Record<string, unknown>)[channel] === true) {
          migrated[channel] = true;
        }
      }
    }
    const entries = Array.isArray(r.entries) ? r.entries.filter(isEntry) : [];
    const sharedAdopted: NonNullable<StoreFile['sharedAdopted']> = {};
    if (r.sharedAdopted && typeof r.sharedAdopted === 'object') {
      for (const channel of ['slack', 'telegram', 'x', 'feishu'] as const) {
        if ((r.sharedAdopted as Record<string, unknown>)[channel] === true) sharedAdopted[channel] = true;
      }
    }
    const sharedOrigin: NonNullable<StoreFile['sharedOrigin']> = {};
    let sharedOriginCount = 0;
    if (r.sharedOrigin && typeof r.sharedOrigin === 'object' && !Array.isArray(r.sharedOrigin)) {
      for (const [workspace, channel] of Object.entries(r.sharedOrigin as Record<string, unknown>)) {
        if (
          HOOK_WORKSPACE_ALIAS_RE.test(workspace) &&
          (channel === SHARED_PREF_EDITED || (isChannel(channel) && channel !== SHARED_PREFS_CHANNEL)) &&
          sharedOriginCount < SHARED_ORIGIN_MAX
        ) {
          sharedOrigin[workspace] = channel;
          if (Object.hasOwn(sharedOrigin, workspace)) sharedOriginCount += 1;
        }
      }
    }
    const releasedNames = Array.isArray(r.releasedNames)
      ? [
          ...new Set(
            r.releasedNames.filter(
              (name): name is string => typeof name === 'string' && HOOK_WORKSPACE_ALIAS_RE.test(name),
            ),
          ),
        ].slice(0, SHARED_ORIGIN_MAX)
      : [];
    return {
      version: 1,
      migrated,
      ...(Object.keys(sharedAdopted).length > 0 ? { sharedAdopted } : {}),
      ...(Object.keys(sharedOrigin).length > 0 ? { sharedOrigin } : {}),
      ...(r.legacyGlobalDefaultsCleared === true ? { legacyGlobalDefaultsCleared: true } : {}),
      ...(releasedNames.length > 0 ? { releasedNames } : {}),
      entries,
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(fp: string, store: StoreFile): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
  fs.renameSync(tmp, fp);
}

const sameKey = (
  e: WorkspacePrefsEntry,
  channel: HookPrefsStoreChannel,
  teamId: string | null,
  workspace: string,
): boolean => e.channel === channel && e.teamId === teamId && e.workspace === workspace;

function toHookPrefs(e: WorkspacePrefsEntry): HookWorkspacePrefs {
  return {
    workspace: e.workspace,
    model: e.model,
    effort: e.effort,
    agentKind: e.agentKind,
    permissionMode: e.permissionMode,
    ...(e.worktreeMode === 'on-demand' || e.worktreeMode === 'direct' ? { worktreeMode: e.worktreeMode } : {}),
    teamId: e.teamId,
  };
}

function isBlankRow(
  row: Pick<WorkspacePrefsEntry, 'model' | 'effort' | 'agentKind' | 'permissionMode' | 'worktreeMode'>,
): boolean {
  return (
    row.model === null &&
    row.effort === null &&
    row.agentKind === null &&
    row.permissionMode === null &&
    (row.worktreeMode ?? null) === null
  );
}

function rowRev(row: WorkspacePrefsEntry): number {
  return typeof row.rev === 'number' && Number.isInteger(row.rev) && row.rev >= 0 ? row.rev : 0;
}

function isDirtyRow(row: WorkspacePrefsEntry): boolean {
  if (typeof row.dirty === 'boolean') return row.dirty;
  return isBlankRow(row);
}

export { isDirtyRow as isWorkspacePrefsEntryDirty };

function mergePatch(base: HookPrefsPatch | undefined, patch: HookPrefsPatch): HookPrefsPatch {
  const merged: HookPrefsPatch = { ...base };
  for (const field of PREF_FIELDS) {
    if (patch[field] !== undefined) merged[field] = patch[field];
  }
  if (patch.worktreeMode !== undefined) merged.worktreeMode = patch.worktreeMode;
  return merged;
}

function mergeDirtyRowWithServer(
  localRow: WorkspacePrefsEntry,
  serverRow: WorkspacePrefsEntry | undefined,
): WorkspacePrefsEntry {
  if (localRow.dirtyPatch === undefined) return localRow;
  const merged: WorkspacePrefsEntry = {
    channel: localRow.channel,
    teamId: localRow.teamId,
    workspace: localRow.workspace,
    model: serverRow?.model ?? null,
    effort: serverRow?.effort ?? null,
    agentKind: serverRow?.agentKind ?? null,
    permissionMode: serverRow?.permissionMode ?? null,
    ...(localRow.worktreeMode != null ? { worktreeMode: localRow.worktreeMode } : {}),
    rev: rowRev(localRow),
    dirty: true,
    dirtyPatch: localRow.dirtyPatch,
  };
  for (const field of PREF_FIELDS) {
    const value = localRow.dirtyPatch[field];
    if (value !== undefined) merged[field] = value;
  }
  if (localRow.dirtyPatch.worktreeMode !== undefined) {
    if (localRow.dirtyPatch.worktreeMode === null) delete merged.worktreeMode;
    else merged.worktreeMode = localRow.dirtyPatch.worktreeMode;
  }
  return merged;
}

function cleanRow(row: WorkspacePrefsEntry): WorkspacePrefsEntry {
  const rest = { ...row };
  delete rest.dirtyPatch;
  return { ...rest, dirty: false };
}

export function isWorkspacePrefsMigrated(channel: HookPrefsChannel): boolean {
  return readStore(filePath()).migrated[channel] === true;
}

export function markWorkspacePrefsMigrated(channel: HookPrefsChannel): void {
  const fp = filePath();
  const store = readStore(fp, true);
  if (store.migrated[channel] === true) return;
  writeStore(fp, { ...store, migrated: { ...store.migrated, [channel]: true } });
}

export function getSharedPrefOrigin(workspace: string): SharedPrefOrigin | null {
  return readStore(filePath()).sharedOrigin?.[workspace] ?? null;
}

export function setSharedPrefOrigin(workspace: string, origin: SharedPrefOrigin | null): void {
  const fp = filePath();
  const store = readStore(fp, true);
  if ((store.sharedOrigin?.[workspace] ?? null) === origin) return;
  writeStore(fp, withSharedOrigin(store, workspace, origin));
}

export function noteSharedPrefEdited(workspace: string): void {
  const fp = filePath();
  const store = readStore(fp, true);
  const origin = editedOrigin(store);
  if ((store.sharedOrigin?.[workspace] ?? null) === origin) return;
  writeStore(fp, withSharedOrigin(store, workspace, origin));
}

function editedOrigin(store: StoreFile): SharedPrefOrigin | null {
  return adoptionPending(store) ? SHARED_PREF_EDITED : null;
}

function withSharedOrigin(store: StoreFile, workspace: string, origin: SharedPrefOrigin | null): StoreFile {
  const sharedOrigin = { ...store.sharedOrigin };
  if (origin === null) delete sharedOrigin[workspace];
  else sharedOrigin[workspace] = origin;
  const next: StoreFile = { ...store, sharedOrigin };
  if (Object.keys(sharedOrigin).length === 0) delete next.sharedOrigin;
  return next;
}

export function isLegacyGlobalDefaultsCleared(): boolean {
  return readStore(filePath()).legacyGlobalDefaultsCleared === true;
}

export function markLegacyGlobalDefaultsCleared(): void {
  const fp = filePath();
  const store = readStore(fp, true);
  if (store.legacyGlobalDefaultsCleared === true) return;
  writeStore(fp, { ...store, legacyGlobalDefaultsCleared: true });
}

export function isSharedPrefsAdopted(channel: HookPrefsChannel): boolean {
  return readStore(filePath()).sharedAdopted?.[channel] === true;
}

export function markSharedPrefsAdopted(channel: HookPrefsChannel): void {
  const fp = filePath();
  const store = readStore(fp, true);
  if (store.sharedAdopted?.[channel] === true) return;
  const next: StoreFile = { ...store, sharedAdopted: { ...store.sharedAdopted, [channel]: true } };
  if (!adoptionPending(next)) delete next.releasedNames;
  writeStore(fp, next);
}

export function listReleasedProjectNames(): string[] {
  return readStore(filePath()).releasedNames ?? [];
}

function adoptionPending(store: StoreFile): boolean {
  return (['slack', 'telegram', 'x', 'feishu'] as const).some(
    (channel) => store.sharedAdopted?.[channel] !== true,
  );
}

export function listWorkspacePrefsFromStore(
  store: StoreFile,
  channel: HookPrefsStoreChannel,
): HookWorkspacePrefs[] {
  return store.entries.filter((e) => e.channel === channel).map(toHookPrefs);
}

export function getWorkspacePrefFromStore(
  store: StoreFile,
  channel: HookPrefsStoreChannel,
  teamId: string | null,
  workspace: string,
): HookWorkspacePrefs {
  const entries = store.entries.filter((e) => e.channel === channel);
  const hit =
    entries.find((e) => sameKey(e, channel, teamId, workspace)) ??
    entries.find((e) => sameKey(e, channel, null, workspace));
  return hit
    ? toHookPrefs(hit)
    : { workspace, model: null, effort: null, agentKind: null, permissionMode: null, teamId };
}

export function withSharedPrefOriginInStore(
  store: StoreFile,
  workspace: string,
  origin: SharedPrefOrigin | null,
): StoreFile {
  return withSharedOrigin(store, workspace, origin);
}

export function markSharedPrefsAdoptedInStore(
  store: StoreFile,
  channel: HookPrefsChannel,
): StoreFile {
  if (store.sharedAdopted?.[channel] === true) return store;
  const next: StoreFile = { ...store, sharedAdopted: { ...store.sharedAdopted, [channel]: true } };
  if (!adoptionPending(next)) delete next.releasedNames;
  return next;
}

export function listWorkspacePrefs(channel: HookPrefsStoreChannel): HookWorkspacePrefs[] {
  return listWorkspacePrefsFromStore(readStore(filePath()), channel);
}

export function getWorkspacePref(
  channel: HookPrefsStoreChannel,
  teamId: string | null,
  workspace: string,
): HookWorkspacePrefs {
  return getWorkspacePrefFromStore(readStore(filePath()), channel, teamId, workspace);
}

function applyWorkspacePrefPatch(store: StoreFile, channel: HookPrefsStoreChannel, teamId: string | null, workspace: string, patch: HookPrefsPatch) {
  const exact = store.entries.find((e) => sameKey(e, channel, teamId, workspace));
  const inherited =
    exact === undefined && teamId !== null
      ? store.entries.find((e) => sameKey(e, channel, null, workspace))
      : undefined;
  const current =
    exact ??
    (inherited
      ? { ...inherited, teamId }
      : ({
          channel,
          teamId,
          workspace,
          model: null,
          effort: null,
          agentKind: null,
          permissionMode: null,
        } satisfies WorkspacePrefsEntry));
  const rev = rowRev(current) + 1;
  const localBase = exact ?? inherited;
  const fullLocalAuthority =
    localBase !== undefined &&
    ((isDirtyRow(localBase) && localBase.dirtyPatch === undefined) ||
      (channel !== SHARED_PREFS_CHANNEL &&
        store.migrated[channel] !== true &&
        !isDirtyRow(localBase)));
  const dirtyPatch = fullLocalAuthority
    ? undefined
    : mergePatch(localBase && isDirtyRow(localBase) ? localBase.dirtyPatch : undefined, patch);
  const nextRow: WorkspacePrefsEntry = {
    ...current,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    ...(patch.agentKind !== undefined ? { agentKind: patch.agentKind } : {}),
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    ...(patch.worktreeMode !== undefined ? { worktreeMode: patch.worktreeMode } : {}),
    rev,
    dirty: true,
    dirtyPatch,
  };
  if (nextRow.worktreeMode === null) delete nextRow.worktreeMode;
  delete nextRow.renameTombstone;
  const rest = store.entries.filter((e) => !sameKey(e, channel, teamId, workspace));
  const entries =
    channel === SHARED_PREFS_CHANNEL && isBlankRow(nextRow) ? rest : [...rest, nextRow];
  if (exceedsPrefsCap(entries)) {
    throw new Error('too many workspace prefs entries');
  }
  const nextStore =
    channel === SHARED_PREFS_CHANNEL ? withSharedOrigin(store, workspace, editedOrigin(store)) : store;
  return {
    store: { ...nextStore, entries },
    prefs: entries.filter((e) => e.channel === channel).map(toHookPrefs),
    row: toHookPrefs(nextRow),
    rev,
  };
}

export function setWorkspacePref(
  channel: HookPrefsStoreChannel,
  teamId: string | null,
  workspace: string,
  patch: HookPrefsPatch,
): { prefs: HookWorkspacePrefs[]; row: HookWorkspacePrefs; rev: number } {
  const fp = filePath();
  const { store, ...result } = applyWorkspacePrefPatch(readStore(fp, true), channel, teamId, workspace, patch);
  writeStore(fp, store);
  return result;
}

export function applyWorkspacePrefPatchInStore(
  store: StoreFile,
  channel: HookPrefsStoreChannel,
  teamId: string | null,
  workspace: string,
  patch: HookPrefsPatch,
) {
  return applyWorkspacePrefPatch(store, channel, teamId, workspace, patch);
}

export function applyWorkspacePrefsBatchInStore(
  store: StoreFile,
  channel: HookPrefsChannel,
  updates: ReadonlyArray<{ teamId: string | null; workspace: string; patch: HookPrefsPatch }>,
): { store: StoreFile; changed: boolean } {
  let next = store;
  let changed = false;
  let failure: unknown = null;
  for (const { teamId, workspace, patch } of updates) {
    try {
      next = applyWorkspacePrefPatch(next, channel, teamId, workspace, patch).store;
      changed = true;
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure !== null && !changed) throw failure;
  return { store: next, changed };
}

export function setWorkspacePrefsBatch(
  channel: HookPrefsChannel,
  updates: ReadonlyArray<{ teamId: string | null; workspace: string; patch: HookPrefsPatch }>,
): boolean {
  if (updates.length === 0) return false;
  const fp = filePath();
  const { store, changed } = applyWorkspacePrefsBatchInStore(readStore(fp, true), channel, updates);
  if (changed) writeStore(fp, store);
  return changed;
}

function needsTeamTombstone(entries: WorkspacePrefsEntry[], row: WorkspacePrefsEntry): boolean {
  return (
    row.teamId !== null &&
    entries.some(
      (candidate) => sameKey(candidate, row.channel, null, row.workspace) && !isBlankRow(candidate),
    )
  );
}

function pruneRedundantBlankRows(entries: WorkspacePrefsEntry[]): WorkspacePrefsEntry[] {
  return entries.filter(
    (row) => !isBlankRow(row) || isDirtyRow(row) || needsTeamTombstone(entries, row),
  );
}

function shouldMirrorRow(row: WorkspacePrefsEntry): boolean {
  return isDirtyRow(row);
}

function samePrefs(row: WorkspacePrefsEntry, prefs: HookWorkspacePrefs): boolean {
  return (
    row.teamId === (prefs.teamId ?? null) &&
    row.workspace === prefs.workspace &&
    row.model === prefs.model &&
    row.effort === prefs.effort &&
    row.agentKind === prefs.agentKind &&
    row.permissionMode === prefs.permissionMode &&
    (row.worktreeMode ?? null) === (prefs.worktreeMode ?? null)
  );
}

export function markWorkspacePrefMirrored(
  channel: HookPrefsChannel,
  teamId: string | null,
  workspace: string,
  expectedRev: number,
): void {
  const fp = filePath();
  const store = readStore(fp, true);
  const current = store.entries.find((e) => sameKey(e, channel, teamId, workspace));
  if (!current || rowRev(current) !== expectedRev) return;
  if (isBlankRow(current)) {
    if (needsTeamTombstone(store.entries, current)) {
      writeStore(fp, {
        ...store,
        entries: store.entries.map((e) =>
          sameKey(e, channel, teamId, workspace) ? cleanRow(e) : e,
        ),
      });
      return;
    }
    const remaining = store.entries.filter((e) => !sameKey(e, channel, teamId, workspace));
    const otherChannels = remaining.filter((e) => e.channel !== channel);
    const currentChannel = remaining.filter((e) => e.channel === channel);
    writeStore(fp, {
      ...store,
      entries: [...otherChannels, ...pruneRedundantBlankRows(currentChannel)],
    });
    return;
  }
  if (!isDirtyRow(current)) return;
  writeStore(fp, {
    ...store,
    entries: store.entries.map((e) =>
      sameKey(e, channel, teamId, workspace) ? cleanRow(e) : e,
    ),
  });
}

export function replaceChannelWorkspacePrefs(
  channel: HookPrefsChannel,
  prefs: HookWorkspacePrefs[],
): HookWorkspacePrefs[] {
  const fp = filePath();
  const store = readStore(fp, true);
  const incoming: WorkspacePrefsEntry[] = [];
  for (const pref of prefs) {
    if (!HOOK_WORKSPACE_ALIAS_RE.test(pref.workspace)) continue;
    const teamId = pref.teamId === undefined || pref.teamId === null ? null : pref.teamId;
    if (teamId !== null && (teamId.length === 0 || teamId.length > 64)) continue;
    const row: WorkspacePrefsEntry = {
      channel,
      teamId,
      workspace: pref.workspace,
      model: isNullablePrefField(pref.model) ? pref.model : null,
      effort: isNullablePrefField(pref.effort) ? pref.effort : null,
      agentKind: isNullablePrefField(pref.agentKind) ? pref.agentKind : null,
      permissionMode: isNullablePrefField(pref.permissionMode) ? pref.permissionMode : null,
      rev: 0,
      dirty: false,
    };
    if (isBlankRow(row)) continue;
    incoming.push(row);
  }
  const kept = store.entries.filter((e) => e.channel !== channel);
  const entries = [...kept, ...incoming];
  if (exceedsPrefsCap(entries)) {
    throw new Error('too many workspace prefs entries');
  }
  writeStore(fp, { ...store, entries });
  return incoming.map(toHookPrefs);
}

function prefKey(teamId: string | null | undefined, workspace: string): string {
  return `${teamId ?? ''}::${workspace}`;
}

function serverRowForLocal(
  serverByKey: Map<string, WorkspacePrefsEntry>,
  row: Pick<WorkspacePrefsEntry, 'teamId' | 'workspace'>,
): WorkspacePrefsEntry | undefined {
  return (
    serverByKey.get(prefKey(row.teamId, row.workspace)) ??
    (row.teamId !== null ? serverByKey.get(prefKey(null, row.workspace)) : undefined)
  );
}

function asStoreRow(channel: HookPrefsChannel, pref: HookWorkspacePrefs): WorkspacePrefsEntry | null {
  if (!HOOK_WORKSPACE_ALIAS_RE.test(pref.workspace)) return null;
  const teamId = pref.teamId === undefined || pref.teamId === null ? null : pref.teamId;
  if (teamId !== null && (teamId.length === 0 || teamId.length > 64)) return null;
  return {
    channel,
    teamId,
    workspace: pref.workspace,
    model: isNullablePrefField(pref.model) ? pref.model : null,
    effort: isNullablePrefField(pref.effort) ? pref.effort : null,
    agentKind: isNullablePrefField(pref.agentKind) ? pref.agentKind : null,
    permissionMode: isNullablePrefField(pref.permissionMode) ? pref.permissionMode : null,
    rev: 0,
    dirty: false,
  };
}

export function importWorkspacePrefsIfNeeded(
  channel: HookPrefsChannel,
  serverPrefs: HookWorkspacePrefs[],
): void {
  const fp = filePath();
  const store = readStore(fp, true);
  if (store.migrated[channel] === true) return;
  const localKeys = new Set(
    store.entries.filter((e) => e.channel === channel).map((e) => prefKey(e.teamId, e.workspace)),
  );
  const serverByKey = new Map<string, WorkspacePrefsEntry>();
  const incoming: WorkspacePrefsEntry[] = [];
  for (const pref of serverPrefs) {
    const row = asStoreRow(channel, pref);
    if (row === null) continue;
    serverByKey.set(prefKey(row.teamId, row.workspace), row);
    if (localKeys.has(prefKey(row.teamId, row.workspace))) continue;
    incoming.push(row);
  }
  const combined = [
    ...store.entries.map((row) => {
      if (row.channel !== channel) return row;
      const dirtyRow = { ...row, dirty: true };
      return mergeDirtyRowWithServer(dirtyRow, serverRowForLocal(serverByKey, row));
    }),
    ...incoming,
  ];
  const channelRows = combined.filter((row) => row.channel === channel);
  const retainedChannelRows = new Set(pruneRedundantBlankRows(channelRows));
  const entries = combined.filter(
    (row) => row.channel !== channel || retainedChannelRows.has(row),
  );
  if (exceedsPrefsCap(entries)) {
    throw new Error('too many workspace prefs entries');
  }
  writeStore(fp, { ...store, migrated: { ...store.migrated, [channel]: true }, entries });
}

export function applyIncomingServerWorkspacePrefs(
  channel: HookPrefsChannel,
  serverPrefs: HookWorkspacePrefs[],
): HookWorkspacePrefs[] {
  const fp = filePath();
  const store = readStore(fp, true);
  const local = store.entries.filter((e) => e.channel === channel);
  const other = store.entries.filter((e) => e.channel !== channel);
  const serverByKey = new Map<string, WorkspacePrefsEntry>();
  for (const pref of serverPrefs) {
    const row = asStoreRow(channel, pref);
    if (row === null) continue;
    serverByKey.set(prefKey(row.teamId, row.workspace), row);
  }
  const nextChannel: WorkspacePrefsEntry[] = [];
  const seen = new Set<string>();
  for (const localRow of local) {
    const key = prefKey(localRow.teamId, localRow.workspace);
    seen.add(key);
    if (isDirtyRow(localRow)) {
      nextChannel.push(mergeDirtyRowWithServer(localRow, serverRowForLocal(serverByKey, localRow)));
      continue;
    }
    const serverRow = serverByKey.get(key);
    if (serverRow) {
      nextChannel.push({ ...serverRow, rev: rowRev(localRow), dirty: false });
      continue;
    }
    if (isBlankRow(localRow)) nextChannel.push(localRow);
  }
  for (const [key, serverRow] of serverByKey) {
    if (seen.has(key)) continue;
    nextChannel.push(serverRow);
  }
  const prunedChannel = pruneRedundantBlankRows(nextChannel);
  const entries = [...other, ...prunedChannel];
  if (exceedsPrefsCap(entries)) {
    throw new Error('too many workspace prefs entries');
  }
  writeStore(fp, { ...store, entries });
  const next = prunedChannel.map(toHookPrefs);
  try {
    if (clearWorkspaceProviderSourcesForRemoteModelChanges(channel, local.map(toHookPrefs), next)) {
      log.info(`workspace provider source cleared after remote model change (${channel})`);
    }
  } catch (err) {
    log.warn(
      `workspace provider source cleanup (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return next;
}

export interface WorkspacePrefsMirrorCandidate {
  prefs: HookWorkspacePrefs;
  rev: number;
}

export function pinWorkspacePrefForMirrorRetry(
  channel: HookPrefsChannel,
  teamId: string | null,
  workspace: string,
): void {
  const fp = filePath();
  const store = readStore(fp, true);
  const current = store.entries.find((row) => sameKey(row, channel, teamId, workspace));
  if (!current || !isDirtyRow(current) || current.dirtyPatch === undefined) return;
  const pinned = { ...current };
  delete pinned.dirtyPatch;
  writeStore(fp, {
    ...store,
    entries: store.entries.map((row) =>
      sameKey(row, channel, teamId, workspace) ? pinned : row,
    ),
  });
}

export function reconcileWorkspacePrefsForMirror(
  channel: HookPrefsChannel,
  serverPrefs: HookWorkspacePrefs[],
): WorkspacePrefsMirrorCandidate[] {
  if (readStore(filePath(), true).migrated[channel] === true) {
    applyIncomingServerWorkspacePrefs(channel, serverPrefs);
  } else {
    importWorkspacePrefsIfNeeded(channel, serverPrefs);
  }
  const channelRows = readStore(filePath(), true).entries.filter((row) => row.channel === channel);
  return channelRows
    .filter(shouldMirrorRow)
    .map((row) => ({ prefs: toHookPrefs(row), rev: rowRev(row) }));
}

export function isWorkspacePrefsMirrorCandidateCurrent(
  channel: HookPrefsChannel,
  candidate: WorkspacePrefsMirrorCandidate,
): boolean {
  const channelRows = readStore(filePath()).entries.filter((row) => row.channel === channel);
  const row = channelRows.find((entry) =>
    sameKey(entry, channel, candidate.prefs.teamId ?? null, candidate.prefs.workspace),
  );
  return (
    row !== undefined &&
    rowRev(row) === candidate.rev &&
    samePrefs(row, candidate.prefs) &&
    shouldMirrorRow(row)
  );
}

export function resolveWorkspacePrefOverrides(
  local: HookWorkspacePrefs | null,
  dispatched: {
    agentKind: string | null;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
  },
  migrated: boolean,
): {
  agentKind: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
} {
  const pick = (field: 'agentKind' | 'model' | 'effort' | 'permissionMode'): string | null => {
    const explicit = local?.[field] ?? null;
    if (explicit !== null) return explicit;
    return migrated ? null : dispatched[field];
  };
  return {
    agentKind: pick('agentKind'),
    model: pick('model'),
    effort: pick('effort'),
    permissionMode: pick('permissionMode'),
  };
}

export function moveWorkspacePrefsToRenamed(
  renames: ReadonlyArray<{ from: string; to: string }>,
): HookPrefsChannel[] {
  if (renames.length === 0) return [];
  const fp = filePath();
  const store = readStore(fp, true);
  let entries = store.entries;
  const touched = new Set<HookPrefsChannel>();
  let movedAny = false;
  const sharedOrigin = { ...store.sharedOrigin };
  for (const { from, to } of renames) {
    if (from === to || !HOOK_WORKSPACE_ALIAS_RE.test(to)) continue;
    const origin = sharedOrigin[from];
    if (origin !== undefined) {
      const targetConfigured = entries.some(
        (entry) => sameKey(entry, SHARED_PREFS_CHANNEL, null, to) && !isBlankRow(entry),
      );
      if (!targetConfigured && sharedOrigin[to] === undefined) sharedOrigin[to] = origin;
      delete sharedOrigin[from];
      movedAny = true;
    }
    for (const row of entries.filter((entry) => entry.workspace === from && !isBlankRow(entry))) {
      const target = entries.find((entry) => sameKey(entry, row.channel, row.teamId, to));
      const keepTarget =
        target !== undefined && !(isBlankRow(target) && target.renameTombstone === true);
      const tombstone: WorkspacePrefsEntry = {
        channel: row.channel,
        teamId: row.teamId,
        workspace: from,
        model: null,
        effort: null,
        agentKind: null,
        permissionMode: null,
        rev: rowRev(row) + 1,
        dirty: true,
        renameTombstone: true,
      };
      const moved: WorkspacePrefsEntry = {
        channel: row.channel,
        teamId: row.teamId,
        workspace: to,
        model: row.model,
        effort: row.effort,
        agentKind: row.agentKind,
        permissionMode: row.permissionMode,
        ...(row.worktreeMode != null ? { worktreeMode: row.worktreeMode } : {}),
        rev: (target ? rowRev(target) : 0) + 1,
        dirty: true,
      };
      const shared = row.channel === SHARED_PREFS_CHANNEL;
      entries = [
        ...entries.filter((entry) => entry !== row && (keepTarget || entry !== target)),
        ...(shared ? [] : [tombstone]),
        ...(keepTarget ? [] : [shared ? { ...moved, dirty: false } : moved]),
      ];
      movedAny = true;
      if (row.channel !== SHARED_PREFS_CHANNEL) touched.add(row.channel);
    }
  }
  if (!movedAny) return [];
  if (exceedsPrefsCap(entries)) {
    throw new Error('too many workspace prefs entries');
  }
  const next: StoreFile = { ...store, sharedOrigin, entries };
  if (Object.keys(sharedOrigin).length === 0) delete next.sharedOrigin;
  writeStore(fp, next);
  return [...touched];
}

export function clearWorkspacePrefsFor(names: readonly string[]): HookPrefsChannel[] {
  if (names.length === 0) return [];
  const fp = filePath();
  const store = readStore(fp, true);
  const released = new Set(names);
  const touched = new Set<HookPrefsChannel>();
  let changed = false;
  const entries: WorkspacePrefsEntry[] = [];
  for (const entry of store.entries) {
    if (!released.has(entry.workspace)) {
      entries.push(entry);
      continue;
    }
    if (entry.channel === SHARED_PREFS_CHANNEL) {
      changed = true;
      continue;
    }
    if (isBlankRow(entry)) {
      entries.push(entry);
      continue;
    }
    changed = true;
    touched.add(entry.channel);
    entries.push({
      channel: entry.channel,
      teamId: entry.teamId,
      workspace: entry.workspace,
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
      rev: rowRev(entry) + 1,
      dirty: true,
    });
  }
  const sharedOrigin = { ...store.sharedOrigin };
  for (const name of released) {
    if (sharedOrigin[name] !== undefined) {
      delete sharedOrigin[name];
      changed = true;
    }
  }
  const releasedNames = adoptionPending(store)
    ? [...new Set([...(store.releasedNames ?? []), ...released])].slice(-SHARED_ORIGIN_MAX)
    : [];
  if (releasedNames.length !== (store.releasedNames ?? []).length) changed = true;
  if (!changed) return [];
  const next: StoreFile = { ...store, sharedOrigin, entries };
  if (Object.keys(sharedOrigin).length === 0) delete next.sharedOrigin;
  if (releasedNames.length > 0) next.releasedNames = releasedNames;
  else delete next.releasedNames;
  writeStore(fp, next);
  return [...touched];
}

const hostPrefsStore = createOverrideSettingsFile<StoreFile>({
  filePath, defaults: { version: 1, migrated: {}, entries: [] },
  normalize: raw => raw as StoreFile,
  validateOverrides: raw => {
    if (raw.version !== undefined && raw.version !== 1 || raw.entries !== undefined && (!Array.isArray(raw.entries) || !raw.entries.every(isEntry))) throw new Error('Invalid workspace preferences');
    if (raw.migrated !== undefined && (!isSettingsRecord(raw.migrated) || Object.values(raw.migrated).some(value => typeof value !== 'boolean'))) throw new Error('Invalid migration state');
    if (raw.sharedAdopted !== undefined && (!isSettingsRecord(raw.sharedAdopted) || Object.values(raw.sharedAdopted).some(value => typeof value !== 'boolean'))) throw new Error('Invalid shared adoption state');
    if (raw.sharedOrigin !== undefined && (!isSettingsRecord(raw.sharedOrigin) || Object.entries(raw.sharedOrigin).some(([workspace, origin]) => !HOOK_WORKSPACE_ALIAS_RE.test(workspace) || (origin !== SHARED_PREF_EDITED && (!isChannel(origin) || origin === SHARED_PREFS_CHANNEL))))) throw new Error('Invalid shared preference origin');
    if (raw.releasedNames !== undefined && (!Array.isArray(raw.releasedNames) || raw.releasedNames.some(name => typeof name !== 'string' || !HOOK_WORKSPACE_ALIAS_RE.test(name)))) throw new Error('Invalid released workspace names');
    if (raw.legacyGlobalDefaultsCleared !== undefined && typeof raw.legacyGlobalDefaultsCleared !== 'boolean') throw new Error('Invalid legacy global defaults state');
  }, preserveUnreadableFile: true, maxBytes: 1024 * 1024,
  log: { info() {}, warn() {} }, label: 'hook-workspace-prefs',
});
export const getHostWorkspacePrefsStore = () => hostPrefsStore;
export function commitHostWorkspacePrefs(updates: Array<{ channel: HookPrefsStoreChannel; teamId: string | null; workspace: string; patch: HookPrefsPatch }>, options: OverrideSettingsCommitOptions) {
  return hostPrefsStore.commitAtomic(current => {
    let next = current.value;
    for (const update of updates) next = applyWorkspacePrefPatch(next, update.channel, update.teamId, update.workspace, update.patch).store;
    return next.sharedOrigin ? { set: { entries: next.entries, sharedOrigin: next.sharedOrigin } } : { set: { entries: next.entries }, clear: ['sharedOrigin'] };
  }, options);
}
export function commitHostSharedPrefEdited(workspace: string, options: OverrideSettingsCommitOptions) {
  return hostPrefsStore.commitAtomic(current => {
    const origin = editedOrigin(current.value);
    if ((current.value.sharedOrigin?.[workspace] ?? null) === origin) return {};
    const next = withSharedOrigin(current.value, workspace, origin);
    return next.sharedOrigin ? { set: { sharedOrigin: next.sharedOrigin } } : { clear: ['sharedOrigin'] };
  }, options);
}
