import { and, eq, isNull } from 'drizzle-orm';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { getDbClient } from '../../localDb/client/current';
import * as localDbSchema from '../../localDb/schema';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../../maker-ipc/channelReplyRequest';
import { captureImAccountGeneration, isImAccountGenerationCurrent, ImAccountScopeClosedError } from '../accountBoundary';

const ROTATED_CANONICAL_HISTORY_LOOKUP_ROLE = 'history' as const;

function readBotSessionLinksTable(): (typeof localDbSchema)['botSessionLinks'] | null {
  try {
    const links = localDbSchema.botSessionLinks;
    return links?.sessionId && links?.botId && links?.role ? links : null;
  } catch {
    return null;
  }
}

async function readReplyInputSource(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const db = getDbClient().drizzle;
  const { messages } = localDbSchema;
  const [directRow] = await db.select({ agentMeta: messages.agentMeta }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
      eq(messages.role, 'user'), isNull(messages.rewindAt))).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  let row = directRow;
  const botSessionLinks = row ? null : readBotSessionLinksTable();
  if (!row && botSessionLinks) {
    const [rewoundDirect] = await db.select({ rewindAt: messages.rewindAt }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'user')))
      .limit(1);
    if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    if (rewoundDirect) throw new ChannelReplyUnavailableError();
    const [canonicalLink] = await db.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
      .where(and(
        eq(botSessionLinks.sessionId, sessionId),
        eq(botSessionLinks.role, 'canonical'),
        ...(botSessionLinks.archivedAt ? [isNull(botSessionLinks.archivedAt)] : []),
      )).limit(1);
    if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    if (typeof canonicalLink?.botId === 'string' && canonicalLink.botId) {
      const historyRows = await db.select({ agentMeta: messages.agentMeta, rewindAt: messages.rewindAt }).from(messages)
        .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, messages.sessionId))
        .where(and(
          eq(botSessionLinks.botId, canonicalLink.botId),
          eq(botSessionLinks.role, ROTATED_CANONICAL_HISTORY_LOOKUP_ROLE),
          ...(botSessionLinks.routeKey ? [isNull(botSessionLinks.routeKey)] : []),
          eq(messages.clientId, clientId),
          eq(messages.role, 'user'),
        )).limit(2);
      if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
      if (historyRows.length === 1 && historyRows[0] && historyRows[0].rewindAt == null) {
        row = { agentMeta: historyRows[0].agentMeta };
      }
    }
  }
  if (!row) throw new ChannelReplyUnavailableError();
  if (!row.agentMeta) return null;
  const meta = JSON.parse(row.agentMeta) as { imSource?: ImMessageSource };
  return meta.imSource ?? null;
}

export async function readChannelReplyInput(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const source = await readReplyInputSource(sessionId, clientId);
  return source?.im === 'wecom' || source?.im === 'feishu' || source?.im === 'lark' || source?.im === 'telegram'
    ? source : null;
}

export async function verifiedReplyInput(
  request: ChannelReplyRequest | undefined,
): Promise<ChannelReplyRequest | undefined> {
  if (!request) return undefined;
  try {
    return await readReplyInputSource(request.sessionId, request.clientId) ? request : undefined;
  } catch (error) {
    if (error instanceof ChannelReplyUnavailableError) return undefined;
    throw error;
  }
}
