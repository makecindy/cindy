import { createHash } from 'node:crypto';
import type { AgentKind } from '@cindy/maker-core';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { and, desc, eq, gte, isNull, notInArray, notLike, or, sql } from 'drizzle-orm';
import type { AgentMeta } from '../../renderer/lib/ccAgent.types.js';
import { capToolResultTextForPersist } from '../../shared/toolResultPersistCap.js';
import { getDbClient } from '../localDb/client/current.js';
import { broadcastMessageRow, createMessage, updateMessageContent } from '../localDb/ipc/messages.js';
import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { messageToCamel } from '../localDb/mapper.js';
import { messages } from '../localDb/schema.js';
import { remoteAgentEventMapper } from '../remote-agent/controller/eventMap.js';
import type { RecoveredRemoteEvent, RemoteRunReadCheckpoint } from '../remote-agent/controller/readRecovery.js';
import { projectQuietScheduledOutput } from '../scheduler-host/silent-output.js';
import { redactToolInputForUntrustedBoundary } from '../toolInputRedaction.js';
import { extractPlainText } from './agentHandoff.js';
import { isFullAssistantTextBoundary } from './sessionEventStreamCore.js';

type RecoveredMessage = Parameters<typeof createMessage>[1];
type RemoteReadCursor = { runId: string; offset: number; projectionIndex?: number };
type ExistingMessage = { clientId: string; content: unknown; remoteReadCursor?: RemoteReadCursor };
type Identity = {
  clientId: string;
  role: 'assistant' | 'tool_use' | 'tool_result';
  nativeId?: string;
};

interface RecoveryMessagePorts {
  findMessage(identity: Identity): Promise<ExistingMessage | undefined>;
  writeMessage(message: RecoveredMessage, existing?: ExistingMessage, cursor?: RemoteReadCursor): Promise<void>;
}

function recoveredClientId(runId: string, role: Identity['role'], identity: string | number): string {
  return 'remote-read-' + createHash('sha256').update(JSON.stringify([runId, role, identity])).digest('hex');
}

