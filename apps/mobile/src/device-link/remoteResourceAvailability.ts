import type { HostedRemoteCollectionItem } from './remoteResources';

export const REMOTE_RESOURCE_STARTUP_TIMEOUT_MS = 10_000;

export function isRemoteResourceHostOnline(
  relayStatus: string,
  presence: boolean | null,
  replyEpoch: number | undefined,
  connectionEpoch: number,
): boolean {
  return relayStatus === 'online' && presence !== false && replyEpoch === connectionEpoch;
}

let cacheOwner = '';
const collections = new Map<string, HostedRemoteCollectionItem[]>();

export function readRemoteCollectionCache(owner: string, collectionId: string): HostedRemoteCollectionItem[] {
  if (owner !== cacheOwner) { cacheOwner = owner; collections.clear(); }
  return collections.get(collectionId) ?? [];
}

export function peekRemoteCollectionCache(owner: string, collectionId: string): HostedRemoteCollectionItem[] {
  return owner === cacheOwner ? collections.get(collectionId) ?? [] : [];
}

export function peekRemoteCollectionCacheForAccount(
  accountId: string,
  collectionId: string,
): HostedRemoteCollectionItem[] {
  if (!accountId || !cacheOwner.startsWith(`${accountId}:`)) return [];
  return collections.get(collectionId) ?? [];
}

export function hasRemoteCollectionCache(owner: string, collectionId: string): boolean {
  return owner === cacheOwner && collections.has(collectionId);
}

export function writeRemoteCollectionCache(owner: string, collectionId: string, items: HostedRemoteCollectionItem[]): void {
  if (owner !== cacheOwner) return;
  collections.set(collectionId, items);
}

export function remoteResourceConnectionState(relayStatus: string, presence: boolean | null): boolean | null {
  if (relayStatus !== 'online') return null;
  if (presence === false) return false;
  return presence === true ? true : null;
}

export const REMOTE_DISPLAY_REUSE_MS = 30_000;
export const REMOTE_MANIFEST_REUSE_MS = 5 * 60_000;
