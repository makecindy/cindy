import { getDbClient } from '../localDb/client/current.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { isWorktreeDirty } from '../worktree/dirty.js';

const OWNER_MESSAGE_SINCE_SQL = `SELECT 1 AS hit FROM messages
  WHERE session_id = ? AND role IN ('user', 'ask_user', 'plan_review') AND created_at >= ? AND rewind_at IS NULL
    AND CASE WHEN role = 'user' AND json_valid(agent_meta)
      THEN COALESCE(json_extract(agent_meta, '$.autoReviewUserText.kind'), '')
        NOT IN ('scheduled-continuation', 'delegated-continuation')
        AND COALESCE(json_extract(agent_meta, '$.silentInput'), 0) != 1
      ELSE 1 END
  LIMIT 1`;

const CANDIDATE_SQL = `${ARCHIVE_CANDIDATE_SELECT.replace('SELECT s.id,', 'SELECT s.snoozed_at AS snoozedAt, s.id,')} WHERE s.id = ?`;

const USED_SESSION_SQL = `SELECT 1 AS hit FROM sessions s
  WHERE s.id = ? AND (
    s.user_send_at IS NOT NULL
    OR s.active_turn_started_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
  )
  LIMIT 1`;

const ACTIVE_ORCA_COLLABORATION_SQL = `SELECT 1 AS hit
  WHERE EXISTS (
    SELECT 1 FROM orca_teams WHERE lead_session_id = ? AND status = 'active'
  ) OR EXISTS (
    SELECT 1 FROM orca_teams t
    JOIN orca_workers w ON w.team_id = t.id
    JOIN sessions s ON s.id = w.session_id
    WHERE t.lead_session_id = ? AND t.status != 'active' AND s.status = 'active'
  )`;

export async function shouldKeepSilentDispatchOpen(row: ArchiveCandidateRow): Promise<boolean> {
  const db = getDbClient();
  if (row.worktreePath && await isWorktreeDirty(row.worktreePath).catch(() => true)) return true;
  try {
    return Boolean(await db.queryOne(ACTIVE_ORCA_COLLABORATION_SQL, [row.id, row.id]));
  } catch {
    return true;
  }
}

export interface QuietRunArchivePorts {
  assertOwner?(): void;
  lastUserActionAt(sessionId: string): number | null;
  isBusy(sessionId: string): boolean;
  hasPendingInput(sessionId: string): boolean;
  hasInflightScheduledRun(sessionId: string, excludeRunId?: string): boolean;
  waitForSettlement?(sessionId: string, sinceMs: number, excludeRunId?: string): Promise<void>;
  flushQueueSnapshots?(sessionId: string): Promise<void>;
  shouldKeepOpen?(row: ArchiveCandidateRow): Promise<boolean> | boolean;
  writeArchive(sessionId: string, options: { beforeWrite(): void; archivedAt: number | null }): Promise<void>;
  writeDeleteUnused?(sessionId: string, options: { beforeWrite(): void }): Promise<void>;
  afterDeleteUnused?(sessionId: string): Promise<void> | void;
}

export function createQuietRunArchive(ports: QuietRunArchivePorts) {
  const untouched = (id: string, since: number, excludeRunId?: string) =>
    (ports.lastUserActionAt(id) ?? 0) < since
    && !ports.isBusy(id)
    && !ports.hasPendingInput(id)
    && !ports.hasInflightScheduledRun(id, excludeRunId);

  return {
    async archiveIfUntouched(
      id: string,
      since: number,
      archivedAt: number | null = null,
      excludeRunId?: string,
    ): Promise<void> {
      ports.assertOwner?.();
      if (ports.waitForSettlement) {
        await ports.waitForSettlement(id, since, excludeRunId);
        ports.assertOwner?.();
      }
      if (!untouched(id, since, excludeRunId)) return;
      if (ports.flushQueueSnapshots) {
        await ports.flushQueueSnapshots(id);
        ports.assertOwner?.();
      }
      if (!untouched(id, since, excludeRunId)) return;

      await withSessionRouteLock(id, async () => {
        ports.assertOwner?.();
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow & { snoozedAt: number | null }>(CANDIDATE_SQL, [id]);
        if (!row || row.status !== 'active' || row.pinnedAt != null || row.queued
          || (row.snoozedAt ?? 0) >= since) return;
        if (await db.queryOne(OWNER_MESSAGE_SINCE_SQL, [id, since])) return;
        if (ports.shouldKeepOpen) {
          ports.assertOwner?.();
          if (await ports.shouldKeepOpen(row)) return;
          ports.assertOwner?.();
        }

        const superseded = new Error('Quiet round no longer owns the idle task');
        const beforeWrite = () => {
          ports.assertOwner?.();
          if (!untouched(id, since, excludeRunId)) throw superseded;
        };
        try {
          await ports.writeArchive(id, { beforeWrite, archivedAt });
        } catch (error) {
          if (error !== superseded) throw error;
        }
      });
    },

    async deleteUnusedIfUntouched(id: string, since: number, excludeRunId?: string): Promise<void> {
      if (!ports.writeDeleteUnused) return;
      ports.assertOwner?.();
      if (ports.waitForSettlement) {
        await ports.waitForSettlement(id, since, excludeRunId);
        ports.assertOwner?.();
      }
      if (!untouched(id, since, excludeRunId)) return;
      if (ports.flushQueueSnapshots) {
        await ports.flushQueueSnapshots(id);
        ports.assertOwner?.();
      }
      if (!untouched(id, since, excludeRunId)) return;

      let deleted = false;
      await withSessionRouteLock(id, async () => {
        ports.assertOwner?.();
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow & { snoozedAt: number | null }>(CANDIDATE_SQL, [id]);
        if (!row || row.status !== 'active' || row.pinnedAt != null || row.queued
          || (row.snoozedAt ?? 0) >= since) return;
        if (await db.queryOne(USED_SESSION_SQL, [id])) return;

        const superseded = new Error('Unused scheduled session is no longer idle');
        const beforeWrite = () => {
          ports.assertOwner?.();
          if (!untouched(id, since, excludeRunId)) throw superseded;
        };
        try {
          await ports.writeDeleteUnused!(id, { beforeWrite });
          deleted = true;
        } catch (error) {
          if (error === superseded || (error as { code?: unknown } | null)?.code === 'PRECONDITION_FAILED') return;
          throw error;
        }
      });
      if (deleted && ports.afterDeleteUnused) {
        await ports.afterDeleteUnused(id);
      }
    },
  };
}
