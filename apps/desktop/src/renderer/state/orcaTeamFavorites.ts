import { z } from 'zod';
import { ORCA_WORKER_PERMISSION_MODES } from '../../shared/orca-worker-permission-mode';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import type { OrcaTeamFavorite, OrcaTeamFavoriteMember, OrcaTeamFavoriteWriteResult } from './orcaTeamFavorites.types';
import { persistentWorkerRoleOwnerKey } from './workerCreationPrefs';

export type { OrcaTeamFavorite, OrcaTeamFavoriteMember, OrcaTeamFavoriteWriteResult } from './orcaTeamFavorites.types';

const STORAGE_PREFIX = 'cindy.orcaTeamFavorites:';
const STORAGE_VERSION = 1;
const MAX_V1_FAVORITE_MEMBERS = 20;
const CHANGE_EVENT = 'cindy:orca-team-favorites-changed';
const log = createLogger('OrcaTeamFavorites');

export const MAX_ORCA_TEAM_FAVORITES = 50;
export const MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH = 120;

const optionalText = z.string().min(1).optional();
const memberSchema = z.object({
  role: z.string().min(1),
  botId: optionalText,
  agent: z.enum(['claude-code', 'codex', 'pi', 'acp']),
  model: z.string(),
  modelGroup: optionalText,
  effort: z.string().optional(),
  fast: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  providerId: z.string().min(1).nullable(),
  workerPermissionMode: z.enum(ORCA_WORKER_PERMISSION_MODES).optional(),
  followsWorkerPermissionDefault: z.literal(true).optional(),
  executionDeviceId: optionalText,
  agentDeviceId: optionalText.nullable(),
  workingDir: optionalText,
  projectPath: optionalText,
  worktree: z.object({ sourceBranch: z.string().min(1) }).optional(),
  workerDialogue: z.literal(true).optional(),
}) satisfies z.ZodType<OrcaTeamFavoriteMember>;

const nameSchema = z.string().trim().min(1).max(MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH);
const favoriteInputSchema = z.object({
  name: nameSchema,
  members: z.array(memberSchema).min(1).max(MAX_V1_FAVORITE_MEMBERS),
});
const favoriteSchema = favoriteInputSchema.extend({
  id: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});

function storageKey(ownerId: string | null): string | null {
  if (ownerId === null) return null;
  const scope = persistentWorkerRoleOwnerKey(ownerId);
  return scope === null ? null : `${STORAGE_PREFIX}${scope}`;
}

function readFavorites(storage: Storage, key: string): OrcaTeamFavorite[] | null {
  const raw = storage.getItem(key);
  if (raw === null) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    log.warn('Unable to parse stored team favorites');
    return [];
  }

  if (!stored || typeof stored !== 'object' || !('version' in stored)) return [];
  if (stored.version !== STORAGE_VERSION) return null;
  if (!('favorites' in stored) || !Array.isArray(stored.favorites)) return [];

  const favorites: OrcaTeamFavorite[] = [];
  const ids = new Set<string>();
  for (const item of stored.favorites) {
    const parsed = favoriteSchema.safeParse(item);
    if (!parsed.success || ids.has(parsed.data.id)) continue;
    ids.add(parsed.data.id);
    favorites.push(parsed.data);
    if (favorites.length === MAX_ORCA_TEAM_FAVORITES) break;
  }
  return favorites;
}

export function listOrcaTeamFavorites(ownerId: string | null): OrcaTeamFavorite[] {
  try {
    const key = storageKey(ownerId);
    return key === null ? [] : (readFavorites(window.localStorage, key) ?? []);
  } catch {
    return [];
  }
}

export function subscribeOrcaTeamFavorites(ownerId: string | null, listener: () => void): () => void {
  const key = storageKey(ownerId);
  if (key === null) return () => {};

  const onStorage = (event: StorageEvent) => {
    if ((event.key === key || event.key === null) && event.storageArea === window.localStorage) listener();
  };
  const onLocalChange = (event: Event) => {
    if ((event as CustomEvent<string>).detail === key) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE_EVENT, onLocalChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE_EVENT, onLocalChange);
  };
}

async function mutateFavorites<T>(
  ownerId: string | null,
  mutate: (favorites: OrcaTeamFavorite[]) => OrcaTeamFavoriteWriteResult<T>,
): Promise<OrcaTeamFavoriteWriteResult<T>> {
  const owner = getDataOwnerGeneration();
  const key = storageKey(ownerId);
  if (key === null) return { ok: false, reason: 'storage-unavailable' };
  if (ownerId !== owner.dataOwnerId) return { ok: false, reason: 'owner-changed' };

  let result: OrcaTeamFavoriteWriteResult<T>;
  try {
    result = await navigator.locks.request(key, () => {
      if (!isDataOwnerGenerationCurrent(owner)) return { ok: false, reason: 'owner-changed' };
      const storage = window.localStorage;
      const favorites = readFavorites(storage, key);
      if (favorites === null) return { ok: false, reason: 'unsupported-version' };
      const result = mutate(favorites);
      if (result.ok) storage.setItem(key, JSON.stringify({ version: STORAGE_VERSION, favorites }));
      return result;
    });
  } catch {
    return { ok: false, reason: 'storage-unavailable' };
  }

  if (result.ok) {
    if (!isDataOwnerGenerationCurrent(owner)) return { ok: false, reason: 'owner-changed' };
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: key }));
  }
  return result;
}

export async function saveOrcaTeamFavorite(
  ownerId: string | null,
  input: { name: string; members: readonly OrcaTeamFavoriteMember[]; id?: string },
): Promise<OrcaTeamFavoriteWriteResult<OrcaTeamFavorite>> {
  const parsed = favoriteInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'invalid-input' };
  return mutateFavorites(ownerId, (favorites) => {
    if (input.id !== undefined) {
      const favorite = favorites.find(({ id }) => id === input.id);
      if (!favorite) return { ok: false, reason: 'not-found' };
      favorite.members = parsed.data.members;
      return { ok: true, value: favorite };
    }
    if (favorites.length >= MAX_ORCA_TEAM_FAVORITES) return { ok: false, reason: 'limit' };
    const favorite = { ...parsed.data, id: crypto.randomUUID(), createdAt: Date.now() };
    favorites.unshift(favorite);
    return { ok: true, value: favorite };
  });
}

export async function renameOrcaTeamFavorite(
  ownerId: string | null,
  id: string,
  name: string,
): Promise<OrcaTeamFavoriteWriteResult<OrcaTeamFavorite>> {
  const parsed = nameSchema.safeParse(name);
  if (!parsed.success) return { ok: false, reason: 'invalid-input' };
  return mutateFavorites(ownerId, (favorites) => {
    const favorite = favorites.find((favorite) => favorite.id === id);
    if (!favorite) return { ok: false, reason: 'not-found' };
    favorite.name = parsed.data;
    return { ok: true, value: favorite };
  });
}

export function removeOrcaTeamFavorite(
  ownerId: string | null,
  id: string,
): Promise<OrcaTeamFavoriteWriteResult<void>> {
  return mutateFavorites(ownerId, (favorites) => {
    const index = favorites.findIndex((favorite) => favorite.id === id);
    if (index === -1) return { ok: false, reason: 'not-found' };
    favorites.splice(index, 1);
    return { ok: true, value: undefined };
  });
}
