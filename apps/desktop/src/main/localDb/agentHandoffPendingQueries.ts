import { and, desc, eq, gt, gte, isNull, or, sql } from 'drizzle-orm';
import type { DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getDbClient } from './client/current.js';
import { safeStringify } from './mapper.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

const BOUNDARY_SCAN_LIMIT = 20;

interface HandoffBoundaryRow {
  rowid: number;
  clientId: string;
  role: string;
  createdAt: number;
  parsed: Record<string, unknown> & { handoff: string };
}

async function findLatestHandoffBoundary(sessionId: string): Promise<HandoffBoundaryRow | null> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessRow?.clearedAt ?? null;
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const rows = await db
    .select({
      rowid: messageRowid,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        or(
          and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
          eq(messages.role, 'context_rebuild'),
        ),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(BOUNDARY_SCAN_LIMIT);
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content) as unknown;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const content = parsed as Record<string, unknown>;
    const handoff = content.handoff;
    if (typeof handoff !== 'string' || handoff.length === 0) {
      if (content.switchReason === 'start-failed') continue;
      return null;
    }
    return {
      rowid: row.rowid,
      clientId: row.clientId,
      role: row.role,
      createdAt: row.createdAt,
      parsed: { ...content, handoff },
    };
  }
  return null;
}

export interface AgentHandoffConsumedPorts {
  captureOwnerBroadcastScope(): DataOwnerBroadcastScope | null;
  updateAgentSwitchBoundaryContent(
    sessionId: string,
    clientId: string,
    content: unknown,
    ownerScope: DataOwnerBroadcastScope | null,
  ): Promise<unknown>;
}

export async function findPendingAgentHandoff(sessionId: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const boundary = await findLatestHandoffBoundary(sessionId);
  if (!boundary) return null;
  const handoff = boundary.parsed.handoff;
  if (boundary.parsed.consumed === true) return null;
  if (boundary.parsed.consumed === false) return handoff;
  if (boundary.role === 'context_rebuild') return handoff;
  const [userAfter] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        or(
          gt(messages.createdAt, boundary.createdAt),
          and(eq(messages.createdAt, boundary.createdAt), gt(messageRowid, boundary.rowid)),
        ),
      ),
    )
    .limit(1);
  if (userAfter) return null;
  return handoff;
}

export async function findPendingForkOrigin(sessionId: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({
      parentSessionId: sessions.parentSessionId,
      createdAt: sessions.createdAt,
      clearedAt: sessions.clearedAt,
      totalTokenUsage: sessions.totalTokenUsage,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!sessRow?.parentSessionId) return null;
  if (sessRow.clearedAt !== null && sessRow.clearedAt >= sessRow.createdAt) return null;
  const [assistantAfterFork] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
        gte(messages.createdAt, sessRow.createdAt),
      ),
    )
    .limit(1);
  if (assistantAfterFork) return null;
  if ((sessRow.totalTokenUsage ?? 0) > 0) {
    const [userAfterFork] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'user'),
          isNull(messages.rewindAt),
          gte(messages.createdAt, sessRow.createdAt),
        ),
      )
      .limit(1);
    if (userAfterFork) return null;
  }
  return sessRow.parentSessionId;
}

export async function findForkParentSessionId(sessionId: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({
      parentSessionId: sessions.parentSessionId,
      createdAt: sessions.createdAt,
      clearedAt: sessions.clearedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!sessRow?.parentSessionId) return null;
  if (sessRow.clearedAt !== null && sessRow.clearedAt >= sessRow.createdAt) return null;
  return sessRow.parentSessionId;
}

export async function markLatestAgentHandoffConsumedWithPorts(
  ports: AgentHandoffConsumedPorts,
  sessionId: string,
  assertCommit?: () => void,
): Promise<void> {
  const ownerScope = ports.captureOwnerBroadcastScope();
  const boundary = await findLatestHandoffBoundary(sessionId);
  if (!boundary) return;
  const parsed = boundary.parsed;
  if (parsed.consumed === true) return;
  const nextContent = { ...parsed, consumed: true };
  if (boundary.role === 'agent_switch') {
    assertCommit?.();
    await ports.updateAgentSwitchBoundaryContent(sessionId, boundary.clientId, nextContent, ownerScope);
    return;
  }
  const update = getDbClient().drizzle.update(messages)
    .set({ content: safeStringify(nextContent) })
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, boundary.clientId),
        eq(messages.role, 'context_rebuild'),
      ),
    );
  if (assertCommit) {
    assertCommit();
    update.run();
  } else {
    await update;
  }
}
