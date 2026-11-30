import { getDbClient } from '../localDb/client/current.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, type ArchiveCandidateRow } from '../task-management/eligibility.js';

/**
 * Owner input or a question for the owner since the round started. Scheduled
 * and delegated executions do not count. CASE guards malformed JSON rows.
 */
const OWNER_MESSAGE_SINCE_SQL = `SELECT 1 AS hit FROM messages
  WHERE session_id = ? AND role IN ('user', 'ask_user', 'plan_review') AND created_at >= ? AND rewind_at IS NULL
    AND CASE WHEN role = 'user' AND json_valid(agent_meta)
      THEN COALESCE(json_extract(agent_meta, '$.autoReviewUserText.kind'), '')
        NOT IN ('scheduled-continuation', 'delegated-continuation')
      ELSE 1 END
  LIMIT 1`;

const CANDIDATE_SQL = `${ARCHIVE_CANDIDATE_SELECT.replace('SELECT s.id,', 'SELECT s.snoozed_at AS snoozedAt, s.id,')} WHERE s.id = ?`;

export interface QuietRunArchivePorts {
  assertOwner?(): void;
  lastUserActionAt(sessionId: string): number | null;
  isBusy(sessionId: string): boolean;
  hasPendingInput(sessionId: string): boolean;
  waitForSettlement?(sessionId: string, sinceMs: number): Promise<void>;
  /** Called with the route lock held. Recheck before the archive write. */
  writeArchive(sessionId: string, options: { beforeWrite(): void; archivedAt: number | null }): Promise<void>;
}

/** Both launchers use the same eligibility and last-second write guard for quiet rounds. */
export function createQuietRunArchive(ports: QuietRunArchivePorts) {
  const untouched = (id: string, since: number) =>
    (ports.lastUserActionAt(id) ?? 0) < since && !ports.isBusy(id) && !ports.hasPendingInput(id);

  return {
    async targetStatus(id: string): Promise<string | null> {
      ports.assertOwner?.();
      const row = await getDbClient().queryOne<{ status: string }>('SELECT status FROM sessions WHERE id = ?', [id]);
      ports.assertOwner?.();
      return row?.status ?? null;
    },

    async targetArchivedAt(id: string): Promise<number | null> {
      ports.assertOwner?.();
      const row = await getDbClient().queryOne<{ archivedAt: number | null }>(
        'SELECT archived_at AS archivedAt FROM sessions WHERE id = ?', [id]);
      ports.assertOwner?.();
      return row?.archivedAt ?? null;
    },

    async archiveIfUntouched(id: string, since: number, archivedAt: number | null = null): Promise<void> {
      ports.assertOwner?.();
      if (ports.waitForSettlement) {
        await ports.waitForSettlement(id, since);
        ports.assertOwner?.();
      }
      if (!untouched(id, since)) return;

      await withSessionRouteLock(id, async () => {
        ports.assertOwner?.();
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow & { snoozedAt: number | null }>(CANDIDATE_SQL, [id]);
        // The runtime check handles the gap before a terminal turn timestamp reaches storage.
        if (!row || row.status !== 'active' || row.pinnedAt != null || row.queued
          || (row.snoozedAt ?? 0) >= since) return;
        if (await db.queryOne(OWNER_MESSAGE_SINCE_SQL, [id, since])) return;

        const superseded = new Error('Quiet round no longer owns the idle task');
        const beforeWrite = () => {
          ports.assertOwner?.();
          if (!untouched(id, since)) throw superseded;
        };
        try {
          await ports.writeArchive(id, { beforeWrite, archivedAt });
        } catch (error) {
          if (error !== superseded) throw error;
        }
      });
    },
  };
}
