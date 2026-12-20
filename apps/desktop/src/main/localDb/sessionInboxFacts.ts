import { imRouteColumns, isBoundInboxSession } from '../hook-control/inboxBinding.js';
import { eq, sql } from 'drizzle-orm';
import { type TaskInboxState } from '@cindy/maker-shared/live-task-priority';
import { sessions } from './schema.js';
import { getDbClient } from './client/current.js';
import { lastUserMessageOriginSql } from './sessionLastUserMessageOrigin.js';
import { isTeammateInboxTask } from '../../shared/sessionInbox.js';

export interface SessionInboxFacts extends TaskInboxState {
  kind: 'canonical' | 'teammate-task' | 'task';
}

const iso = (ms: number | null): string | null => (ms == null ? null : new Date(ms).toISOString());

export async function readSessionInboxFacts(sessionId: string): Promise<SessionInboxFacts | null> {
  const [row] = await getDbClient()
    .drizzle.select({
      status: sessions.status,
      pinnedAt: sessions.pinnedAt,
      snoozedUntil: sessions.snoozedUntil,
      snoozedAt: sessions.snoozedAt,
      userSendAt: sessions.userSendAt,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      lastActivityAt: sessions.lastActivityAt,
      inboxHandledAt: sessions.inboxHandledAt,
      source: sessions.source,
      ...imRouteColumns(sessions),
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      companionRole: sql<string | null>`(SELECT l.role FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1)`,
      lastUserMessageOrigin: lastUserMessageOriginSql,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row) return null;
  const canonical = row.companionRole === 'canonical';
  const inputAt = canonical
    ? Math.max(row.userSendAt ?? 0, row.lastTurnEndedAt ?? 0) || null
    : row.userSendAt;
  return {
    status: row.status,
    pinnedAt: iso(row.pinnedAt),
    snoozedUntil: iso(row.snoozedUntil),
    snoozedAt: iso(row.snoozedAt),
    userSendAt: iso(inputAt),
    lastActivityAt: iso(row.lastActivityAt),
    inboxHandledAt: iso(row.inboxHandledAt),
    imInboxBound: isBoundInboxSession({ ...row, id: sessionId }),
    kind: canonical ? 'canonical' : isTeammateInboxTask({
      source: row.source,
      companion: row.companionRole ? { role: row.companionRole } : null,
      projectDir: row.projectDir,
      workingDir: row.workingDir,
      lastUserMessageOrigin: row.lastUserMessageOrigin,
    }) ? 'teammate-task' : 'task',
  };
}
