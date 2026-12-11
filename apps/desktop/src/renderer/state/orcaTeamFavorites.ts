import {
  parseOrcaLegacySavedTeams, parseOrcaSavedTeamsMutation,
  type OrcaSavedTeamsError, type OrcaSavedTeamsMutation, type OrcaSavedTeamsSnapshot,
} from '@cindy/maker-shared/orca-saved-teams';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { OrcaTeamFavorite, OrcaTeamFavoriteMember, OrcaTeamFavoriteWriteResult } from './orcaTeamFavorites.types';

export type { OrcaTeamFavorite, OrcaTeamFavoriteMember, OrcaTeamFavoriteWriteResult } from './orcaTeamFavorites.types';
export { MAX_ORCA_TEAM_FAVORITES, MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH } from '@cindy/maker-shared/orca-saved-teams';

const STORAGE_PREFIX = 'cindy.orcaTeamFavorites:';
const unavailable = { ok: false, reason: 'storage-unavailable' } as const;
const ownerChanged = { ok: false, reason: 'owner-changed' } as const;

interface FavoritesCache {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  api: Window['electronAPI']['orcaSavedTeams'];
  scope: string;
  snapshot?: OrcaSavedTeamsSnapshot;
  error?: OrcaSavedTeamsError;
  request?: Promise<OrcaTeamFavoriteWriteResult<OrcaSavedTeamsSnapshot>>;
  dirty: boolean;
  listeners: Set<() => void>;
  unsubscribe?: () => void;
}

let active: FavoritesCache | undefined;

subscribeDataOwnerGeneration(() => {
  active?.unsubscribe?.();
  active = undefined;
});

function cacheFor(ownerId: string | null): FavoritesCache | undefined {
  const owner = getDataOwnerGeneration();
  if (!ownerId || owner.dataOwnerId !== ownerId) return undefined;
  const api = window.electronAPI?.orcaSavedTeams;
  if (!api) return undefined;
  if (active?.api === api && isDataOwnerGenerationCurrent(active.owner)) return active;
  let scope: string;
  try {
    scope = window.electronAPI.workerPrefsOwnerScopeKey(ownerId);
  } catch {
    return undefined;
  }
  if (!/^[a-f0-9]{20}$/.test(scope)) return undefined;
  active?.unsubscribe?.();
  active = { owner, api, scope, listeners: new Set(), dirty: true };
  return active;
}

function isCurrent(cache: FavoritesCache): boolean {
  return active === cache && isDataOwnerGenerationCurrent(cache.owner);
}

function ipcOwner(cache: FavoritesCache) {
  return { scope: cache.scope, generation: cache.owner.generation };
}

function publish(cache: FavoritesCache, result: OrcaTeamFavoriteWriteResult<OrcaSavedTeamsSnapshot>) {
  if (!isCurrent(cache)) return;
  if (result.ok) {
    if (!cache.snapshot || result.value.revision >= cache.snapshot.revision) cache.snapshot = result.value;
    cache.error = undefined;
  } else cache.error = result;
  for (const listener of cache.listeners) listener();
}

async function importLegacy(cache: FavoritesCache): Promise<OrcaTeamFavoriteWriteResult<OrcaSavedTeamsSnapshot>> {
  const key = STORAGE_PREFIX + JSON.stringify(['v2', cache.scope]);
  return navigator.locks.request(key, async () => {
    if (!isCurrent(cache)) return ownerChanged;
    let raw: string | null;
    try { raw = window.localStorage.getItem(key); } catch { return { ok: false, reason: 'legacy-read-denied' }; }
    const source = raw === null ? { kind: 'missing' } as const : { kind: 'present', raw } as const;
    const parsed = parseOrcaLegacySavedTeams(source);
    if (!parsed.ok) return parsed;
    const result = await cache.api.apply(ipcOwner(cache), { kind: 'import', source });
    return result.ok ? { ok: true, value: result.snapshot } : result;
  });
}

function refresh(cache: FavoritesCache): Promise<OrcaTeamFavoriteWriteResult<OrcaSavedTeamsSnapshot>> {
  if (cache.request) return cache.request;
  cache.dirty = false;
  cache.request = (async () => {
    try {
      const result = await cache.api.get(ipcOwner(cache));
      if (!isCurrent(cache)) return ownerChanged;
      if (!result.ok) return result;
      if (result.canImport && !result.snapshot.legacyImport) return await importLegacy(cache);
      return { ok: true as const, value: result.snapshot };
    } catch {
      return unavailable;
    }
  })().then(result => {
    cache.request = undefined;
    if (!isCurrent(cache)) return ownerChanged;
    publish(cache, result);
    if (cache.dirty && cache.listeners.size) void refresh(cache);
    return result;
  });
  return cache.request;
}

