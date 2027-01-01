import type Database from 'better-sqlite3';
import type { DeviceLinkSettings } from '../device-link/settings-store.js';

export interface MemberFence { peerKey: string; version: string }

export const globalKey = 'orca-member:remote-control';
export const peerPrefix = 'orca-member:controller:';

export function memberFenceVersion(db: Database.Database, peerKey: string): string {
  const rows = db.prepare('SELECT key,value FROM migration_meta WHERE key IN (?,?) ORDER BY key')
    .all('orca-member:remote-control', peerKey) as { key: string; value: string }[];
  if (rows.some(row => !row.value.startsWith('allow:'))) throw new Error('[PERMISSION_DENIED] Member access revoked');
  return JSON.stringify(rows);
}

export function assertMemberFence(db: Database.Database, fence: MemberFence, readVersion = memberFenceVersion) {
  if (readVersion(db, fence.peerKey) !== fence.version) throw new Error('[PERMISSION_DENIED] Member authority changed');
}

export function alignMemberPolicy(db: Database.Database, read: (mode?: 'published') => DeviceLinkSettings) {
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
