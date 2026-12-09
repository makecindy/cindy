import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

export interface MemberFence { peerKey: string; version: string }
export const memberWriter = new AsyncLocalStorage<MemberFence>();
export type MemberAccess = (() => void) & { fence?: MemberFence };
const globalKey = 'orca-member:remote-control';
const peerPrefix = 'orca-member:controller:';

// Serialized into the inline worker as well as called from the packaged worker.
export function memberFenceVersion(db: Database.Database, peerKey: string): string {
  const rows = db.prepare('SELECT key,value FROM migration_meta WHERE key IN (?,?) ORDER BY key')
    .all('orca-member:remote-control', peerKey) as { key: string; value: string }[];
  if (rows.some(row => !row.value.startsWith('allow:'))) throw new Error('[PERMISSION_DENIED] Member access revoked');
  return JSON.stringify(rows);
}

export function captureMemberWrite(peer: string, check: () => void): MemberAccess {
  const access = getCurrentDbClientSnapshot()?.client.withMemberDatabase;
  const peerKey = peerPrefix + peer;
  try {
    if (!access) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
    const version = access(db => memberFenceVersion(db, peerKey));
    return Object.assign(() => {
      check();
      if (access(db => memberFenceVersion(db, peerKey)) !== version)
        throw new Error('[PERMISSION_DENIED] Member authority changed');
    }, { fence: { peerKey, version } });
  } catch (error) { return () => { throw error; }; }
}

export function assertMemberFence(db: Database.Database, fence: MemberFence, readVersion = memberFenceVersion) {
  if (readVersion(db, fence.peerKey) !== fence.version) throw new Error('[PERMISSION_DENIED] Member authority changed');
}

export function captureMemberPolicy(key: string, peer?: string) {
  if (key !== 'remoteControlEnabled' && key !== 'revokedControllers') return;
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return; // No signed-in member writer. Settings still apply on sign-in.
  return async <T>(prepare: (record: (current: unknown, next: unknown) => void) => () => T): Promise<T> => {
    const deadline = Date.now() + 3000;
    for (;;) {
      if (owner !== getCurrentDbClientSnapshot() || !owner.client.withMemberDatabase)
        throw new Error('[PRECONDITION_FAILED] Member database changed');
      try {
        const persist = owner.client.withMemberDatabase(db => db.transaction(() => prepare((current, next) => {
          const put = db.prepare('INSERT OR REPLACE INTO migration_meta(key,value) VALUES (?,?)');
          const record = (id: string, allow: boolean) => put.run(id, (allow ? 'allow:' : 'deny:') + randomUUID());
          if (key === 'remoteControlEnabled') record(globalKey, next === true);
          else {
            const before = new Set(current as string[]), after = new Set(next as string[]);
            const affected = new Set([...before, ...after]);
            if (peer) affected.add(peer);
            for (const id of affected) {
              if (id === peer || before.has(id) !== after.has(id)) record(peerPrefix + id, !after.has(id));
            }
          }
        })).immediate());
        return persist();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'SQLITE_BUSY' || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  };
}
