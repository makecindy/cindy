import crypto from 'node:crypto';
import path from 'node:path';

const STORAGE_KEY_CACHE_LIMIT = 64;
const STORAGE_KEY_MAX_INPUT_CHARS = 512;
const storageKeyCache = new Map<string, string>();
let lastOwnerId: string | undefined;
let lastStorageKey: string | undefined;

export function dataOwnerStorageKey(ownerId: string): string {
  if (ownerId === lastOwnerId && lastStorageKey !== undefined) return lastStorageKey;
  const cached = storageKeyCache.get(ownerId);
  if (cached !== undefined) {
    lastOwnerId = ownerId;
    lastStorageKey = cached;
    return cached;
  }
  const computed = crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 20);
  if (ownerId.length <= STORAGE_KEY_MAX_INPUT_CHARS) {
    if (storageKeyCache.size >= STORAGE_KEY_CACHE_LIMIT) {
      const oldest = storageKeyCache.keys().next().value;
      if (oldest !== undefined) storageKeyCache.delete(oldest);
    }
    storageKeyCache.set(ownerId, computed);
    lastOwnerId = ownerId;
    lastStorageKey = computed;
  }
  return computed;
}

export function ownerScopedPath(userDataDir: string, ownerId: string, ...parts: string[]): string {
  return path.join(userDataDir, 'owners', dataOwnerStorageKey(ownerId), ...parts);
}
