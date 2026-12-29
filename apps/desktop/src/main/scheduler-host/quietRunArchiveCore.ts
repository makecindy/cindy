import type { Session } from '@cindy/maker-core';
import { isPriorHeldInput } from '../../shared/agentInputQueue.js';
import { loadAgentInputQueueSnapshotState } from '../localDb/agentInputQueueSnapshots.js';
import { pendingTurnEndSnapshot } from '../git-snapshot/turnEndSnapshot.js';
import { getDbClient } from '../localDb/client/current.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { ARCHIVE_CANDIDATE_SELECT, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { isWorktreeDirty } from '../worktree/dirty.js';

const OWNER_MESSAGE_SINCE = `SELECT 1 AS hit FROM messages
  WHERE session_id = ? AND role IN ('user', 'ask_user', 'plan_review') AND created_at >= ? AND rewind_at IS NULL
    AND CASE WHEN role = 'user' AND json_valid(agent_meta)
      THEN COALESCE(json_extract(agent_meta, '$.autoReviewUserText.kind'), '')
        NOT IN ('scheduled-continuation', 'delegated-continuation')
        AND COALESCE(json_extract(agent_meta, '$.silentInput'), 0) != 1
      ELSE 1 END`;

const OWNER_MESSAGE_SINCE_SQL = `${OWNER_MESSAGE_SINCE} LIMIT 1`;

const OWNER_MESSAGE_SINCE_WITH_WORKER_CHECK_SQL = `${OWNER_MESSAGE_SINCE}
  AND CASE WHEN role = 'user' AND json_valid(agent_meta)
    AND json_extract(agent_meta, '$.origin.kind') = 'orca'
    THEN NOT EXISTS (
      SELECT 1 FROM orca_workers w
      JOIN orca_teams t ON t.id = w.team_id
      WHERE w.session_id = json_extract(messages.agent_meta, '$.origin.senderSessionId')
        AND t.lead_session_id = messages.session_id
        AND w.created_at <= messages.created_at
        AND (t.status = 'active' OR messages.created_at <= t.completed_at)
    )
    ELSE 1 END
  LIMIT 1`;

const CANDIDATE_SQL = `${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`;

const USED_SESSION_SQL = `SELECT 1 AS hit FROM sessions s
  WHERE s.id = ? AND (
    s.user_send_at IS NOT NULL
    OR s.active_turn_started_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
  )
  LIMIT 1`;

