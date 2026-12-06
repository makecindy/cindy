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

/**
 * Host-owned model favorites store (same wire semantics as Desktop's renderer
 * modelFavorites.ts + modelFavoritesSync.ts). A Node Host has no renderer
 * localStorage, so favorites persist per owner in `host-model-favorites.json`.
 */
interface HostFavoritesState {
  uidSeq: number;
  items: RemoteModelFavorite[];
}

const UID_PREFIX = 'fav-';
const MAX_FAVORITES = 4096;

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

function configIdentity(item: Omit<RemoteModelFavorite, 'uid'>): string {
  return JSON.stringify([
    item.providerId,
    item.modelId,
    item.agent,
    item.effort ?? '',
    item.fast ?? false,
  ]);
}

function normalizeState(raw: unknown): HostFavoritesState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const obj = raw as { uidSeq?: unknown; items?: unknown };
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
      // Drop corrupt entries without losing the rest of the owner's list.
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
  return { uidSeq, items };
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

function projectWireItems(items: readonly RemoteModelFavorite[]): RemoteModelFavorite[] {
  return items.filter(item => item.providerId.length <= MODEL_FAVORITE_TEXT_MAX_LENGTH);
}

/** Read this owner's wire-compatible favorites snapshot. */
export async function getHostModelFavorites(): Promise<RemoteModelFavorite[]> {
  const scope = currentScope();
  const state = await store.read();
  assertScope(scope);
  return projectWireItems(state.items);
}

/** Apply one atomic CAS mutation and return the persisted wire-compatible snapshot. */
export async function applyHostModelFavorite(
  mutation: unknown,
  assertWritable?: () => void,
): Promise<RemoteModelFavorite[]> {
  if (mutation === undefined) throwIpcError('INVALID_PARAMS', 'Favorite operation required');
  const scope = currentScope();
  let operation;
  try {
    operation = parseModelFavoriteMutation(mutation);
  } catch {
    throwIpcError('INVALID_PARAMS', 'Invalid favorite operation');
  }
  const next = await store.update(current => {
    assertScope(scope);
    assertWritable?.();
    if (operation.kind === 'add') {
      const config = operation.item;
      const identity = configIdentity(config);
      if (current.items.some(item => configIdentity(item) === identity)) {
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
      };
      return { next: updated, result: updated };
    }
    const config = operation.item;
    const items = [...current.items];
    items[index] = { ...config, uid: existing.uid };
    const updated: HostFavoritesState = { uidSeq: current.uidSeq, items };
    return { next: updated, result: updated };
  });
  assertScope(scope);
  return projectWireItems(next.items);
}

export async function resetHostModelFavoritesForTest(): Promise<void> {
  await store.reset();
}
