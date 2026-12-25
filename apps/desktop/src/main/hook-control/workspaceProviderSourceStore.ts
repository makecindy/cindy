import fs from 'node:fs';
import path from 'node:path';

import {
  HOOK_WORKSPACE_ALIAS_RE,
  type HookWorkspaceProviderSourceEntry,
} from '../../shared/hookControlIpc.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile, type OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type HookProviderChannel = HookWorkspaceProviderSourceEntry['channel'];
export type WorkspaceProviderSourceEntry = HookWorkspaceProviderSourceEntry & { adoptionProof?: string };

export interface WorkspaceProviderSourceStoreFile {
  entries: WorkspaceProviderSourceEntry[];
  editedProofs?: Record<string, string>;
}

type StoreFile = WorkspaceProviderSourceStoreFile;

const FILE_NAME = 'hook-workspace-provider-source.json';
const PROOF_RE = /^[a-f0-9]{64}$/;
const EDITED_PROOFS_MAX = 4096;

function filePath(): string {
  return ownerScopedImUserDataPath(FILE_NAME);
}

function isEditedProofs(raw: unknown): raw is Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const entries = Object.entries(raw as Record<string, unknown>);
  return (
    entries.length <= EDITED_PROOFS_MAX &&
    entries.every(
      ([workspace, proof]) =>
        HOOK_WORKSPACE_ALIAS_RE.test(workspace) && typeof proof === 'string' && PROOF_RE.test(proof),
    )
  );
}

function isEntry(raw: unknown): raw is WorkspaceProviderSourceEntry {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    (r.channel === 'slack' ||
      r.channel === 'telegram' ||
      r.channel === 'x' ||
      r.channel === 'feishu' ||
      r.channel === 'shared') &&
    (r.teamId === null || (typeof r.teamId === 'string' && r.teamId.length > 0 && r.teamId.length <= 64)) &&
    typeof r.workspace === 'string' &&
    HOOK_WORKSPACE_ALIAS_RE.test(r.workspace) &&
    typeof r.providerId === 'string' &&
    r.providerId.length > 0 &&
    r.providerId.length <= 128 &&
    (r.agentDeviceId == null || (typeof r.agentDeviceId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(r.agentDeviceId))) &&
    (r.modelGroup == null || (typeof r.modelGroup === 'string' && r.modelGroup.length > 0 && r.modelGroup.length <= 128)) &&
    (r.adoptionProof === undefined || (typeof r.adoptionProof === 'string' && PROOF_RE.test(r.adoptionProof)))
  );
}

function readStoreFile(fp: string, forWrite = false): StoreFile {
  let rawText: string | null;
  try {
    rawText = readAtomicFileSync(fp, { repair: false });
  } catch (err) {
    if (forWrite) throw err;
    return { entries: [] };
  }
  if (rawText === null) return { entries: [] };
  try {
    const raw: unknown = JSON.parse(rawText);
    if (!raw || typeof raw !== 'object') return { entries: [] };
    const doc = raw as Record<string, unknown>;
    const entries = Array.isArray(doc.entries) ? doc.entries.filter(isEntry) : [];
    const editedProofs: Record<string, string> = {};
    if (doc.editedProofs && typeof doc.editedProofs === 'object' && !Array.isArray(doc.editedProofs)) {
      let count = 0;
      for (const [workspace, proof] of Object.entries(doc.editedProofs as Record<string, unknown>)) {
        if (count >= EDITED_PROOFS_MAX) break;
        if (HOOK_WORKSPACE_ALIAS_RE.test(workspace) && typeof proof === 'string' && PROOF_RE.test(proof)) {
          editedProofs[workspace] = proof;
          count += 1;
        }
      }
    }
    return Object.keys(editedProofs).length > 0 ? { entries, editedProofs } : { entries };
  } catch {
    return { entries: [] };
  }
}