const ACTIVE_PR_FOLLOW_SCHEDULE_SQL = `SELECT 1 AS hit FROM schedules
  WHERE target_session_id = ? AND status = 'active'
    AND pr_trigger IS NOT NULL AND trim(pr_trigger) != ''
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

type QuietArchiveVeto = boolean | 'collaboration';

export interface QuietArchiveAttempt {
  readonly afterCollaboration: boolean;
  readonly userActionsUnchanged?: () => boolean;
  isCurrent(): boolean;
  finish(result?: 'collaboration' | 'archived'): void;
}

export async function shouldKeepSilentDispatchOpen(row: ArchiveCandidateRow): Promise<QuietArchiveVeto> {
  const db = getDbClient();
  if (row.worktreePath && await isWorktreeDirty(row.worktreePath).catch(() => true)) return true;
  try {
    if (await db.queryOne(ACTIVE_PR_FOLLOW_SCHEDULE_SQL, [row.id])) return true;
    return await db.queryOne(ACTIVE_ORCA_COLLABORATION_SQL, [row.id, row.id]) ? 'collaboration' : false;
  } catch {
    return true;
  }
}

export interface QuietRunArchivePorts {
  priorHeldClientIds?: ReadonlySet<string>;
  assertOwner?(): void;
  getLiveSession(sessionId: string): Session | null | undefined;
  lastUserActionAt(sessionId: string): number | null;
  isBusy(sessionId: string): boolean;
  hasPendingInput(sessionId: string): boolean;
  hasInflightScheduledRun(sessionId: string, excludeRunId?: string): boolean;
  pendingTurnEndWork?(sessionId: string): Promise<void> | undefined;
  waitForSettlement?(sessionId: string, isUnattended: () => boolean, excludeRunId?: string): Promise<void>;
  flushQueueSnapshots?(sessionId: string): Promise<void>;
  shouldKeepOpen?(row: ArchiveCandidateRow): Promise<QuietArchiveVeto> | QuietArchiveVeto;
  writeArchive(sessionId: string, options: {
    beforeWrite(): void;
    beforeCleanup(): void;
    archivedAt: number | null;
  }): Promise<void>;
  writeDeleteUnused?(sessionId: string, options: { beforeWrite(): void }): Promise<void>;
  afterDeleteUnused?(sessionId: string): Promise<void> | void;
}

export function createQuietRunArchive(ports: QuietRunArchivePorts) {
  const noUserActionSince = (id: string, since: number) => (ports.lastUserActionAt(id) ?? 0) < since;
  const isUnattendedAndIdle = (id: string, isUnattended: () => boolean, excludeRunId?: string) =>
    isUnattended()
    && !ports.isBusy(id)
    && !ports.hasPendingInput(id)
    && !ports.hasInflightScheduledRun(id, excludeRunId);
  const pendingSnapshot = (id: string) => {
    const session = ports.getLiveSession(id);
    return session ? pendingTurnEndSnapshot(session) : undefined;
  };
  const isSettled = (id: string, isUnattended: () => boolean, excludeRunId?: string) =>
    isUnattendedAndIdle(id, isUnattended, excludeRunId)
    && !pendingSnapshot(id)
    && !ports.pendingTurnEndWork?.(id);
  const settle = async (id: string, isUnattended: () => boolean, excludeRunId?: string): Promise<boolean> => {
    ports.assertOwner?.();
    if (ports.waitForSettlement) {
      await ports.waitForSettlement(id, isUnattended, excludeRunId);
      ports.assertOwner?.();
    }
    if (!isUnattendedAndIdle(id, isUnattended, excludeRunId)) return false;
    for (let pass = 0; pass < 4; pass++) {
      const snapshot = pendingSnapshot(id);
      const turnEndWork = ports.pendingTurnEndWork?.(id);
      if (!snapshot && !turnEndWork) break;
      if (snapshot) await snapshot;
      if (turnEndWork) await turnEndWork;
      ports.assertOwner?.();
      if (!isUnattendedAndIdle(id, isUnattended, excludeRunId)) return false;
    }
    if (ports.flushQueueSnapshots) {
      await ports.flushQueueSnapshots(id);
      ports.assertOwner?.();
    }
    return isSettled(id, isUnattended, excludeRunId);
  };

  return {
    async archiveIfUntouched(
      id: string,
      since: number,
      archivedAt: number | null = null,
      excludeRunId?: string,
      attempt?: QuietArchiveAttempt,
    ): Promise<void> {
      const userActionsUnchanged = () => attempt?.userActionsUnchanged?.() ?? noUserActionSince(id, since);
      const isUnattended = () => (!attempt || attempt.isCurrent()) && userActionsUnchanged();
      const canArchive = () => isSettled(id, isUnattended, excludeRunId);
      if (!await settle(id, isUnattended, excludeRunId)) return;

      await withSessionRouteLock(id, async () => {
        ports.assertOwner?.();
        if (!canArchive()) return;
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow>(CANDIDATE_SQL, [id]);
        if (!row || row.status !== 'active' || row.pinnedAt != null || (row.snoozedAt ?? 0) >= since) return;
        if (row.queued) {
          const held = ports.priorHeldClientIds;
          if (!held?.size) return;
          const snapshot = await loadAgentInputQueueSnapshotState(id, { repair: false });
          ports.assertOwner?.();
          if (snapshot.orcaReportsStopped || snapshot.queuePausedByUser || !snapshot.items.length
            || snapshot.items.some(item => item.unsentGeneration || item.pendingEdit || !isPriorHeldInput(item, held))) return;
        }
        const ownerMessageSql = attempt?.afterCollaboration
          ? OWNER_MESSAGE_SINCE_WITH_WORKER_CHECK_SQL
          : OWNER_MESSAGE_SINCE_SQL;
        if (await db.queryOne(ownerMessageSql, [id, since])) return;
        if (ports.shouldKeepOpen) {
          ports.assertOwner?.();
          const veto = await ports.shouldKeepOpen(row);
          ports.assertOwner?.();
          if (veto) {
            if (veto === 'collaboration' && canArchive()) attempt?.finish('collaboration');
            return;
          }
        }

        const superseded = new Error('Quiet round no longer owns the idle task');
        const beforeWrite = () => {
          ports.assertOwner?.();
          if (!canArchive()) throw superseded;
        };
        const beforeCleanup = () => {
          ports.assertOwner?.();
          if (!isSettled(id, userActionsUnchanged, excludeRunId)) throw superseded;
        };
        try {
          await ports.writeArchive(id, { beforeWrite, beforeCleanup, archivedAt });
          attempt?.finish('archived');
        } catch (error) {
          if (error !== superseded) throw error;
        }
      });
    },

    async deleteUnusedIfUntouched(id: string, since: number, excludeRunId?: string): Promise<void> {
      if (!ports.writeDeleteUnused) return;
      const isUnattended = () => noUserActionSince(id, since);
      if (!await settle(id, isUnattended, excludeRunId)) return;

      let deleted = false;
      await withSessionRouteLock(id, async () => {
        ports.assertOwner?.();
        const db = getDbClient();
        const row = await db.queryOne<ArchiveCandidateRow>(CANDIDATE_SQL, [id]);
        if (!row || row.status !== 'active' || row.pinnedAt != null || row.queued
          || (row.snoozedAt ?? 0) >= since) return;
        if (await db.queryOne(USED_SESSION_SQL, [id])) return;

        const superseded = new Error('Unused scheduled session is no longer idle');
        const beforeWrite = () => {
          ports.assertOwner?.();
          if (!isSettled(id, isUnattended, excludeRunId)) throw superseded;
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
