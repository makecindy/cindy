import { checkHostIpcValue } from './hostIpcRegistry.js';
import {
  ORCA_LEGACY_SAVED_TEAMS_SCHEMA, ORCA_SAVED_TEAMS_FAILURES, ORCA_SAVED_TEAMS_MUTATION_SCHEMA,
  ORCA_SAVED_TEAMS_SNAPSHOT_SCHEMA, MAX_ORCA_TEAM_FAVORITES,
} from './orcaSavedTeamsSchemas.js';

export {
  MAX_ORCA_TEAM_FAVORITES, MAX_ORCA_TEAM_FAVORITE_MEMBERS, MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH,
  ORCA_SAVED_TEAMS_FAILURES,
} from './orcaSavedTeamsSchemas.js';

export interface OrcaTeamFavoriteMember {
  role: string;
  botId?: string;
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  modelGroup?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  providerId: string | null;
  workerPermissionMode?: 'auto' | 'bypassPermissions';
  followsWorkerPermissionDefault?: true;
  executionDeviceId?: string;
  agentDeviceId?: string | null;
  workingDir?: string;
  projectPath?: string;
  worktree?: { sourceBranch: string };
  workerDialogue?: true;
}

export interface OrcaTeamFavorite {
  id: string;
  name: string;
  createdAt: number;
  members: readonly OrcaTeamFavoriteMember[];
}

export interface OrcaSavedTeam extends OrcaTeamFavorite { revision: number }
export interface OrcaSavedTeamsSnapshot {
  revision: number;
  favorites: readonly OrcaSavedTeam[];
  legacyImport: { importedCount: number } | null;
}

export type OrcaLegacySavedTeamsSource =
  | { kind: 'missing' }
  | { kind: 'present'; raw: string };

export type OrcaSavedTeamsMutation =
  | { kind: 'add'; name: string; members: readonly OrcaTeamFavoriteMember[] }
  | { kind: 'rename'; id: string; expectedRevision: number; name: string }
  | { kind: 'overwrite'; id: string; expectedRevision: number; members: readonly OrcaTeamFavoriteMember[] }
  | { kind: 'delete'; id: string; expectedRevision: number }
  | { kind: 'import'; source: OrcaLegacySavedTeamsSource };

export interface OrcaSavedTeamsOwner {
  scope: string;
  generation: number;
}

export type OrcaSavedTeamsFailure = typeof ORCA_SAVED_TEAMS_FAILURES[number];
export type OrcaSavedTeamsError = { ok: false; reason: OrcaSavedTeamsFailure };
export type OrcaSavedTeamsReadResult =
  | { ok: true; snapshot: OrcaSavedTeamsSnapshot; canImport: boolean }
  | OrcaSavedTeamsError;
export type OrcaSavedTeamsApplyResult =
  | { ok: true; snapshot: OrcaSavedTeamsSnapshot; valueId?: string }
  | OrcaSavedTeamsError;

export function parseOrcaSavedTeamsMutation(input: unknown): OrcaSavedTeamsMutation | undefined {
  const raw = input as OrcaSavedTeamsMutation | null;
  if (checkHostIpcValue(ORCA_SAVED_TEAMS_MUTATION_SCHEMA, input)) return undefined;
  if (!raw || ('members' in raw && !raw.members.length)
    || ('expectedRevision' in raw && (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1))) return undefined;
  return 'name' in raw ? { ...raw, name: raw.name.trim() } : raw;
}

export function parseOrcaLegacySavedTeams(source: OrcaLegacySavedTeamsSource):
  | { ok: true; favorites: OrcaTeamFavorite[] } | OrcaSavedTeamsError {
  if (source.kind === 'missing') return { ok: true, favorites: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(source.raw); } catch { return { ok: false, reason: 'legacy-invalid' }; }
  if (!parsed || typeof parsed !== 'object' || !('version' in parsed)) return { ok: false, reason: 'legacy-invalid' };
  if (parsed.version !== 1) return { ok: false, reason: 'unsupported-version' };
  if (checkHostIpcValue(ORCA_LEGACY_SAVED_TEAMS_SCHEMA, parsed)) return { ok: false, reason: 'legacy-invalid' };
  const { favorites } = parsed as { version: 1; favorites: OrcaTeamFavorite[] };
  if (new Set(favorites.map(item => item.id)).size !== favorites.length ||
    favorites.some(item => !item.members.length || !Number.isSafeInteger(item.createdAt) || item.createdAt < 0))
    return { ok: false, reason: 'legacy-invalid' };
  return { ok: true, favorites };
}

export function parseOrcaSavedTeamsSnapshot(raw: unknown): OrcaSavedTeamsSnapshot {
  if (checkHostIpcValue(ORCA_SAVED_TEAMS_SNAPSHOT_SCHEMA, raw)) throw new Error('Invalid saved teams snapshot');
  const snapshot = raw as OrcaSavedTeamsSnapshot;
  const { revision, favorites, legacyImport } = snapshot;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
    (legacyImport !== null && (revision === 0 || legacyImport.importedCount < 0 || legacyImport.importedCount > MAX_ORCA_TEAM_FAVORITES)) ||
    new Set(favorites.map(team => team.id)).size !== favorites.length ||
    favorites.some(team => !team.members.length || !Number.isSafeInteger(team.createdAt) || team.createdAt < 0 ||
      !Number.isSafeInteger(team.revision) || team.revision < 1 || team.revision > revision)) {
    throw new Error('Invalid saved teams snapshot');
  }
  return snapshot;
}