function writeStoreFile(
  fp: string,
  entries: WorkspaceProviderSourceEntry[],
  editedProofs?: Record<string, string>,
): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  const doc: StoreFile =
    editedProofs && Object.keys(editedProofs).length > 0 ? { entries, editedProofs } : { entries };
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf-8');
  fs.renameSync(tmp, fp);
}

const sameKey = (
  e: WorkspaceProviderSourceEntry,
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
): boolean => e.channel === channel && e.teamId === teamId && e.workspace === workspace;

function publicRoutes(entries: WorkspaceProviderSourceEntry[]): HookWorkspaceProviderSourceEntry[] {
  return entries.map(({ adoptionProof: _proof, ...entry }) => entry);
}

export function listWorkspaceProviderSources(): WorkspaceProviderSourceEntry[] {
  return publicRoutes(readStoreFile(filePath()).entries);
}

export function getWorkspaceProviderSource(
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
): string | null {
  return getWorkspaceProviderRoute(channel, teamId, workspace)?.providerId ?? null;
}

export function findWorkspaceProviderRoute(
  entries: readonly WorkspaceProviderSourceEntry[],
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
): WorkspaceProviderSourceEntry | null {
  return (
    entries.find((e) => sameKey(e, channel, teamId, workspace)) ??
    entries.find((e) => sameKey(e, channel, null, workspace)) ??
    null
  );
}

export function applyWorkspaceProviderSourceEntry(
  entries: readonly WorkspaceProviderSourceEntry[],
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
  providerId: string | null,
  agentDeviceId?: string | null,
  modelGroup?: string | null,
): WorkspaceProviderSourceEntry[] {
  const rest = entries.filter((e) => !sameKey(e, channel, teamId, workspace));
  const trimmedGroup = typeof modelGroup === 'string' && modelGroup.trim() ? modelGroup.trim() : null;
  return providerId === null
    ? rest
    : [
        ...rest,
        {
          channel,
          teamId,
          workspace,
          providerId,
          ...(agentDeviceId ? { agentDeviceId } : {}),
          ...(trimmedGroup ? { modelGroup: trimmedGroup } : {}),
        },
      ];
}

export function getWorkspaceProviderRoute(
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
): WorkspaceProviderSourceEntry | null {
  return findWorkspaceProviderRoute(listWorkspaceProviderSources(), channel, teamId, workspace);
}

export function setWorkspaceProviderSource(
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
  providerId: string | null,
  agentDeviceId?: string | null,
  modelGroup?: string | null,
): WorkspaceProviderSourceEntry[] {
  const fp = filePath();
  const store = readStoreFile(fp, true);
  const next = applyWorkspaceProviderSourceEntry(
    store.entries,
    channel,
    teamId,
    workspace,
    providerId,
    agentDeviceId,
    modelGroup,
  );
  const editedProofs = store.editedProofs ? { ...store.editedProofs } : undefined;
  if (editedProofs && channel === 'shared' && teamId === null) delete editedProofs[workspace];
  writeStoreFile(fp, next, editedProofs);
  return publicRoutes(next);
}

interface WorkspaceRouteRow {
  workspace: string;
  teamId?: string | null;
  agentKind: string | null;
  model: string | null;
}

export function clearWorkspaceProviderSourcesForRemoteModelChanges(
  channel: HookProviderChannel,
  before: readonly WorkspaceRouteRow[],
  after: readonly WorkspaceRouteRow[],
): WorkspaceProviderSourceEntry[] | null {
  const keyOf = (row: { teamId?: string | null; workspace: string }): string =>
    `${row.teamId ?? ''}::${row.workspace}`;
  const routeOf = (row: WorkspaceRouteRow): string =>
    JSON.stringify([row.agentKind ?? null, row.model ?? null]);
  const routeBefore = new Map(before.map((row) => [keyOf(row), routeOf(row)] as const));
  const routeAfter = new Map(after.map((row) => [keyOf(row), routeOf(row)] as const));
  const empty = JSON.stringify([null, null]);
  const changed = (e: WorkspaceProviderSourceEntry): boolean =>
    (routeBefore.get(keyOf(e)) ?? empty) !== (routeAfter.get(keyOf(e)) ?? empty);
  const fp = filePath();
  const store = readStoreFile(fp, true);
  const entries = store.entries;
  const next = entries.filter((e) => e.channel !== channel || !changed(e));
  if (next.length === entries.length) return null;
  const editedProofs = store.editedProofs ? { ...store.editedProofs } : undefined;
  if (editedProofs && channel === 'shared') {
    for (const entry of entries) {
      if (entry.channel === channel && changed(entry)) delete editedProofs[entry.workspace];
    }
  }
  writeStoreFile(fp, next, editedProofs);
  return publicRoutes(next);
}

