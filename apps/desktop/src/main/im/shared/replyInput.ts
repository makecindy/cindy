import { and, eq, isNull } from 'drizzle-orm';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { getDbClient } from '../../localDb/client/current';
import { messages } from '../../localDb/schema';
import { ChannelReplyUnavailableError } from '../../maker-ipc/channelReplyRequest';
import { captureImAccountGeneration, isImAccountGenerationCurrent, ImAccountScopeClosedError } from '../accountBoundary';

export async function readChannelReplyInput(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const [row] = await getDbClient().drizzle.select({ agentMeta: messages.agentMeta }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
      eq(messages.role, 'user'), isNull(messages.rewindAt))).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  if (!row) throw new ChannelReplyUnavailableError();
  if (!row.agentMeta) return null;
  const meta = JSON.parse(row.agentMeta) as { imSource?: ImMessageSource };
  return meta.imSource?.im === 'wecom' || meta.imSource?.im === 'feishu' || meta.imSource?.im === 'lark' ? meta.imSource : null;
}
