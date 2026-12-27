import type { DbClient } from './client/DbClient.js';
import type { TaskImageRef } from './worker/opHandlers/taskImageRefsCore.js';

export function assertTaskImageGrants(
  client: DbClient, sessionId: string, refs: ReadonlyArray<Pick<TaskImageRef, 'hash'> & { id?: string }>,
) {
  if (!refs.length) return;
  if (!client.withMemberDatabase) throw new Error('MIGRATION_ID_CONFLICT');
  client.withMemberDatabase(db => {
    const query = db.prepare(
      "SELECT 1 FROM media_refs WHERE hash=? AND " +
      "((? IS NULL AND (origin_session_id=? OR (ref_kind='session-attachment' AND ref_id=?))) OR " +
      "(id=? AND ref_kind='session-attachment' AND ref_id=? AND origin_session_id=?))",
    );
    for (const { hash, id } of refs) {
      if (!query.get(hash, id ?? null, sessionId, sessionId, id ?? null, sessionId, sessionId))
        throw new Error('MIGRATION_ID_CONFLICT');
    }
  });
}
