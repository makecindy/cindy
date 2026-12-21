import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

export async function findLatestContextRebuildMeta(sessionId: string): Promise<{
  createdAt: number;
  rowid: number;
  reason?: string;
  sourceUserClientId?: string | null;
  sourceAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  sourceModel?: string | null;
  sourceProviderId?: string | null;
} | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ content: messages.content, createdAt: messages.createdAt, rowid: messageRowid })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'context_rebuild')))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.content) as {
      reason?: unknown;
      sourceUserClientId?: unknown;
      sourceAgentKind?: unknown;
      sourceModel?: unknown;
      sourceProviderId?: unknown;
    };
    return {
      createdAt: row.createdAt,
      rowid: row.rowid,
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      sourceUserClientId:
        typeof parsed.sourceUserClientId === 'string' ? parsed.sourceUserClientId : null,
      ...(parsed.sourceAgentKind === 'cc' ||
      parsed.sourceAgentKind === 'codex' ||
      parsed.sourceAgentKind === 'pi' ||
      parsed.sourceAgentKind === 'acp'
        ? { sourceAgentKind: parsed.sourceAgentKind }
        : {}),
      ...(typeof parsed.sourceModel === 'string' ? { sourceModel: parsed.sourceModel } : {}),
      ...(typeof parsed.sourceProviderId === 'string'
        ? { sourceProviderId: parsed.sourceProviderId }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function findLatestUserMessageForRebuild(sessionId: string): Promise<{
  rowid: number;
  clientId: string;
  role: string;
  content: unknown;
  createdAt: number;
  agentMeta: Record<string, unknown> | null;
  toolUseId: string | null;
} | null> {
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
      agentMeta: messages.agentMeta,
      toolUseId: messages.toolUseId,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(30);
  for (const r of rows) {
    let agentMeta: Record<string, unknown> | null = null;
    if (r.agentMeta) {
      try {
        const parsed: unknown = JSON.parse(r.agentMeta);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          agentMeta = parsed as Record<string, unknown>;
        }
      } catch {
      }
    }
    let content: unknown = r.content;
    const isVerbatimReceiptText =
      typeof agentMeta?.autoReviewUserText === 'string' && r.content === agentMeta.autoReviewUserText;
    const trimmedContent = typeof r.content === 'string' ? r.content.trimStart() : '';
    if (!isVerbatimReceiptText && (trimmedContent.startsWith('{') || trimmedContent.startsWith('['))) {
      try {
        content = JSON.parse(r.content);
      } catch {
      }
    }
    const text =
      typeof content === 'string'
        ? content
        : content && typeof content === 'object' && !Array.isArray(content)
          ? typeof (content as { text?: unknown }).text === 'string'
            ? (content as { text: string }).text
            : ''
          : '';
    if (isSyntheticTriggerText(text)) continue;
    return {
      rowid: r.rowid,
      clientId: r.clientId,
      role: r.role,
      content,
      createdAt: r.createdAt,
      agentMeta,
      toolUseId: r.toolUseId ?? null,
    };
  }
  return null;
}
