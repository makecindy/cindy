import type { HostedRemoteCollectionItem } from './remoteResources';

export const REMOTE_RESOURCE_STARTUP_TIMEOUT_MS = 10_000;
export const REMOTE_RESOURCE_RECOVERY_PENDING_MS = 5_000;

export function isRemoteResourceHostOnline(
  relayStatus: string,
  presence: boolean | null,
  replyEpoch: number | undefined,
  connectionEpoch: number,
): boolean {
  return relayStatus === 'online' && presence !== false && replyEpoch === connectionEpoch;
}

export type RemoteCollectionReplies = Pick<WeakMap<HostedRemoteCollectionItem, number>, 'get'>;

let cacheOwner = '';
const collections = new Map<string, { items: HostedRemoteCollectionItem[]; replies?: RemoteCollectionReplies }>();

export interface RemoteCollectionConnection {
  status: string;
  connectionEpoch: number;
  getPresenceAvailability(deviceId: string): boolean | null;
}

export function isCurrentRemoteCollectionReply(
  row: HostedRemoteCollectionItem, connection: RemoteCollectionConnection, replies: RemoteCollectionReplies,
): boolean {
  return isRemoteResourceHostOnline(
    connection.status, connection.getPresenceAvailability(row.host.deviceId), replies.get(row), connection.connectionEpoch,
  );
}

export function readRemoteCollectionCache(owner: string, collectionId: string): HostedRemoteCollectionItem[] {
  if (owner !== cacheOwner) { cacheOwner = owner; collections.clear(); }
  return collections.get(collectionId)?.items ?? [];
}

export function peekRemoteCollectionCache(owner: string, collectionId: string): HostedRemoteCollectionItem[] {
  return owner === cacheOwner ? collections.get(collectionId)?.items ?? [] : [];
}

export function peekRemoteCollectionReplies(owner: string, collectionId: string): RemoteCollectionReplies | undefined {
  return owner === cacheOwner ? collections.get(collectionId)?.replies : undefined;
}

export function peekRemoteCollectionCacheForAccount(
  accountId: string,
  collectionId: string,
): HostedRemoteCollectionItem[] {
  if (!accountId || !cacheOwner.startsWith(`${accountId}:`)) return [];
  return collections.get(collectionId)?.items ?? [];
}

export function hasRemoteCollectionCache(owner: string, collectionId: string): boolean {
  return owner === cacheOwner && collections.has(collectionId);
}

export function writeRemoteCollectionCache(
  owner: string, collectionId: string, items: HostedRemoteCollectionItem[], replies?: RemoteCollectionReplies,
): void {
  if (owner !== cacheOwner) return;
  collections.set(collectionId, { items, replies });
}

export function remoteResourceConnectionState(relayStatus: string, presence: boolean | null): boolean | null {
  if (relayStatus !== 'online') return null;
  if (presence === false) return false;
  return presence === true ? true : null;
}

export const REMOTE_DISPLAY_REUSE_MS = 30_000;
export const REMOTE_MANIFEST_REUSE_MS = 5 * 60_000;
