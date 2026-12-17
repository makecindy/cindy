import crypto from 'node:crypto';
import path from 'node:path';

export function dataOwnerStorageKey(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 20);
}

export function ownerScopedPath(userDataDir: string, ownerId: string, ...parts: string[]): string {
  return path.join(userDataDir, 'owners', dataOwnerStorageKey(ownerId), ...parts);
}
