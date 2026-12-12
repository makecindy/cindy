import crypto from 'node:crypto';
import path from 'node:path';

export function dataOwnerStorageKey(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 20);
}

export function ownerScopedPath(userDataDir: string, ownerId: string, ...parts: string[]): string {
  return path.join(userDataDir, 'owners', dataOwnerStorageKey(ownerId), ...parts);
}

export function profileRootForOwnerDirectory(ownerRoot: string): string | undefined {
  const parent = path.dirname(ownerRoot);
  return path.isAbsolute(ownerRoot) && path.basename(parent) === 'owners' ? path.dirname(parent) : undefined;
}
