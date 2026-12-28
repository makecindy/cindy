import { lstatSync, realpathSync } from 'node:fs';
import type { DbClient } from './client/DbClient.js';

export function taskProjectRegistration(client: Pick<DbClient, 'withMemberDatabase'>, project: string, activeMembers?: readonly {
  sessionId: string;
  workingDir: string;
}[]) {
  return client.withMemberDatabase?.(db => {
    const row = db.prepare(
      activeMembers
        ? 'SELECT rowid AS id, last_used_at AS used FROM recent_workdirs WHERE path = ?'
        : 'SELECT id, used FROM (SELECT rowid AS id, path, last_used_at AS used FROM recent_workdirs ORDER BY last_used_at DESC LIMIT 100) WHERE path = ?',
    ).get(project) as { id: number; used: number } | undefined;
    if (!row || !Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.used)) return;
    if (activeMembers) {
      const session = db.prepare(
        "SELECT 1 FROM sessions WHERE id = ? AND working_dir = ? AND source = 'shared' AND remote_host_id IS NULL AND agent_device_id IS NULL AND status IN ('active', 'archived')",
      );
      for (const member of activeMembers) {
        if (!session.get(member.sessionId, member.workingDir)) return;
      }
    }
    const file = realpathSync.native(db.name);
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || !stat.ino) return;
    return [file, String(stat.dev), String(stat.ino), String(stat.birthtimeNs), row.id, row.used];
  });
}
