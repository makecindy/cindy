import { and, eq, isNull } from 'drizzle-orm';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { getDbClient } from '../../localDb/client/current';
import { messages } from '../../localDb/schema';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../../maker-ipc/channelReplyRequest';
import { captureImAccountGeneration, isImAccountGenerationCurrent, ImAccountScopeClosedError } from '../accountBoundary';

async function readReplyInputSource(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const [row] = await getDbClient().drizzle.select({ agentMeta: messages.agentMeta }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
      eq(messages.role, 'user'), isNull(messages.rewindAt))).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  if (!row) throw new ChannelReplyUnavailableError();
  if (!row.agentMeta) return null;
  const meta = JSON.parse(row.agentMeta) as { imSource?: ImMessageSource };
  return meta.imSource ?? null;
}

export async function readChannelReplyInput(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const source = await readReplyInputSource(sessionId, clientId);
  return source?.im === 'wecom' || source?.im === 'telegram' || source?.im === 'imessage'
    || source?.im === 'feishu' || source?.im === 'lark'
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
