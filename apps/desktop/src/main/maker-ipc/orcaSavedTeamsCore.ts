import { randomUUID } from 'node:crypto';
import {
  MAX_ORCA_TEAM_FAVORITES, parseOrcaLegacySavedTeams, parseOrcaSavedTeamsMutation,
  type OrcaSavedTeam, type OrcaSavedTeamsApplyResult, type OrcaSavedTeamsError,
  type OrcaSavedTeamsReadResult, type OrcaSavedTeamsSnapshot,
} from '@cindy/maker-shared/orca-saved-teams';

export interface OrcaSavedTeamsTransaction {
  next?: OrcaSavedTeamsSnapshot;
  result: OrcaSavedTeamsApplyResult;
}

export interface OrcaSavedTeamsRepository {
  read(): Promise<OrcaSavedTeamsSnapshot>;
  transact(mutate: (current: OrcaSavedTeamsSnapshot) => OrcaSavedTeamsTransaction, assertWritable?: () => void): Promise<OrcaSavedTeamsApplyResult>;
}

export function emptyOrcaSavedTeamsSnapshot(): OrcaSavedTeamsSnapshot {
  return { revision: 0, favorites: [], legacyImport: null };
}

export interface OrcaSavedTeamsService {
  get(): Promise<OrcaSavedTeamsReadResult>;
  apply(input: unknown, assertWritable?: () => void): Promise<OrcaSavedTeamsApplyResult>;
}

export function createOrcaSavedTeamsService(options: {
  repository: OrcaSavedTeamsRepository;
  current(): boolean;
  canImport: boolean;
  onChange?(revision: number): void;
}): OrcaSavedTeamsService {
  const { repository, current, canImport } = options;
  const ownerChanged = { ok: false, reason: 'owner-changed' } as const;
  const storageUnavailable = { ok: false, reason: 'storage-unavailable' } as const;
  return {
    async get() {
      if (!current()) return ownerChanged;
      try {
        const snapshot = await repository.read();
        return current() ? { ok: true, snapshot, canImport } : ownerChanged;
      } catch {
        return current() ? storageUnavailable : ownerChanged;
      }
    },
    async apply(input, assertWritable) {
      if (!current()) return ownerChanged;
      const operation = parseOrcaSavedTeamsMutation(input);
      if (!operation) return { ok: false, reason: 'invalid-input' };
      if (operation.kind === 'import' && !canImport) return { ok: false, reason: 'import-not-allowed' };
      let notification: number | undefined;
      let result: OrcaSavedTeamsApplyResult;
      try {
        result = await repository.transact(snapshot => {
          if (!current()) return { result: ownerChanged };
          const fail = (reason: OrcaSavedTeamsError['reason']): OrcaSavedTeamsTransaction => ({ result: { ok: false, reason } });
          const revision = snapshot.revision + 1;
          if (!Number.isSafeInteger(revision)) return fail('storage-unavailable');
          const commit = (favorites: readonly OrcaSavedTeam[], legacyImport = snapshot.legacyImport, valueId?: string) => {
            const next = { revision, favorites, legacyImport };
            notification = revision;
            return { next, result: { ok: true as const, snapshot: next, ...(valueId ? { valueId } : {}) } };
          };
          if (operation.kind === 'import') {
            if (snapshot.legacyImport) return { result: { ok: true, snapshot } };
            const legacy = parseOrcaLegacySavedTeams(operation.source);
            if (!legacy.ok) return { result: legacy };
            const byId = new Set(snapshot.favorites.map(team => team.id));
            if (legacy.favorites.some(team => byId.has(team.id))) return fail('conflict');
            if (snapshot.favorites.length + legacy.favorites.length > MAX_ORCA_TEAM_FAVORITES) return fail('limit');
            return commit([...snapshot.favorites, ...legacy.favorites.map(team => ({ ...team, revision }))],
              { importedCount: legacy.favorites.length });
          }
          if (operation.kind === 'add') {
            if (snapshot.favorites.length >= MAX_ORCA_TEAM_FAVORITES) return fail('limit');
            const id = randomUUID();
            return commit([{ id, createdAt: Date.now(), name: operation.name, members: operation.members, revision },
              ...snapshot.favorites], undefined, id);
          }
          const selected = snapshot.favorites.find(team => team.id === operation.id);
          if (!selected) return fail('not-found');
          if (selected.revision !== operation.expectedRevision) return fail('conflict');
          if (operation.kind === 'delete') return commit(snapshot.favorites.filter(team => team.id !== operation.id));
          const replacement = operation.kind === 'rename'
            ? { ...selected, name: operation.name, revision }
            : { ...selected, members: operation.members, revision };
          return commit(snapshot.favorites.map(team => team.id === operation.id ? replacement : team), undefined, selected.id);
        }, assertWritable);
      } catch {
        return current() ? storageUnavailable : ownerChanged;
      }
      if (result.ok && notification !== undefined && current()) options.onChange?.(notification);
      return current() ? result : ownerChanged;
    },
  };
}
