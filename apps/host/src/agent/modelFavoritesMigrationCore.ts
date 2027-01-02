import {
  parseRemoteModelFavorite,
  PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostFavoritesState {
  uidSeq: number;
  items: RemoteModelFavorite[];
  windowImported?: true;
}

const UID_PREFIX = 'fav-';
export const HOST_FAVORITES_MAX = 4096;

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

export function favoriteConfigIdentity(item: Omit<RemoteModelFavorite, 'uid'>): string {
  return JSON.stringify([
    item.providerId,
    item.modelId,
    item.agent,
    item.effort ?? '',
    item.fast ?? false,
  ]);
}

export function mergeWindowModelFavorites(
  current: HostFavoritesState,
  rawWindowItems: unknown,
): { next: HostFavoritesState; changed: boolean } {
  if (current.windowImported) return { next: current, changed: false };
  if (!Array.isArray(rawWindowItems)) {
    throwIpcError('INVALID_PARAMS', 'Window favorites must be an array');
  }
  const items: RemoteModelFavorite[] = [...current.items];
  const seenIdentities = new Set(items.map(favoriteConfigIdentity));
  const seenUids = new Set(items.map(item => item.uid));
  let uidSeq = current.uidSeq;
  for (const entry of rawWindowItems) {
    if (items.length >= HOST_FAVORITES_MAX) break;
    let normalized: RemoteModelFavorite;
    try {
      normalized = parseRemoteModelFavorite(entry, false, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH);
    } catch {
      continue;
    }
    const { uid: _ignored, ...rest } = normalized;
    const identity = favoriteConfigIdentity(rest);
    if (seenIdentities.has(identity)) continue;
    seenIdentities.add(identity);
    const rawUid = (entry as { uid?: unknown }).uid;
    let uid = typeof rawUid === 'string' && rawUid.length > 0 && !seenUids.has(rawUid) ? rawUid : null;
    if (uid) {
      const seq = seqOfUid(uid);
      if (seq !== null && seq >= uidSeq) uidSeq = seq + 1;
    } else {
      uid = uidOfSeq(uidSeq);
      while (seenUids.has(uid)) {
        uidSeq += 1;
        uid = uidOfSeq(uidSeq);
      }
      uidSeq += 1;
    }
    seenUids.add(uid);
    items.push({ uid, ...rest });
  }
  return {
    next: { uidSeq, items, windowImported: true },
    changed: true,
  };
}
