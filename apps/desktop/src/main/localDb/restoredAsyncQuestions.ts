import { and, eq, inArray, isNull, like } from 'drizzle-orm';
import { ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX, parseAskUserFollowUpClientId } from '@cindy/maker-shared/interaction';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

export interface RestoredQuestionRef {
  clientId: string;
  requestId: string;
}

function readCard(content: string): { requestId?: unknown; delivery?: unknown; status?: unknown; withdrawalReason?: unknown; questions?: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isOwnerFollowUpMeta(raw: string | null | undefined): boolean {
  if (!raw) return true;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const meta = parsed as { sharedTaskAuthor?: unknown; channelGuestInput?: unknown };
    return !meta.sharedTaskAuthor && !meta.channelGuestInput;
  } catch {
    return false;
  }
}

const hasDisplayableQuestion = (questions: unknown) => Array.isArray(questions) && questions.some((item) =>
  item && typeof item === 'object' && typeof (item as { question?: unknown }).question === 'string'
  && (item as { question: string }).question.trim().length > 0);

export async function verifyRestoredAsyncQuestions<T extends RestoredQuestionRef>(sessionId: string, cards: readonly T[]): Promise<T[]> {
  if (!cards.length) return [];
  const db = getDbClient().drizzle;
  const [session] = await db.select({ status: sessions.status, clearedAt: sessions.clearedAt })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (session?.status !== 'active') return [];
  const clearedAt = session.clearedAt ?? 0;
  const rows = await db.select({ clientId: messages.clientId, role: messages.role, content: messages.content,
    createdAt: messages.createdAt, rewindAt: messages.rewindAt })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, cards.map((card) => card.clientId))));
  const followUps = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, agentMeta: messages.agentMeta })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt),
      like(messages.clientId, `${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX}%`)));
  const answered = new Set(followUps.flatMap((row) => {
    const requestId = row.createdAt > clearedAt && isOwnerFollowUpMeta(row.agentMeta)
      ? parseAskUserFollowUpClientId(row.clientId) : null;
    return requestId ? [requestId] : [];
  }));
  const byClientId = new Map(rows.map((row) => [row.clientId, row]));
  return cards.filter((card) => {
    const row = byClientId.get(card.clientId);
    if (!row || row.role !== 'ask_user' || row.rewindAt !== null || row.createdAt <= clearedAt) return false;
    const content = readCard(row.content);
    return content?.requestId === card.requestId && content.delivery === 'async'
      && (content.status === 'cancelled' || content.status === 'pending')
      && (content.withdrawalReason === undefined || content.withdrawalReason === null)
      && hasDisplayableQuestion(content.questions) && !answered.has(card.requestId);
  });
}
