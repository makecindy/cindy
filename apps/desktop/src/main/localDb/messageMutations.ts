import { and, desc, eq, exists, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from './client/DbClient.js';
import { messages, sessions } from './schema.js';
import { isValidJsonString, safeStringify, serializeMessageContent, serializePersistedAgentMeta } from './mapper.js';
import { drizzleForWrite } from './client/drizzleProxy.js';
import { assertMemberFence, memberWriter } from '../device-link/memberWriteFence.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { cancelPendingAsyncAskUserByRequestId } from './staleAsyncAskUserReconcile.js';
import { trackShownCardWrite } from '../git-context/shownCards.js';

export async function writeWindowMessageAgentMeta(
  client: DbClient,
  sessionId: string,
  clientId: string,
  agentMeta: unknown,
  assertCommit?: () => void,
): Promise<void> {
  if (agentMeta !== null && (typeof agentMeta !== 'object' || Array.isArray(agentMeta))) {
    throwIpcError('INVALID_PARAMS', 'agentMeta 必须是对象或 null');
  }
  const metadata = agentMeta ? { ...(agentMeta as Record<string, unknown>) } : null;
  if (metadata) {
    delete metadata.autoReviewUserText;
    delete metadata.botOpening;
  }
  const serialized = metadata ? JSON.stringify(metadata) : null;
  const update = drizzleForWrite(client, assertCommit).update(messages).set({ agentMeta: sql`CASE
    WHEN CASE WHEN json_valid(${messages.agentMeta}) THEN json_type(${messages.agentMeta}, '$.autoReviewUserText') END IN ('text', 'object')
    THEN json_set(${serialized ?? '{}'}, '$.autoReviewUserText', json_extract(${messages.agentMeta}, '$.autoReviewUserText'))
    ELSE ${serialized} END` }).where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)));
  if (!client.drizzleWithPreSend) assertCommit?.();
  await update.run();
}

async function serializeMessageContentForUpdate(
  client: DbClient,
  sessionId: string,
  clientId: string,
  content: unknown,
  roleHint?: string,
): Promise<string> {
  if (typeof content !== 'string' || !isValidJsonString(content)) {
    return safeStringify(content);
  }
  let role = roleHint;
  if (role === undefined) {
    const [existing] = await client.drizzle
      .select({ role: messages.role })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)))
      .limit(1);
    role = existing?.role;
  }
  return serializeMessageContent(role, content);
}

export async function writeMessageContentRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
  content: unknown,
  autoReviewAnswer?: { text: string; acceptedAt: number; replyClientId?: string },
  assertCommit?: () => void,
  remoteReadCursor?: { runId: string; offset: number; projectionIndex?: number },
  toolResultIsError?: boolean | null,
  unlessRewound?: boolean,
  role?: string,
): Promise<typeof messages.$inferSelect | undefined> {
  if (client.captureWorkerRestart && autoReviewAnswer && content && typeof content === 'object') {
    const question = content as Record<string, unknown>;
    if (question.delivery === 'async' && question.status === 'cancelled' && typeof question.requestId === 'string') {
      const [row] = await cancelPendingAsyncAskUserByRequestId(client, sessionId, question.requestId, autoReviewAnswer.acceptedAt, {
        clientId, withdrawalReason: typeof question.withdrawalReason === 'string' ? question.withdrawalReason : undefined,
      });
      return row;
    }
  }
  const roleHint =
    role ??
    (remoteReadCursor !== undefined
      ? 'assistant'
      : toolResultIsError !== undefined
        ? 'tool_result'
        : autoReviewAnswer !== undefined
          ? 'ask_user'
          : undefined);
  const serialized = await serializeMessageContentForUpdate(client, sessionId, clientId, content, roleHint);
  return trackShownCardWrite(client, { sessionId, clientId, content: serialized }, () =>
    writeSerializedContentRow(client, sessionId, clientId, serialized, autoReviewAnswer, assertCommit, remoteReadCursor,
      toolResultIsError, unlessRewound));
}

