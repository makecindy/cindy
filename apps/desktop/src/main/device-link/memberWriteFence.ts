import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeviceLinkSettings } from './settings-store.js';
import type Database from 'better-sqlite3';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

export interface MemberFence { peerKey: string; version: string }
export const memberWriter = new AsyncLocalStorage<MemberFence>();
export type MemberAccess = (() => void) & { fence?: MemberFence };
export class MemberPolicyUnavailable extends Error {}
export class MemberPolicyPending extends Error {}
export function pendingMemberConfirmation(error: unknown): 'pending' {
  if (error instanceof MemberPolicyPending) return 'pending';
  throw error;
}
const globalKey = 'orca-member:remote-control';
const peerPrefix = 'orca-member:controller:';

// Serialized into the inline worker as well as called from the packaged worker.
export function memberFenceVersion(db: Database.Database, peerKey: string): string {
  const rows = db.prepare('SELECT key,value FROM migration_meta WHERE key IN (?,?) ORDER BY key')
    .all('orca-member:remote-control', peerKey) as { key: string; value: string }[];
  if (rows.some(row => !row.value.startsWith('allow:'))) throw new Error('[PERMISSION_DENIED] Member access revoked');
  return JSON.stringify(rows);
}

export function captureMemberWrite(peer: string, check: () => void, read: () => DeviceLinkSettings): MemberAccess {
  const access = getCurrentDbClientSnapshot()?.client.withMemberDatabase;
  const peerKey = peerPrefix + peer;
  try {
    if (!access) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
    check();
    const policy = read();
    if (!policy.remoteControlEnabled || policy.revokedControllers.includes(peer)) throw new Error('[PERMISSION_DENIED] Member access revoked');
    const version = access(db => { alignMemberPolicy(db, read); return memberFenceVersion(db, peerKey); });
    return Object.assign(() => {
      check();
      const current = read();
      if (!current.remoteControlEnabled || current.revokedControllers.includes(peer) ||
        current.memberEpochs?.[globalKey] !== policy.memberEpochs?.[globalKey] ||
        current.memberEpochs?.[peerKey] !== policy.memberEpochs?.[peerKey] || access(db => memberFenceVersion(db, peerKey)) !== version)
        throw new Error('[PERMISSION_DENIED] Member authority changed');
    }, { fence: { peerKey, version } });
  } catch (error) { return () => { throw error; }; }
}

export function assertMemberFence(db: Database.Database, fence: MemberFence, readVersion = memberFenceVersion) {
  if (readVersion(db, fence.peerKey) !== fence.version) throw new Error('[PERMISSION_DENIED] Member authority changed');
}

export function advanceMemberEpochs(current: DeviceLinkSettings, next: DeviceLinkSettings, key: string, peer?: string) {
  const epochs = { ...current.memberEpochs };
  const changed = key === 'remoteControlEnabled' ? [globalKey] : [...new Set([
    ...current.revokedControllers.filter(id => !next.revokedControllers.includes(id)),
    ...next.revokedControllers.filter(id => !current.revokedControllers.includes(id)), ...(peer ? [peer] : []),
  ])].map(id => peerPrefix + id);
  for (const scope of changed) epochs[scope] = (epochs[scope] ?? 0) + 1;
  next.memberEpochs = epochs;
}

function alignMemberPolicy(db: Database.Database, read: (mode?: 'published') => DeviceLinkSettings) {
  const marker = 'orca-member:projection';
  const stored = db.prepare('SELECT value FROM migration_meta WHERE key=?').pluck();
  const signature = (p: DeviceLinkSettings) => JSON.stringify([p.remoteControlEnabled, p.revokedControllers, p.memberEpochs]);
  if (stored.get(marker) === signature(read('published'))) return;
  const update = db.transaction(() => {
    const p = read('published'), revision = signature(p);
    if (stored.get(marker) === revision) return;
    const put = db.prepare('INSERT OR REPLACE INTO migration_meta(key,value) VALUES (?,?)');
    db.prepare("DELETE FROM migration_meta WHERE key GLOB 'orca-member:controller:*'").run();
    const record = (key: string, allowed: boolean) => put.run(key, (allowed ? 'allow:' : 'deny:') + (p.memberEpochs?.[key] ?? 0));
    record(globalKey, p.remoteControlEnabled);
    const denied = new Set(p.revokedControllers.map(id => peerPrefix + id));
    for (const key of new Set([...Object.keys(p.memberEpochs ?? {}), ...denied]))
      if (key.startsWith(peerPrefix)) record(key, !denied.has(key));
    put.run(marker, revision);
  });
  const timeout = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma('busy_timeout=0');
  try { update.immediate(); } finally { db.pragma('busy_timeout=' + timeout); }
}

const aligning = new WeakMap<object, Promise<void>>();
export function captureMemberPolicy(key: string, read: () => DeviceLinkSettings) {
  if (key !== 'remoteControlEnabled' && key !== 'revokedControllers') return;
  const owner = getCurrentDbClientSnapshot();
  return () => {
    if (!owner) return;
    const pending = aligning.get(owner);
    if (pending) return pending;
    const sync = async () => {
      const deadline = Date.now() + 3000;
      for (let delay = 10; ; delay = Math.min(500, delay * 2)) {
        if (!owner.client.withMemberDatabase) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
        try { owner.client.withMemberDatabase(db => alignMemberPolicy(db, read)); return; }
        catch (error) {
          if (!(error instanceof MemberPolicyUnavailable) && (error as NodeJS.ErrnoException).code !== 'SQLITE_BUSY') throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new MemberPolicyPending('Member policy saved; database confirmation pending');
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
      }
    };
    const job = sync().finally(() => aligning.delete(owner));
    aligning.set(owner, job);
    return job;
  };
}
