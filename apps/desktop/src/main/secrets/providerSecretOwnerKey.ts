import { getActiveAppSession, dataOwnerStorageKey } from '../appSessionState.js';

export function ownerStoragePrefix(ownerId: string): string {
  return `owner_${dataOwnerStorageKey(ownerId)}_`;
}

export function resolveOwnerScopedSecretStorageKey(storageKey: string): string | null {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId) return null;
  return `${ownerStoragePrefix(ownerId)}${storageKey}`;
}