async function writeSerializedContentRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
  serialized: string,
  autoReviewAnswer: { text: string; acceptedAt: number; replyClientId?: string } | undefined,
  assertCommit: (() => void) | undefined,
  remoteReadCursor: { runId: string; offset: number; projectionIndex?: number } | undefined,
  toolResultIsError: boolean | null | undefined,
  unlessRewound: boolean | undefined,
): Promise<typeof messages.$inferSelect | undefined> {
  const db = client.drizzle;
  let skipped = false;
  if (remoteReadCursor !== undefined || toolResultIsError !== undefined) {
    const meta = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} ELSE '{}' END`;
    const update = drizzleForWrite(client, assertCommit).update(messages)
      .set({
        content: serialized,
        agentMeta: remoteReadCursor !== undefined
          ? sql`json_set(${meta}, '$.remoteReadCursor', json(${JSON.stringify(remoteReadCursor)}))`
          : sql`json_patch(${meta}, ${JSON.stringify({ toolResultIsError })})`,
      })
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
        eq(messages.role, remoteReadCursor !== undefined ? 'assistant' : 'tool_result'), isNull(messages.rewindAt)));
    if (!client.drizzleWithPreSend) assertCommit?.();
    if ((await update.run()).changes === 0) {
      if (!unlessRewound) return undefined;
      skipped = true;
    }
  } else if (autoReviewAnswer !== undefined) {
    await db
      .update(messages)
      .set({
        content: serialized,
        agentMeta: sql`json_set(CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} ELSE '{}' END,
        '$.autoReviewUserText', json(${JSON.stringify(autoReviewAnswer)}))`,
      })
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.clientId, clientId),
          inArray(messages.role, ['ask_user', 'plan_review']),
        ),
      );
  } else {
    const { changes } = await client.tx('message.updateContent',
      { sessionId, clientId, content: serialized, ...(unlessRewound ? { unlessRewound } : {}) }, undefined, assertCommit);
    skipped = unlessRewound === true && changes === 0;
  }
  const [row] = await db
    .select({
      id: messages.id,
      clientId: messages.clientId,
      sessionId: messages.sessionId,
      role: messages.role,
      toolUseId: messages.toolUseId,
      agentMeta: messages.agentMeta,
      agentKind: messages.agentKind,
      createdAt: messages.createdAt,
      rewindAt: messages.rewindAt,
    })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)))
    .limit(1);
  if (skipped) {
    if (row?.rewindAt != null) throwIpcError('PRECONDITION_FAILED', 'Message was undone');
    return undefined;
  }
  return row ? { ...row, content: serialized } : undefined;
}

export async function markOversizedInputSkippedRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
): Promise<typeof messages.$inferSelect | undefined> {
  const db = client.drizzle;
  const meta = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN
    CASE WHEN json_type(${messages.agentMeta}) = 'object' THEN ${messages.agentMeta} ELSE '{}' END
    ELSE '{}' END`;
  const task = db.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.id, sessionId),
    sql`${sessions.status} != 'deleted'`,
    or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
  ));
  const [row] = await db.update(messages)
    .set({ agentMeta: sql`json_set(${meta}, '$.inputNotice', 'oversized-input-skipped')` })
    .where(and(
      eq(messages.sessionId, sessionId),
      eq(messages.clientId, clientId),
      eq(messages.role, 'user'),
      isNull(messages.rewindAt),
      sql`json_extract(${meta}, '$.autoResume') IS NOT 1`,
      sql`json_extract(${meta}, '$.inputNotice') IS NULL`,
      exists(task),
    )).returning();
  return row;
}

export async function rollbackAssistantMessageRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
  isCurrent: () => boolean,
): Promise<typeof messages.$inferSelect | null> {
  if (!isCurrent()) return null;
  const [row] = await client.drizzle
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, clientId),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
      ),
    )
    .limit(1);
  if (!row || !isCurrent()) return null;
  const result = await client.tx('message.insert', {
    id: row.id,
    clientId: row.clientId,
    sessionId: row.sessionId,
    role: row.role,
    content: row.content,
    toolUseId: row.toolUseId,
    agentMeta: row.agentMeta,
    agentKind: row.agentKind,
    createdAt: row.createdAt,
    guarded: false,
    publication: 'rollback',
  });
  return result.changes === 0 ? null : row;
}

