import {
  MODEL_FAVORITE_TEXT_MAX_LENGTH,
  parseModelFavoriteMutation,
  parseRemoteModelFavorite,
  PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH,
  sameModelFavorite,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { isOwnerBoundaryPending, ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createAsyncJsonSettings } from './async-json-settings.js';
import {
  favoriteConfigIdentity,
  HOST_FAVORITES_MAX,
  mergeWindowModelFavorites,
  type HostFavoritesState,
} from './windowPreferencesMigrationCore.js';

const UID_PREFIX = 'fav-';
const MAX_FAVORITES = HOST_FAVORITES_MAX;

function emptyState(): HostFavoritesState {
  return { uidSeq: 1, items: [] };
}

function uidOfSeq(seq: number): string {
  return `${UID_PREFIX}${seq}`;
}

function seqOfUid(uid: string): number | null {
  if (!uid.startsWith(UID_PREFIX)) return null;
  const rest = uid.slice(UID_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const value = Number(rest);
  return Number.isSafeInteger(value) ? value : null;
}

function normalizeState(raw: unknown): HostFavoritesState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const obj = raw as { uidSeq?: unknown; items?: unknown; windowImported?: unknown };
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  let uidSeq = typeof obj.uidSeq === 'number' && Number.isSafeInteger(obj.uidSeq) && obj.uidSeq > 0
    ? obj.uidSeq : 1;
  const seenUids = new Set<string>();
  const parsed: Array<{ item: Omit<RemoteModelFavorite, 'uid'>; uid: string | null }> = [];
  for (const entry of rawItems) {
    if (parsed.length >= MAX_FAVORITES) break;
    try {
      const normalized = parseRemoteModelFavorite(entry, false, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH);
      const rawUid = (entry as { uid?: unknown }).uid;
      const uid = typeof rawUid === 'string' && rawUid.length > 0 && !seenUids.has(rawUid) ? rawUid : null;
      if (uid) {
        seenUids.add(uid);
        const seq = seqOfUid(uid);
        if (seq !== null && seq >= uidSeq) uidSeq = seq + 1;
      }
      const { uid: _ignored, ...rest } = normalized;
      parsed.push({ item: rest, uid });
    } catch {
    }
  }
  const items: RemoteModelFavorite[] = parsed.map(({ item, uid }) => {
    if (uid) return { uid, ...item };
    let nextUid = uidOfSeq(uidSeq);
    while (seenUids.has(nextUid)) {
      uidSeq += 1;
      nextUid = uidOfSeq(uidSeq);
    }
    uidSeq += 1;
    seenUids.add(nextUid);
    return { uid: nextUid, ...item };
  });
  return { uidSeq, items, ...(obj.windowImported === true ? { windowImported: true as const } : {}) };
}

const store = createAsyncJsonSettings<HostFavoritesState>({
  filePath: () => ownerScopedPath('host-model-favorites.json'),
  defaults: emptyState,
  normalize: normalizeState,
  log: createLogger('host-model-favorites'),
  label: 'Host model favorites',
});

function currentScope(): string {
  if (isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Favorites owner is changing');
  return activeOwnerScopeKey();
}

function assertScope(scope: string): void {
  if (isOwnerBoundaryPending() || activeOwnerScopeKey() !== scope) {
    throwIpcError('PRECONDITION_FAILED', 'Favorites were not confirmed: owner changed');
  }
}

function projectItems(
  items: readonly RemoteModelFavorite[],
  maxProviderIdLength: number = MODEL_FAVORITE_TEXT_MAX_LENGTH,
): RemoteModelFavorite[] {
  return items.filter(item => item.providerId.length <= maxProviderIdLength);
}

let favoritesQueue: Promise<unknown> = Promise.resolve();

function serializeFavoritesUpdate<T>(work: () => Promise<T>): Promise<T> {
  const run = favoritesQueue.then(work, work);
  favoritesQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function getHostModelFavorites(
  options?: { maxProviderIdLength?: number },
): Promise<RemoteModelFavorite[]> {
  const scope = currentScope();
  const state = await store.read();
  assertScope(scope);
  return projectItems(state.items, options?.maxProviderIdLength);
}

export async function applyHostModelFavorite(
  mutation: unknown,
  assertWritable?: () => void,
  options?: { maxProviderIdLength?: number },
): Promise<RemoteModelFavorite[]> {
  if (mutation === undefined) throwIpcError('INVALID_PARAMS', 'Favorite operation required');
  const scope = currentScope();
  let operation;
  try {
    operation = parseModelFavoriteMutation(mutation, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH);
  } catch {
    throwIpcError('INVALID_PARAMS', 'Invalid favorite operation');
  }
  return serializeFavoritesUpdate(async () => {
    const assertFence = () => {
      assertScope(scope);
      assertWritable?.();
    };
    const next = await store.update(current => {
      assertFence();
      const imported = current.windowImported ? { windowImported: true as const } : {};
      if (operation.kind === 'add') {
        const config = operation.item;
        const identity = favoriteConfigIdentity(config);
        if (current.items.some(item => favoriteConfigIdentity(item) === identity)) {
          return { next: current, result: current };
        }
        if (current.items.length >= MAX_FAVORITES) {
          throwIpcError('PRECONDITION_FAILED', 'Favorites were not confirmed; refresh before retrying');
        }
        const taken = new Set(current.items.map(item => item.uid));
        let seq = current.uidSeq;
        let uid = uidOfSeq(seq);
        while (taken.has(uid)) {
          seq += 1;
          uid = uidOfSeq(seq);
        }
        const updated: HostFavoritesState = {
          uidSeq: seq + 1,
          items: [...current.items, { ...config, uid }],
          ...imported,
        };
        return { next: updated, result: updated };
      }
      const index = current.items.findIndex(item => item.uid === operation.expected.uid);
      const existing = index >= 0 ? current.items[index] : undefined;
      if (!existing || !sameModelFavorite(existing, operation.expected)) {
        throwIpcError('PRECONDITION_FAILED', 'Favorites were not confirmed; refresh before retrying');
      }
      if (operation.kind === 'remove') {
        const updated: HostFavoritesState = {
          uidSeq: current.uidSeq,
          items: current.items.filter(item => item.uid !== operation.expected.uid),
          ...imported,
        };
        return { next: updated, result: updated };
      }
      const config = operation.item;
      const items = [...current.items];
      items[index] = { ...config, uid: existing.uid };
      const updated: HostFavoritesState = { uidSeq: current.uidSeq, items, ...imported };
      return { next: updated, result: updated };
    }, assertFence);
    assertScope(scope);
    return projectItems(next.items, options?.maxProviderIdLength);
  });
}

export async function importHostModelFavoritesFromWindow(
  rawWindowItems: unknown,
  assertWritable?: () => void,
): Promise<{ items: RemoteModelFavorite[]; changed: boolean }> {
  if (!Array.isArray(rawWindowItems)) {
    throwIpcError('INVALID_PARAMS', 'Window favorites must be an array');
  }
  const scope = currentScope();
  return serializeFavoritesUpdate(async () => {
    assertScope(scope);
    const existing = await store.read();
    assertScope(scope);
    if (existing.windowImported) {
      return { items: projectItems(existing.items, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH), changed: false };
    }
    const assertFence = () => {
      assertScope(scope);
      assertWritable?.();
    };
    assertFence();
    const result = await store.update(current => {
      assertFence();
      const merged = mergeWindowModelFavorites(current, rawWindowItems);
      return { next: merged.next, result: merged };
    }, assertFence);
    assertScope(scope);
    return { items: projectItems(result.next.items, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH), changed: result.changed };
  });
}

export async function resetHostModelFavoritesForTest(): Promise<void> {
  await store.reset();
}
