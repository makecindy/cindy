import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { withSessionRouteLock } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, type ArchiveCandidateRow } from '../../../desktop/src/main/task-management/eligibility.js';

const OWNER_MESSAGE_SINCE_SQL = `SELECT 1 AS hit FROM messages
  WHERE session_id = ? AND role IN ('user', 'ask_user', 'plan_review') AND created_at >= ? AND rewind_at IS NULL
    AND CASE WHEN role = 'user' AND json_valid(agent_meta)
      THEN COALESCE(json_extract(agent_meta, '$.autoReviewUserText.kind'), '')
        NOT IN ('scheduled-continuation', 'delegated-continuation')
      ELSE 1 END
  LIMIT 1`;

/** Host storage adapter for the shared quiet-round archive rule. */
export function createHostQuietRunArchive(ports: {
  assertOwner(): void;
  lastUserActionAt(id: string): number | null;
  isBusy(id: string): boolean;
  publish(id: string): void;
}) {
  const untouched = (id: string, since: number) =>
    (ports.lastUserActionAt(id) ?? 0) < since && !ports.isBusy(id);
  return {
    async targetStatus(id: string) {
      ports.assertOwner();
      const row = await getDbClient().queryOne<{ status: string }>('SELECT status FROM sessions WHERE id = ?', [id]);
      ports.assertOwner();
      return row?.status ?? null;
    },
    async targetArchivedAt(id: string) {
      ports.assertOwner();
      const row = await getDbClient().queryOne<{ archivedAt: number | null }>(
        'SELECT archived_at AS archivedAt FROM sessions WHERE id = ?', [id]);
      ports.assertOwner();
      return row?.archivedAt ?? null;
    },
    async archiveIfUntouched(id: string, since: number, _archivedAt: number | null = null) {
      ports.assertOwner();
      // The Host runner observes the vendor terminal before its coordinator has
      // finished settling the claimed queue item. Give that local settlement a
      // short bound; a real later input remains protected by lastUserActionAt.
      for (let n = 0; n < 40 && ports.isBusy(id) && (ports.lastUserActionAt(id) ?? 0) < since; n++)
        await new Promise(resolve => setTimeout(resolve, 50));
      ports.assertOwner();
      if (!untouched(id, since)) return;
      await withSessionRouteLock(id, async () => {
        ports.assertOwner();
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow & { snoozedAt: number | null }>(
          `${ARCHIVE_CANDIDATE_SELECT.replace('SELECT s.id,', 'SELECT s.snoozed_at AS snoozedAt, s.id,')} WHERE s.id = ?`, [id]);
        if (!row || row.status !== 'active' || row.pinnedAt != null || row.queued
          || (row.snoozedAt ?? 0) >= since || !untouched(id, since)) return;
        if (await db.queryOne(OWNER_MESSAGE_SINCE_SQL, [id, since])) return;
        // The route lock prevents a concurrent send from crossing this last admission check.
        ports.assertOwner();
        if (!untouched(id, since)) return;
        await db.tx('sessions.setTerminalStatus', { sessionId: id, status: 'archived' });
        ports.assertOwner();
        ports.publish(id);
      });
    },
  };
}