export function listOrcaTeamFavorites(ownerId: string | null): OrcaTeamFavorite[] {
  return [...(cacheFor(ownerId)?.snapshot?.favorites ?? [])];
}

export function readOrcaTeamFavoritesStatus(ownerId: string | null): { ready: boolean; error?: OrcaSavedTeamsError['reason'] } {
  const cache = cacheFor(ownerId);
  return { ready: !!cache?.snapshot, error: cache ? cache.error?.reason : 'storage-unavailable' };
}

export function subscribeOrcaTeamFavorites(ownerId: string | null, listener: () => void): () => void {
  const cache = cacheFor(ownerId);
  if (!cache) return () => {};
  cache.listeners.add(listener);
  cache.unsubscribe ??= cache.api.onChanged(() => {
    if (!isCurrent(cache)) return;
    cache.dirty = true;
    void refresh(cache);
  });
  void refresh(cache);
  return () => {
    cache.listeners.delete(listener);
    if (!cache.listeners.size) {
      cache.unsubscribe?.();
      cache.unsubscribe = undefined;
    }
  };
}

type FavoriteAction =
  | { kind: 'add'; name: string; members: readonly OrcaTeamFavoriteMember[] }
  | { kind: 'overwrite'; id: string; members: readonly OrcaTeamFavoriteMember[] }
  | { kind: 'rename'; id: string; name: string }
  | { kind: 'delete'; id: string };

async function mutate(ownerId: string | null, action: FavoriteAction): Promise<OrcaTeamFavoriteWriteResult<OrcaTeamFavorite | undefined>> {
  if (ownerId !== null && ownerId !== getDataOwnerGeneration().dataOwnerId) return ownerChanged;
  const cache = cacheFor(ownerId);
  if (!cache) return unavailable;
  const visible = cache.snapshot;
  if (!visible || cache.error) {
    const result = await refresh(cache);
    if (!result.ok) return result;
  }
  if (!isCurrent(cache)) return ownerChanged;
  const entry = action.kind === 'add' ? undefined
    : (visible ?? cache.snapshot)?.favorites.find(team => team.id === action.id);
  if (action.kind !== 'add' && !entry) return { ok: false, reason: 'not-found' };
  const mutation: OrcaSavedTeamsMutation = action.kind === 'add' ? action : { ...action, expectedRevision: entry!.revision };
  const parsed = parseOrcaSavedTeamsMutation(mutation);
  if (!parsed) return { ok: false, reason: 'invalid-input' };
  try {
    const result = await cache.api.apply(ipcOwner(cache), parsed);
    if (!isCurrent(cache)) return ownerChanged;
    if (!result.ok) {
      if (result.reason === 'conflict' || result.reason === 'not-found') void refresh(cache);
      return result;
    }
    publish(cache, { ok: true, value: result.snapshot });
    return { ok: true, value: result.snapshot.favorites.find(team => team.id === result.valueId) };
  } catch {
    return unavailable;
  }
}

export async function saveOrcaTeamFavorite(
  ownerId: string | null,
  input: { name: string; members: readonly OrcaTeamFavoriteMember[]; id?: string },
): Promise<OrcaTeamFavoriteWriteResult<OrcaTeamFavorite>> {
  const intent = parseOrcaSavedTeamsMutation({ kind: 'add', name: input.name.trim(), members: input.members });
  if (!intent || intent.kind !== 'add') return { ok: false, reason: 'invalid-input' };
  const result = await mutate(ownerId, input.id === undefined ? intent : { kind: 'overwrite', id: input.id, members: input.members });
  if (!result.ok) return result;
  return result.value ? { ok: true, value: result.value } : unavailable;
}

export async function renameOrcaTeamFavorite(
  ownerId: string | null, id: string, name: string,
): Promise<OrcaTeamFavoriteWriteResult<OrcaTeamFavorite>> {
  const result = await mutate(ownerId, { kind: 'rename', id, name: name.trim() });
  if (!result.ok) return result;
  return result.value ? { ok: true, value: result.value } : unavailable;
}

export async function removeOrcaTeamFavorite(ownerId: string | null, id: string): Promise<OrcaTeamFavoriteWriteResult<void>> {
  const result = await mutate(ownerId, { kind: 'delete', id });
  return result.ok ? { ok: true, value: undefined } : result;
}