async function replayRemoteReadMessages(
  ports: RecoveryMessagePorts,
  checkpoint: RemoteRunReadCheckpoint,
  events: readonly RecoveredRemoteEvent[],
  agentKind: AgentKind | 'acp',
): Promise<RemoteRunReadCheckpoint> {
  const mapEvent = agentKind === 'acp' ? undefined : remoteAgentEventMapper(agentKind);
  let assistant = checkpoint.assistant;
  let lastReplyClientId = checkpoint.lastReplyClientId;
  for (const { offset, projectionIndex, event: wireEvent } of events) {
    const eventIdentity = projectionIndex ? `${offset}:${projectionIndex}` : offset;
    const event = projectQuietScheduledOutput(mapEvent?.(wireEvent) ?? wireEvent);
    if (!event || event.hostProjection || !event.data || typeof event.data !== 'object') continue;
    const data = event.data as Record<string, unknown>;
    const agentMeta = event.agentMeta as AgentMeta | undefined;
    if (event.type === 'text' && typeof data.text === 'string') {
      const agentMessageId = typeof data.agentMessageId === 'string' && data.agentMessageId ? data.agentMessageId : undefined;
      const nativeId = agentMessageId ?? (typeof agentMeta?.uuid === 'string' ? agentMeta.uuid : undefined);
      const sameBlock = !event.standaloneText && assistant !== undefined
        && (nativeId === undefined || assistant.nativeId === undefined || assistant.nativeId === nativeId);
      const clientId = sameBlock && assistant ? assistant.clientId : recoveredClientId(checkpoint.runId, 'assistant', eventIdentity);
      const findByNativeId = !sameBlock && (agentMessageId !== undefined || data.isFinal === true);
      const existing = await ports.findMessage({ clientId, role: 'assistant', nativeId: findByNativeId ? nativeId : undefined });
      const stored = typeof existing?.content === 'string' ? existing.content : '';
      if (sameBlock && !existing) throw new Error('Recovered assistant message is missing');
      const persistId = existing?.clientId ?? clientId;
      const cursor = { runId: checkpoint.runId, offset, ...(projectionIndex ? { projectionIndex } : {}) };
      const previousCursor = existing?.remoteReadCursor;
      const replayed = previousCursor?.runId === cursor.runId && (previousCursor.offset > offset
        || (previousCursor.offset === offset && (previousCursor.projectionIndex ?? 0) >= (projectionIndex ?? 0)));
      const text = stripInternalWebCitations(data.text);
      const content = replayed ? stored : data.isFullText === true || (data.isFinal === true && text.startsWith(stored))
        ? text : data.isFinal === true && stored ? stored : stored + text;
      if (!replayed && (content || existing)) await ports.writeMessage({
        role: 'assistant',
        clientId: persistId,
        content,
        agentMeta: { ...agentMeta, ...(agentMessageId ? { agentMessageId } : {}),
          ...(typeof data.phase === 'string' ? { assistantPhase: data.phase } : {}) },
      }, existing, cursor);
      if (content.trim()) lastReplyClientId = persistId;
      assistant = event.standaloneText || isFullAssistantTextBoundary(agentKind, event) || (!content && !existing) ? undefined
        : { clientId: persistId, nativeId: nativeId ?? (sameBlock ? assistant?.nativeId : undefined) };
    } else if (event.type === 'tool_use' && typeof data.toolName === 'string') {
      assistant = undefined;
      const toolUseId = typeof data.toolUseId === 'string' && data.toolUseId ? data.toolUseId : undefined;
      const clientId = recoveredClientId(checkpoint.runId, 'tool_use', toolUseId ?? eventIdentity);
      const existing = await ports.findMessage({ role: 'tool_use', clientId, nativeId: toolUseId });
      if (!existing || data.acpInputPatch === true) await ports.writeMessage({
        role: 'tool_use', clientId: existing?.clientId ?? clientId, toolUseId, agentMeta,
        content: { toolUseId: toolUseId ?? '', toolName: data.toolName,
          input: redactToolInputForUntrustedBoundary(data.toolName, data.input) },
      }, existing);
    } else if (event.type === 'tool_result' || event.type === 'tool_result_full') {
      const full = event.type === 'tool_result_full';
      const raw = full ? data.fullText : data.summary;
      if (typeof raw !== 'string') continue;
      const toolUseId = typeof data.toolUseId === 'string' && data.toolUseId ? data.toolUseId
        : (Array.isArray(data.toolUseIds) ? data.toolUseIds.find((id): id is string => typeof id === 'string' && !!id) : undefined);
      const clientId = recoveredClientId(checkpoint.runId, 'tool_result', toolUseId ?? eventIdentity);
      const existing = await ports.findMessage({ clientId, role: 'tool_result', nativeId: toolUseId });
      const result = full && data.isError === true && !raw.includes('<tool_use_error>') ? `<tool_use_error>${raw}</tool_use_error>` : raw;
      const content = capToolResultTextForPersist(result);
      if (!existing || full || (typeof existing.content === 'string' && content.length > existing.content.length)) {
        await ports.writeMessage({ role: 'tool_result', clientId: existing?.clientId ?? clientId, toolUseId, content, agentMeta }, existing);
      }
    }
  }
  return { ...checkpoint, assistant, ...(lastReplyClientId ? { lastReplyClientId } : {}) };
}

