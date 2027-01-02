import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { readForwardedRequestSource, type AgentRequestReceipt } from '../../../shared/forwardedRequest';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { messages } from '../../localDb/schema';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from '../../maker-ipc/channelReplyRequest';
import { captureImAccountGeneration, isImAccountGenerationCurrent, ImAccountScopeClosedError } from '../accountBoundary';

type ReplyInputMeta = { imSource?: ImMessageSource; autoReviewUserText?: AgentRequestReceipt };
const voiceTaskPrefix = 'voice-task:';
const log = createLogger('im-reply-input');
let lastInvalidMetadataWarning: number | undefined;

function warnInvalidMetadata(): void {
  const now = Date.now();
  if (lastInvalidMetadataWarning !== undefined && now >= lastInvalidMetadataWarning
    && now - lastInvalidMetadataWarning < 60_000) return;
  lastInvalidMetadataWarning = now;
  log.warn('legacy voice reply metadata invalid', { stage: 'parse', code: 'INVALID_JSON' });
}

async function readLegacyVoiceReplyInput(
  db: ReturnType<typeof getDbClient>, sessionId: string, clientId: string,
): Promise<ReplyInputMeta | null> {
  const suffix = `:${clientId}`;
  const rows = await db.drizzle.select({
    clientId: messages.clientId, role: messages.role, rewindAt: messages.rewindAt, agentMeta: messages.agentMeta,
  }).from(messages).where(and(eq(messages.sessionId, sessionId), or(eq(messages.role, 'user'), eq(messages.role, 'message_tombstone')),
    sql`${messages.clientId} GLOB ${voiceTaskPrefix + '*'} AND instr(${messages.clientId}, ${suffix}) > 0`));
  const handoffs = new Map<string, ReplyInputMeta | null>();
  for (const row of rows) {
    let baseId = row.clientId;
    if (!baseId.endsWith(suffix)) {
      const retryAt = baseId.lastIndexOf(':retry:');
      if (retryAt < 0 || !/^[^:]+$/.test(baseId.slice(retryAt + ':retry:'.length))) continue;
      baseId = baseId.slice(0, retryAt);
    }
    if (!baseId.endsWith(suffix) || baseId.length <= voiceTaskPrefix.length + suffix.length) continue;
    if (row.role === 'message_tombstone') {
      if (!handoffs.has(baseId)) handoffs.set(baseId, null);
      continue;
    }
    if (!row.agentMeta) continue;
    let meta: ReplyInputMeta | null;
    try {
      meta = JSON.parse(row.agentMeta) as ReplyInputMeta | null;
    } catch {
      warnInvalidMetadata();
      if (!handoffs.has(baseId)) handoffs.set(baseId, null);
      continue;
    }
    const receipt = meta?.autoReviewUserText;
    const source = receipt?.kind === 'agent-request' ? readForwardedRequestSource(receipt.request) : null;
    if (!meta || !source?.plainBody || source.sessionId !== sessionId || source.clientId !== clientId) continue;

    if (!handoffs.has(baseId)) handoffs.set(baseId, null);
    if (row.rewindAt !== null) continue;
    if (handoffs.get(baseId)) return null;
    handoffs.set(baseId, meta);
  }
  if (handoffs.size <= 1) return handoffs.values().next().value ?? null;
  for (const meta of handoffs.values()) {
    if (!meta || meta.imSource != null) return null;
  }
  return {};
}

async function readReplyInputSource(
  sessionId: string, clientId: string, legacyVoiceProvenance = false,
): Promise<ImMessageSource | null> {
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const db = getDbClient();
  const allowLegacy = legacyVoiceProvenance && !clientId.startsWith(voiceTaskPrefix);
  const [row] = await db.drizzle.select({
    agentMeta: messages.agentMeta, rewindAt: messages.rewindAt, role: messages.role,
  }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
      ...(allowLegacy ? [] : [eq(messages.role, 'user'), isNull(messages.rewindAt)]))).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  if (!row && allowLegacy) {
    const meta = await readLegacyVoiceReplyInput(db, sessionId, clientId);
    if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    if (!meta) throw new ChannelReplyUnavailableError();
    return meta.imSource ?? null;
  }
  if (!row) throw new ChannelReplyUnavailableError();
  if (allowLegacy && (row.role !== 'user' || row.rewindAt !== null)) throw new ChannelReplyUnavailableError();
  if (!row.agentMeta) return null;
  const meta = JSON.parse(row.agentMeta) as ReplyInputMeta;
  return meta.imSource ?? null;
}

export async function readChannelReplyInput(
  sessionId: string, clientId: string, { legacyVoiceProvenance = false } = {},
): Promise<ImMessageSource | null> {
  const source = await readReplyInputSource(sessionId, clientId, legacyVoiceProvenance);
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
