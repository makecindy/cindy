import { and, desc, eq, gt, gte, isNull, or, sql } from 'drizzle-orm';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import type { AgentSwitchBoundaryContent } from '../maker-ipc/sessionAgentSwitchHandler.js';
import { estimateHandoffTokens, handoffPreviewText, type UserReplayHandoff } from '../maker-ipc/agentHandoff.js';
import { getDbClient } from './client/current.js';
import { safeStringify } from './mapper.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

function authorityRolePredicate() {
  return sql`${messages.role} IN ('user', 'ask_user', 'plan_review')`;
}

function boundaryRolePredicate() {
  return sql`${messages.role} IN ('context_rebuild', 'agent_switch')`;
}

function visibleRolePredicate() {
  return sql`${messages.role} IN ('user', 'assistant')`;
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

async function findLatestAgentHandoffBoundary(
  sessionId: string,
  clearedAt: number | null,
  db = getDbClient().drizzle,
) {
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const [boundary] = await db
    .select({
      rowid: messageRowid,
      role: messages.role,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRolePredicate(),
        or(
          and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
          eq(messages.role, 'context_rebuild'),
        ),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  return boundary;
}

export async function hasFreshPendingHandoff(
  sessionId: string,
  agentKind: string,
  after: number,
): Promise<boolean> {
  const boundary = await findLatestAgentHandoffBoundary(sessionId, after);
  if (!boundary) return false;
  try {
    const content = JSON.parse(boundary.content) as (Partial<AgentSwitchBoundaryContent> & {
      reason?: unknown;
      handoff?: unknown;
    }) | null;
    if (boundary.role === 'context_rebuild') {
      return content?.reason === 'model-window-switch' && content.consumed === false &&
        typeof content.handoff === 'string' && content.handoff.length > 0;
    }
    if (boundary.role !== 'agent_switch') return false;
    return content?.resumed === false && content.consumed === false &&
      content.toAgentKind === agentKind && !!content.fromAgentKind && content.fromAgentKind !== content.toAgentKind;
  } catch {
    return false;
  }
}

export async function hasPendingMessageRewind(sessionId: string, clearedAt: number | null): Promise<boolean> {
  const boundary = await findLatestAgentHandoffBoundary(sessionId, clearedAt);
  if (boundary?.role !== 'context_rebuild') return false;
  try {
    const marker = JSON.parse(boundary.content) as { reason?: unknown; consumed?: unknown } | null;
    return marker?.reason === 'message-rewind' && marker.consumed === false;
  } catch {
    return false;
  }
}

export async function findPendingAgentHandoff(sessionId: string): Promise<string | null> {
  return (await findPendingAgentHandoffEntry(sessionId))?.text ?? null;
}

export async function findPendingAgentHandoffEntry(sessionId: string): Promise<{
  text: string;
  replay?: UserReplayHandoff;
} | null> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const boundary = await findLatestAgentHandoffBoundary(sessionId, sessRow?.clearedAt ?? null, db);
  if (!boundary) return null;
  let parsed: { handoff?: unknown; consumed?: unknown; accountReplay?: Partial<UserReplayHandoff> };
  try {
    parsed = JSON.parse(boundary.content) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.handoff !== 'string' || !parsed.handoff || parsed.consumed === true) return null;
  const text = parsed.handoff;
  if (parsed.consumed === false) {
    const replay = parsed.accountReplay;
    return typeof replay?.userClientId === 'string' && replay.userClientId && typeof replay.text === 'string'
      ? { text, replay: { userClientId: replay.userClientId, text: replay.text } }
      : { text };
  }
  if (boundary.role === 'context_rebuild') return { text };
  const [userAfter] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        authorityRolePredicate(),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        sql`(${messages.createdAt}, ${messageRowid}) > (${boundary.createdAt}, ${boundary.rowid})`,
      ),
    )
    .limit(1);
  if (userAfter) return null;
  return { text };
}

export async function hasPendingSharedRecoveryHandoff(sessionId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt, agentDeviceId: sessions.agentDeviceId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!sessRow || !isProviderShareAgentDeviceId(sessRow.agentDeviceId)) return false;
  const boundary = await findLatestAgentHandoffBoundary(sessionId, sessRow.clearedAt, db);
  if (boundary?.role !== 'context_rebuild') return false;
  try {
    const marker = JSON.parse(boundary.content) as { reason?: unknown; consumed?: unknown } | null;
    return marker?.reason === 'native-session-recovery' && marker.consumed === false;
  } catch {
    return false;
  }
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
        visibleRolePredicate(),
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
          authorityRolePredicate(),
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
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessRow?.clearedAt ?? null;
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const [boundary] = await db
    .select({ clientId: messages.clientId, role: messages.role, content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRolePredicate(),
        or(
          and(eq(messages.role, 'agent_switch'), isNull(messages.rewindAt)),
          eq(messages.role, 'context_rebuild'),
        ),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!boundary) return;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(boundary.content) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    parsed = value as Record<string, unknown>;
  } catch {
    return;
  }
  if (parsed.consumed === true) return;
  delete parsed.accountReplay;
  const trimmedFields: Record<string, unknown> = {};
  if (typeof parsed.handoff === 'string' && parsed.handoff.length > 0) {
    const preview = handoffPreviewText(parsed.handoff);
    if (preview !== parsed.handoff) {
      trimmedFields.handoff = preview;
      if (typeof parsed.handoffChars !== 'number') {
        trimmedFields.handoffChars = parsed.handoff.length;
      }
      if (typeof parsed.handoffTokens !== 'number') {
        trimmedFields.handoffTokens = estimateHandoffTokens(parsed.handoff);
      }
    }
  }
  const nextContent = { ...parsed, ...trimmedFields, consumed: true };
  if (boundary.role === 'agent_switch') {
    assertCommit?.();
    await ports.updateAgentSwitchBoundaryContent(sessionId, boundary.clientId, nextContent, ownerScope);
    return;
  }
  const update = db.update(messages)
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