export async function persistRemoteReadMessages(input: {
  sessionId: string;
  startedAt: number;
  clearedAt: number | null;
  agentKind: AgentKind | 'acp';
  checkpoint: RemoteRunReadCheckpoint;
  events: readonly RecoveredRemoteEvent[];
  isCurrent(): boolean;
}): Promise<RemoteRunReadCheckpoint> {
  const { sessionId, startedAt, clearedAt, agentKind, checkpoint, events } = input;
  const client = getDbClient();
  const isCurrent = () => input.isCurrent() && client === getDbClient();
  const assertCommit = () => {
    if (!isCurrent()) throw new Error('Remote read recovery was superseded');
  };
  assertCommit();
  return replayRemoteReadMessages({
    async findMessage({ clientId, role, nativeId }) {
      const storedMeta = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} ELSE '{}' END`;
      const nativeMatch = nativeId === undefined ? undefined : role === 'assistant'
        ? and(notLike(messages.clientId, 'remote-read-%'),
          or(sql`json_extract(${storedMeta}, '$.agentMessageId') = ${nativeId}`,
            sql`json_extract(${storedMeta}, '$.uuid') = ${nativeId}`))
        : eq(messages.toolUseId, nativeId);
      const [row] = await client.drizzle.select().from(messages).where(and(
        eq(messages.role, role), eq(messages.sessionId, sessionId), isNull(messages.rewindAt),
        or(eq(messages.clientId, clientId), nativeMatch && and(nativeMatch, gte(messages.createdAt, startedAt))),
      )).orderBy(desc(sql`${messages.clientId} = ${clientId}`), desc(messages.createdAt)).limit(1);
      assertCommit();
      if (!row) return undefined;
      const remoteReadCursor = parseAgentMetaRecord(row.agentMeta)?.remoteReadCursor as Partial<RemoteReadCursor> | undefined;
      const cursor = typeof remoteReadCursor?.runId === 'string' && typeof remoteReadCursor.offset === 'number'
        ? { runId: remoteReadCursor.runId, offset: remoteReadCursor.offset, projectionIndex: remoteReadCursor.projectionIndex } : undefined;
      return { clientId: row.clientId, content: messageToCamel(row).content, remoteReadCursor: cursor };
    },
    async writeMessage(message, existing, cursor) {
      assertCommit();
      if (!existing) {
        const agentMeta = cursor ? { ...message.agentMeta, remoteReadCursor: cursor } as AgentMeta : message.agentMeta;
        await createMessage(sessionId, { ...message, agentMeta, agentKind: agentKind === 'claude-code' ? 'cc' : agentKind },
          { assertCommit, shouldBroadcast: isCurrent, expectedClearBoundaryMs: clearedAt });
      } else if (cursor || existing.content !== message.content) {
        const updated = await updateMessageContent(sessionId, existing.clientId, message.content, undefined,
          { isCurrent, assertCommit, role: message.role, remoteReadCursor: cursor });
        if (!updated) throw new Error('Remote read message was superseded');
        if (isCurrent()) broadcastMessageRow(sessionId, updated);
      }
    },
  }, checkpoint, events, agentKind);
}

export async function readRecoveredAssistantReply(
  sessionId: string, startedAt: number, checkpoint: RemoteRunReadCheckpoint,
): Promise<string> {
  const { terminalReply, terminalReplyHash, lastReplyClientId: clientId } = checkpoint;
  if (!clientId) return terminalReply ?? '';
  const [row] = await getDbClient().drizzle.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'assistant'),
      isNull(messages.rewindAt), gte(messages.createdAt, startedAt))).limit(1);
  const text = row?.content ? extractPlainText(row.content) : '';
  if (!terminalReply) return text;
  const plainText = stripInternalWebCitations(text).trim();
  const sameReply = terminalReplyHash ? createHash('sha256').update(plainText).digest('hex') === terminalReplyHash
    : plainText === terminalReply;
  return sameReply ? text : terminalReply;
}

export async function readRemoteWorkerInputBoundary(
  sessionId: string, clientId: string, saved?: { lastInputClientId: string; steerClientIds?: readonly string[] },
): Promise<string | undefined> {
  const base = and(eq(messages.sessionId, sessionId), eq(messages.role, 'user'), isNull(messages.rewindAt));
  const db = getDbClient().drizzle;
  const [assignment] = await db.select({ clientId: messages.clientId }).from(messages)
    .where(and(base, eq(messages.clientId, clientId))).limit(1);
  if (!assignment) return undefined;
  if (saved?.steerClientIds?.length) {
    const [anchor] = await db.select({ rowId: sql<number>`${messages}.rowid` }).from(messages)
      .where(and(base, eq(messages.clientId, saved.lastInputClientId))).limit(1);
    if (!anchor) return undefined;
    const [unexpected] = await db.select({ clientId: messages.clientId }).from(messages)
      .where(and(base, sql`${messages}.rowid > ${anchor.rowId}`, notInArray(messages.clientId, [...saved.steerClientIds]))).limit(1);
    return unexpected ? undefined : saved.lastInputClientId;
  }
  const [latest] = await db.select({ clientId: messages.clientId }).from(messages)
    .where(base).orderBy(desc(sql`${messages}.rowid`)).limit(1);
  return latest?.clientId;
}

export async function readWorkerReplyBeforeInterruption(sessionId: string, clientId: string, turnStartedAt: number): Promise<string | undefined> {
  const db = getDbClient().drizzle;
  const [row] = await db.select({ clientId: messages.clientId }).from(messages).where(and(
    eq(messages.sessionId, sessionId), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
    gte(messages.createdAt, turnStartedAt),
    sql`${messages}.rowid > (SELECT rowid FROM messages WHERE session_id = ${sessionId} AND client_id = ${clientId})`,
  )).orderBy(desc(sql`${messages}.rowid`)).limit(1);
  return row?.clientId;
}
