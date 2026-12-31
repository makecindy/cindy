import type { QuietTurnArchiveInput } from '../../shared/agentInputQueue.js';
import type { DbClient } from '../localDb/client/DbClient.js';

const DISPATCHED_BY_TARGET_SQL = `SELECT 1 AS hit FROM sessions child
  WHERE child.id = ? AND (
    CASE WHEN json_valid(child.created_by_session)
      THEN json_extract(child.created_by_session, '$.kind') = 'session'
        AND json_extract(child.created_by_session, '$.sessionId') = ?
        AND json_extract(child.created_by_session, '$.deviceId') IS NULL
      ELSE 0 END
    OR (
      SELECT MIN(created_at) FROM messages
      WHERE session_id = child.id AND role = 'user' AND CASE WHEN json_valid(agent_meta)
        THEN json_extract(agent_meta, '$.origin.kind') = 'session'
          AND json_extract(agent_meta, '$.origin.senderSessionId') = ?
          AND json_extract(agent_meta, '$.origin.dispatchReceipt') IS NULL
          AND json_extract(agent_meta, '$.origin.replyUnavailable') IS NULL
          AND json_extract(agent_meta, '$.origin.groupThread') IS NULL
          AND json_extract(agent_meta, '$.origin.groupRequest') IS NULL
          AND json_extract(agent_meta, '$.origin.pluginReply') IS NULL
        ELSE 0 END
    ) < COALESCE((
      SELECT MIN(created_at) FROM messages
      WHERE session_id = ? AND role = 'user' AND CASE WHEN json_valid(agent_meta)
        THEN json_extract(agent_meta, '$.origin.kind') = 'session'
          AND json_extract(agent_meta, '$.origin.senderSessionId') = child.id
        ELSE 0 END
    ), 9e15)
  )
  LIMIT 1`;

export interface DispatcherReplyRequest {
  senderSessionId: string | undefined;
  targetSessionId: string;
  answersCurrentDispatch: boolean;
  senderVerified: boolean;
}

export interface DispatcherReplyPorts {
  db(): Pick<DbClient, 'queryOne'>;
  readTarget(sessionId: string): Promise<{ status: string; archivedAt?: number | null } | null>;
  pendingQuietArchive(sessionId: string): QuietTurnArchiveInput | undefined;
  restoreArchived(sessionId: string): Promise<void>;
  onRestoreFailed(error: unknown): void;
  now(): number;
}

export interface DispatcherReply {
  restored: boolean;
  quietArchive: QuietTurnArchiveInput;
}

async function wasDispatchedByTarget(
  db: Pick<DbClient, 'queryOne'>,
  senderSessionId: string,
  targetSessionId: string,
): Promise<boolean> {
  return Boolean(await db.queryOne(DISPATCHED_BY_TARGET_SQL, [
    senderSessionId, targetSessionId, targetSessionId, targetSessionId,
  ]));
}

export async function prepareDispatcherReply(
  request: DispatcherReplyRequest,
  ports: DispatcherReplyPorts,
): Promise<DispatcherReply | null> {
  const { senderSessionId, targetSessionId } = request;
  if (!senderSessionId || senderSessionId === targetSessionId) return null;
  if (!request.answersCurrentDispatch && !request.senderVerified) return null;
  const target = await ports.readTarget(targetSessionId);
  const archived = target?.status === 'archived';
  const pending = target?.status === 'active' ? ports.pendingQuietArchive(targetSessionId) : undefined;
  if (!archived && !pending) return null;
  if (!request.answersCurrentDispatch && !await wasDispatchedByTarget(ports.db(), senderSessionId, targetSessionId)) {
    return null;
  }
  if (pending) {
    return {
      restored: false,
      quietArchive: {
        startedAtMs: pending.startedAtMs,
        createdForSilentDispatch: false,
        priorArchivedAt: pending.priorArchivedAt,
      },
    };
  }
  const startedAtMs = ports.now();
  try {
    await ports.restoreArchived(targetSessionId);
  } catch (error) {
    ports.onRestoreFailed(error);
    return null;
  }
  return {
    restored: true,
    quietArchive: { startedAtMs, createdForSilentDispatch: false, priorArchivedAt: target?.archivedAt ?? null },
  };
}