export function moveWorkspaceProviderSourcesToRenamed(
  renames: ReadonlyArray<{ from: string; to: string }>,
): WorkspaceProviderSourceEntry[] | null {
  if (renames.length === 0) return null;
  const fp = filePath();
  const store = readStoreFile(fp, true);
  let entries = store.entries;
  const editedProofs = store.editedProofs ? { ...store.editedProofs } : undefined;
  let changed = false;
  for (const { from, to } of renames) {
    if (from === to || !HOOK_WORKSPACE_ALIAS_RE.test(to)) continue;
    if (editedProofs && editedProofs[from] !== undefined) {
      delete editedProofs[from];
      changed = true;
    }
    for (const row of entries.filter((entry) => entry.workspace === from)) {
      const hasTarget = entries.some((entry) => sameKey(entry, row.channel, row.teamId, to));
      const { adoptionProof: _proof, ...rest } = row;
      entries = [
        ...entries.filter((entry) => entry !== row),
        ...(hasTarget ? [] : [{ ...rest, workspace: to }]),
      ];
      changed = true;
    }
  }
  if (!changed) return null;
  writeStoreFile(fp, entries, editedProofs);
  return publicRoutes(entries);
}

export function clearWorkspaceProviderSourcesFor(
  names: readonly string[],
): WorkspaceProviderSourceEntry[] | null {
  if (names.length === 0) return null;
  const fp = filePath();
  const store = readStoreFile(fp, true);
  const entries = store.entries;
  const released = new Set(names);
  const kept = entries.filter((entry) => !released.has(entry.workspace));
  const editedProofs = store.editedProofs ? { ...store.editedProofs } : undefined;
  let proofsChanged = false;
  if (editedProofs) {
    for (const name of released) {
      if (editedProofs[name] !== undefined) {
        delete editedProofs[name];
        proofsChanged = true;
      }
    }
  }
  if (kept.length === entries.length && !proofsChanged) return null;
  writeStoreFile(fp, kept, editedProofs);
  return publicRoutes(kept);
}

const hostSourceStore = createOverrideSettingsFile<StoreFile>({
  filePath, defaults: { entries: [] }, normalize: raw => raw as StoreFile,
  preserveUnreadableFile: true, maxBytes: 1024 * 1024,
  validateOverrides: raw => {
    if (raw.entries !== undefined && (!Array.isArray(raw.entries) || raw.entries.length > 256 || !raw.entries.every(isEntry))) throw new Error('Invalid workspace sources');
    if (raw.editedProofs !== undefined && !isEditedProofs(raw.editedProofs)) throw new Error('Invalid edited proofs');
  }, log: { info() {}, warn() {} }, label: 'hook-workspace-provider-source',
});
export const getHostWorkspaceProviderSourceStore = () => hostSourceStore;
export function commitHostWorkspaceProviderSources(entries: WorkspaceProviderSourceEntry[], options: OverrideSettingsCommitOptions) {
  return hostSourceStore.commitAtomic(current => ({ set: { entries: entries.map(row => ({
    ...current.value.entries.find(old => sameKey(old, row.channel, row.teamId, row.workspace)), ...row,
  })) } }), options);
}
