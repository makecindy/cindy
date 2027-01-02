import { imRouteColumns, isBoundInboxSession } from '../hook-control/inboxBinding.js';
import { inArray, sql } from 'drizzle-orm';
import {
  parseTurnInboxPolicy,
  type AutoRunTiming,
  type TaskInboxState,
} from '@cindy/maker-shared/live-task-priority';
import { sessions } from './schema.js';
import { queryAutoRunTimings } from './autoRunTimings.js';
import { getDbClient } from './client/current.js';
import { schedulerLastUserMessageOriginSql } from './sessionLastUserMessageOrigin.js';
import { isTeammateInboxTask } from '../../shared/sessionInbox.js';

export interface SessionInboxFacts extends TaskInboxState {
  kind: 'canonical' | 'teammate-task' | 'task';
  autoRuns?: readonly AutoRunTiming[];
}

const FACTS_BATCH_SIZE = 200;

const iso = (ms: number | null): string | null => {
  const date = new Date(ms ?? NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

export async function readSessionInboxFacts(sessionId: string): Promise<SessionInboxFacts | null> {
  return (await readSessionInboxFactsBatch([sessionId])).get(sessionId) ?? null;
}

export async function readSessionInboxFactsBatch(
  sessionIds: readonly string[],
): Promise<Map<string, SessionInboxFacts>> {
  const db = getDbClient().drizzle;
  const facts = new Map<string, SessionInboxFacts>();
  for (let offset = 0; offset < sessionIds.length; offset += FACTS_BATCH_SIZE) {
    const rows = await db
      .select({
        id: sessions.id,
        status: sessions.status,
        pinnedAt: sessions.pinnedAt,
        snoozedUntil: sessions.snoozedUntil,
        snoozedAt: sessions.snoozedAt,
        userSendAt: sessions.userSendAt,
        lastTurnEndedAt: sessions.lastTurnEndedAt,
        lastActivityAt: sessions.lastActivityAt,
        inboxHandledAt: sessions.inboxHandledAt,
        lastTurnInboxPolicy: sessions.lastTurnInboxPolicy,
        source: sessions.source,
        ...imRouteColumns(sessions),
        projectDir: sessions.projectDir,
        workingDir: sessions.workingDir,
        worktreePath: sessions.worktreePath,
        companionRole: sql<string | null>`(SELECT l.role FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1)`,
        lastUserMessageOrigin: schedulerLastUserMessageOriginSql,
      })
      .from(sessions)
      .where(inArray(sessions.id, sessionIds.slice(offset, offset + FACTS_BATCH_SIZE)));
    const autoRunIds = rows.filter((row) => row.lastTurnInboxPolicy !== 'notify').map((row) => row.id);
    const timings = autoRunIds.length ? await queryAutoRunTimings(db, autoRunIds) : undefined;
    for (const row of rows) facts.set(row.id, toInboxFacts(row, timings?.get(row.id)));
  }
  return facts;
}

type InboxFactsRow = Pick<typeof sessions.$inferSelect,
  | 'id' | 'status' | 'pinnedAt' | 'snoozedUntil' | 'snoozedAt' | 'userSendAt' | 'lastTurnEndedAt' | 'lastActivityAt'
  | 'inboxHandledAt' | 'lastTurnInboxPolicy' | 'source' | 'projectDir' | 'workingDir' | 'worktreePath'
  | keyof ReturnType<typeof imRouteColumns>> & {
  companionRole: string | null;
  lastUserMessageOrigin: string | null;
};

function toInboxFacts(row: InboxFactsRow, autoRuns: readonly AutoRunTiming[] | undefined): SessionInboxFacts {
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
    ...(autoRuns ? { autoRuns } : {}),
    imInboxBound: isBoundInboxSession(row),
    worktreePath: row.worktreePath,
    lastTurnInboxPolicy: parseTurnInboxPolicy(row.lastTurnInboxPolicy),
    kind: canonical ? 'canonical' : isTeammateInboxTask({
      source: row.source,
      companion: row.companionRole ? { role: row.companionRole } : null,
      projectDir: row.projectDir,
      workingDir: row.workingDir,
      lastUserMessageOrigin: row.lastUserMessageOrigin,
    }) ? 'teammate-task' : 'task',
  };
}
