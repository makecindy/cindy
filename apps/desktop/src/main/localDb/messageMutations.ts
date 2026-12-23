import { and, desc, eq, exists, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from './client/DbClient.js';
import { messages, sessions } from './schema.js';
import { safeStringify, serializePersistedAgentMeta } from './mapper.js';
import { drizzleForWrite } from './client/drizzleProxy.js';
import { assertMemberFence, memberWriter } from '../device-link/memberWriteFence.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { MessageTranslationRelayMeta } from '../../shared/translationRelaySettings.js';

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

export async function writeMessageContentRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
  content: unknown,
  autoReviewAnswer?: { text: string; acceptedAt: number; replyClientId?: string },
  assertCommit?: () => void,
  remoteReadCursor?: { runId: string; offset: number; projectionIndex?: number },
): Promise<typeof messages.$inferSelect | undefined> {
  const db = client.drizzle;
  const serialized = safeStringify(content);
  if (remoteReadCursor !== undefined) {
    const update = drizzleForWrite(client, assertCommit).update(messages)
      .set({
        content: serialized,
        agentMeta: sql`json_set(CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} ELSE '{}' END,
          '$.remoteReadCursor', json(${JSON.stringify(remoteReadCursor)}))`,
      })
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
        eq(messages.role, 'assistant'), isNull(messages.rewindAt)));
    if (!client.drizzleWithPreSend) assertCommit?.();
    if ((await update.run()).changes === 0) return undefined;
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
  } else await client.tx('message.updateContent', { sessionId, clientId, content: serialized }, undefined, assertCommit);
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
}

export interface MessageAgentMetaPatchResult {
  previous: Record<string, unknown>;
  next: Record<string, unknown>;
}

function mergeAgentMetaPatch(agentMeta: string | null, patch: Record<string, unknown>) {
  const previous = parseAgentMetaRecord(agentMeta) ?? {};
  const next = { ...previous, ...patch };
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
    ? { clientId: row.clientId, toolUseId: row.toolUseId }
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

export async function readMessageContentRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
): Promise<string | null> {
  const [row] = await client.drizzle
    .select({ content: messages.content })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      eq(messages.clientId, clientId),
      eq(messages.role, 'assistant'),
      isNull(messages.rewindAt),
    ))
    .limit(1);
  return typeof row?.content === 'string' ? row.content : null;
}

export async function applyMessageTranslationRelayRow(
  client: DbClient,
  sessionId: string,
  clientId: string,
  update: {
    content?: string;
    translationRelay: MessageTranslationRelayMeta;
  },
  assertCommit?: () => void,
): Promise<boolean> {
  const metaExpr = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN
    CASE WHEN json_type(${messages.agentMeta}) = 'object' THEN ${messages.agentMeta} ELSE '{}' END
    ELSE '{}' END`;
  const nextAgentMeta = sql`json_set(${metaExpr}, '$.translationRelay', json(${JSON.stringify(update.translationRelay)}))`;
  const setValues = update.content !== undefined
    ? { content: safeStringify(update.content), agentMeta: nextAgentMeta }
    : { agentMeta: nextAgentMeta };
  const stmt = drizzleForWrite(client, assertCommit)
    .update(messages)
    .set(setValues)
    .where(and(
      eq(messages.sessionId, sessionId),
      eq(messages.clientId, clientId),
      eq(messages.role, 'assistant'),
      isNull(messages.rewindAt),
    ));
  if (!client.drizzleWithPreSend) assertCommit?.();
  const changed = (await stmt.run()).changes > 0;
  if (changed && update.content !== undefined) {
    const invalidate = drizzleForWrite(client, assertCommit)
      .update(sessions)
      .set({ listPreview: null, listPreviewRole: null })
      .where(eq(sessions.id, sessionId));
    if (!client.drizzleWithPreSend) assertCommit?.();
    await invalidate.run();
  }
  return changed;
}