export function parseAgentMetaRecord(agentMeta: string | null): Record<string, unknown> | null {
  if (!agentMeta) return null;
  try {
    const parsed = JSON.parse(agentMeta);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface VisibleToolUseMessageLink {
  clientId: string;
  toolUseId: string;
  backgroundBash?: boolean;
}

export interface MessageAgentMetaPatchResult {
  previous: Record<string, unknown>;
  next: Record<string, unknown>;
}

function isBackgroundBashResult(value: unknown): value is { taskId: string; summary?: unknown } {
  return !!value && typeof value === 'object' && 'taskId' in value && typeof value.taskId === 'string';
}

function mergeAgentMetaPatch(agentMeta: string | null, patch: Record<string, unknown>) {
  const previous = parseAgentMetaRecord(agentMeta) ?? {};
  const next = { ...previous, ...patch };
  const incoming = patch.backgroundBashResult;
  const stored = previous.backgroundBashResult;
  if (
    isBackgroundBashResult(incoming) && incoming.summary === undefined &&
    isBackgroundBashResult(stored) && stored.taskId === incoming.taskId &&
    typeof stored.summary === 'string' && /^exit code -?[0-9]{1,4}$/.test(stored.summary)
  ) {
    next.backgroundBashResult = { ...incoming, summary: stored.summary };
  }
  return { previous, next, serialized: serializePersistedAgentMeta(next) };
}

const MAX_AGENT_META_PATCH_ATTEMPTS = 8;

export async function patchMessageAgentMetaWithResultRow(
  dbClient: DbClient,
  sessionId: string,
  clientId: string,
  patch: Record<string, unknown>,
  guard?: () => void,
): Promise<MessageAgentMetaPatchResult | null> {
  const key = and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId));
  if (guard) {
    guard();
    if (!dbClient.withMemberDatabase) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded metadata writer unavailable');
    return dbClient.withMemberDatabase(db => db.transaction(() => {
      guard();
      const fence = memberWriter.getStore();
      if (fence) assertMemberFence(db, fence);
      const store = drizzle(db);
      const row = store.select({ agentMeta: messages.agentMeta }).from(messages).where(key).get();
      if (!row) return null;
      const { previous, next, serialized } = mergeAgentMetaPatch(row.agentMeta, patch);
      store.update(messages).set({ agentMeta: serialized }).where(key).run();
      guard();
      return { previous, next };
    }).immediate());
  }
  const db = dbClient.drizzle;
  let messageId: string | undefined;
  for (let attempt = 0; attempt < MAX_AGENT_META_PATCH_ATTEMPTS; attempt++) {
    const [row] = await db
      .select({ id: messages.id, agentMeta: messages.agentMeta })
      .from(messages)
      .where(key)
      .limit(1);
    if (!row || (messageId !== undefined && messageId !== row.id)) return null;
    messageId = row.id;
    const { previous, next, serialized } = mergeAgentMetaPatch(row.agentMeta, patch);
    const result = await db
      .update(messages)
      .set({ agentMeta: serialized })
      .where(and(key, eq(messages.id, messageId), sql`${messages.agentMeta} IS ${row.agentMeta}`))
      .run();
    if (result.changes === 1) return { previous, next };
  }
  throw new Error('Message metadata kept changing during update');
}

export async function findVisibleToolUseMessageByAliasesRow(
  dbClient: DbClient,
  sessionId: string,
  aliases: readonly string[],
): Promise<VisibleToolUseMessageLink | null> {
  const normalizedAliases = [...new Set(aliases.filter((alias) => alias.length > 0))];
  if (!sessionId || normalizedAliases.length === 0) return null;
  const [row] = await dbClient.drizzle
    .select({
      clientId: messages.clientId,
      toolUseId: messages.toolUseId,
      backgroundBash: sql<number>`CASE WHEN json_valid(${messages.content}) THEN
        json_extract(${messages.content}, '$.toolName') = 'Bash'
        AND json_type(${messages.content}, '$.input.run_in_background') = 'true'
        ELSE 0 END`,
    })
    .from(messages)
    .innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'tool_use'),
        inArray(messages.toolUseId, normalizedAliases),
        isNull(messages.rewindAt),
        or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row?.clientId && row.toolUseId
    ? { clientId: row.clientId, toolUseId: row.toolUseId, ...(row.backgroundBash === 1 ? { backgroundBash: true } : {}) }
    : null;
}

export async function readVisiblePiUserEntry(client: DbClient, sessionId: string, clientId: string): Promise<string | undefined> {
  const [row] = await client.drizzle
    .select({ agentMeta: messages.agentMeta })
    .from(messages)
    .innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .where(and(
      eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
      eq(messages.role, 'user'), isNull(messages.rewindAt),
      or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
    ))
    .limit(1);
  const id = row && parseAgentMetaRecord(row.agentMeta)?.piEntryId;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : undefined;
}
