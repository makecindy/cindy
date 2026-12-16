import fs from 'node:fs';
import path from 'node:path';

import {
  HOOK_WORKSPACE_ALIAS_RE,
  type HookWorkspaceProviderSourceEntry,
} from '../../shared/hookControlIpc.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile, type OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';

export type HookProviderChannel = HookWorkspaceProviderSourceEntry['channel'];
export type WorkspaceProviderSourceEntry = HookWorkspaceProviderSourceEntry & { adoptionProof?: string };

interface StoreFile {
  entries: WorkspaceProviderSourceEntry[];
}

const FILE_NAME = 'hook-workspace-provider-source.json';

function filePath(): string {
  return ownerScopedImUserDataPath(FILE_NAME);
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
    (r.modelGroup == null || (typeof r.modelGroup === 'string' && r.modelGroup.length > 0 && r.modelGroup.length <= 128))
  );
}

function readFileEntries(fp: string): WorkspaceProviderSourceEntry[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(fp, 'utf-8'));
    const entries = (raw as StoreFile | null)?.entries;
    if (!Array.isArray(entries)) return [];
    return entries.filter(isEntry);
  } catch {
    return [];
  }
}

function writeFileEntries(fp: string, entries: WorkspaceProviderSourceEntry[]): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ entries } satisfies StoreFile, null, 2), 'utf-8');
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
  return publicRoutes(readFileEntries(filePath()));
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
  const next = applyWorkspaceProviderSourceEntry(
    readFileEntries(fp),
    channel,
    teamId,
    workspace,
    providerId,
    agentDeviceId,
    modelGroup,
  );
  writeFileEntries(fp, next);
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
  const entries = readFileEntries(fp);
  const next = entries.filter((e) => e.channel !== channel || !changed(e));
  if (next.length === entries.length) return null;
  writeFileEntries(fp, next);
  return publicRoutes(next);
}

export function moveWorkspaceProviderSourcesToRenamed(
  renames: ReadonlyArray<{ from: string; to: string }>,
): WorkspaceProviderSourceEntry[] | null {
  if (renames.length === 0) return null;
  const fp = filePath();
  let entries = readFileEntries(fp);
  let changed = false;
  for (const { from, to } of renames) {
    if (from === to || !HOOK_WORKSPACE_ALIAS_RE.test(to)) continue;
    for (const row of entries.filter((entry) => entry.workspace === from)) {
      const hasTarget = entries.some((entry) => sameKey(entry, row.channel, row.teamId, to));
      entries = [
        ...entries.filter((entry) => entry !== row),
        ...(hasTarget ? [] : [{ ...row, workspace: to }]),
      ];
      changed = true;
    }
  }
  if (!changed) return null;
  writeFileEntries(fp, entries);
  return publicRoutes(entries);
}

export function clearWorkspaceProviderSourcesFor(
  names: readonly string[],
): WorkspaceProviderSourceEntry[] | null {
  if (names.length === 0) return null;
  const fp = filePath();
  const entries = readFileEntries(fp);
  const released = new Set(names);
  const kept = entries.filter((entry) => !released.has(entry.workspace));
  if (kept.length === entries.length) return null;
  writeFileEntries(fp, kept);
  return publicRoutes(kept);
}

const hostSourceStore = createOverrideSettingsFile<StoreFile>({
  filePath, defaults: { entries: [] }, normalize: raw => raw as StoreFile,
  preserveUnreadableFile: true, maxBytes: 1024 * 1024,
  validateOverrides: raw => {
    if (raw.entries !== undefined && (!Array.isArray(raw.entries) || raw.entries.length > 256 || !raw.entries.every(isEntry))) throw new Error('Invalid workspace sources');
  }, log: { info() {}, warn() {} }, label: 'hook-workspace-provider-source',
});
export const getHostWorkspaceProviderSourceStore = () => hostSourceStore;
export function commitHostWorkspaceProviderSources(entries: WorkspaceProviderSourceEntry[], options: OverrideSettingsCommitOptions) {
  return hostSourceStore.commitAtomic(current => ({ set: { entries: entries.map(row => ({
    ...current.value.entries.find(old => sameKey(old, row.channel, row.teamId, row.workspace)), ...row,
  })) } }), options);
}
