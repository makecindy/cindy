import { localCallInput, PRIVATE_PLUGIN_RESULT, isPrivateCall } from '../../shared/pluginCallMessage.js';
import { createHash } from 'node:crypto';
import type { AgentKind } from '@cindy/maker-core';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { and, desc, eq, gte, isNull, notLike, or, sql } from 'drizzle-orm';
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
import { isFullAssistantTextBoundary } from './sessionEventStreamCore.js';

type RecoveredMessage = Parameters<typeof createMessage>[1];
type RemoteReadCursor = { runId: string; offset: number; projectionIndex?: number };
type ExistingMessage = { clientId: string; content: unknown; remoteReadCursor?: RemoteReadCursor; toolResultIsError?: boolean };
type Identity = {
  clientId: string;
  role: 'assistant' | 'tool_use' | 'tool_result';
  nativeId?: string;
};

interface RecoveryMessagePorts {
  findMessage(identity: Identity): Promise<ExistingMessage | undefined>;
  writeMessage(message: RecoveredMessage, existing?: ExistingMessage, cursor?: RemoteReadCursor,
    toolResultIsError?: boolean | null): Promise<void>;
}

function stripNulChars(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000/g, '') : text;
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
  const protectedIds = new Map<string,boolean>();
  const hasOutputByClientId = new Map<string, boolean>();
  let assistant = checkpoint.assistant;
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
      assistant = event.standaloneText || isFullAssistantTextBoundary(agentKind, event) || (!content && !existing) ? undefined
        : { clientId: persistId, nativeId: nativeId ?? (sameBlock ? assistant?.nativeId : undefined) };
    } else if (event.type === 'tool_use' && typeof data.toolName === 'string') {
      assistant = undefined;
      const toolUseId = typeof data.toolUseId === 'string' && data.toolUseId ? data.toolUseId : undefined;
      const clientId = recoveredClientId(checkpoint.runId, 'tool_use', toolUseId ?? eventIdentity);
      const existing = await ports.findMessage({ role: 'tool_use', clientId, nativeId: toolUseId });
      const safe = localCallInput(data.toolName,data.input,data.mcpToolName);
      if (toolUseId) protectedIds.set(toolUseId,!!safe);
      if (safe && existing && !isPrivateCall((existing.content as {input?:unknown})?.input)) continue;
      if (!existing || data.acpInputPatch === true) await ports.writeMessage({
        role: 'tool_use', clientId: existing?.clientId ?? clientId, toolUseId, agentMeta:safe ? undefined : agentMeta,
        content: { toolUseId: toolUseId ?? '', toolName: data.toolName,
          input: safe ?? redactToolInputForUntrustedBoundary(data.toolName, data.input) },
      }, existing);
    } else if (event.type === 'tool_result' || event.type === 'tool_result_full') {
      const full = event.type === 'tool_result_full';
      const raw = full ? data.fullText : data.summary;
      if (typeof raw !== 'string') continue;
      const toolUseId = typeof data.toolUseId === 'string' && data.toolUseId ? data.toolUseId
        : (Array.isArray(data.toolUseIds) ? data.toolUseIds.find((id): id is string => typeof id === 'string' && !!id) : undefined);
      const clientId = recoveredClientId(checkpoint.runId, 'tool_result', toolUseId ?? eventIdentity);
      const existing = await ports.findMessage({ clientId, role: 'tool_result', nativeId: toolUseId });
      const cleanRaw = stripNulChars(raw);
      const result = full && data.isError === true && !cleanRaw.includes('<tool_use_error>')
        ? `<tool_use_error>${cleanRaw}</tool_use_error>`
        : cleanRaw;
      const ids = Array.isArray(data.toolUseIds) ? data.toolUseIds : [toolUseId];
      for (const id of ids) {
        if (typeof id !== 'string' || protectedIds.has(id)) continue;
        const use = await ports.findMessage({role:'tool_use',nativeId:id,clientId:recoveredClientId(checkpoint.runId,'tool_use',id)});
        const input = use?.content as {toolName?:string;input?:unknown};
        if (input?.toolName) protectedIds.set(id,isPrivateCall(input.input) || !!localCallInput(input.toolName,input.input));
      }
      const protect = !ids.length || ids.some(id => protectedIds.get(id) !== false);
      if (existing && (protect || existing.content === PRIVATE_PLUGIN_RESULT)) continue;
      const content = protect ? PRIVATE_PLUGIN_RESULT : capToolResultTextForPersist(result);
      const persistId = existing?.clientId ?? clientId;
      const isError = full && typeof data.isError === 'boolean' ? data.isError : undefined;
      if (full) hasOutputByClientId.set(persistId, /\S/.test(cleanRaw));
      const keepsOutput = Array.isArray(data.toolUseIds) && data.toolUseIds.length === 1
        && (hasOutputByClientId.get(persistId) ?? existing?.toolResultIsError !== undefined)
        && typeof existing?.content === 'string' && /\S/.test(existing.content);
      if (!existing || full || (!keepsOutput && typeof existing.content === 'string' && content.length > existing.content.length)) {
        await ports.writeMessage({ role: 'tool_result', clientId: persistId, toolUseId, content,
          agentMeta: isError === undefined ? (protect ? undefined : agentMeta) : { ...(protect ? {} : agentMeta), toolResultIsError: isError } as AgentMeta }, existing, undefined,
        isError ?? (full && content !== existing?.content ? null : undefined));
      }
    }
  }
  return { ...checkpoint, assistant };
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
      const agentMeta = parseAgentMetaRecord(row.agentMeta);
      const remoteReadCursor = agentMeta?.remoteReadCursor as Partial<RemoteReadCursor> | undefined;
      const cursor = typeof remoteReadCursor?.runId === 'string' && typeof remoteReadCursor.offset === 'number'
        ? { runId: remoteReadCursor.runId, offset: remoteReadCursor.offset, projectionIndex: remoteReadCursor.projectionIndex } : undefined;
      return { clientId: row.clientId, content: messageToCamel(row).content, remoteReadCursor: cursor,
        toolResultIsError: typeof agentMeta?.toolResultIsError === 'boolean' ? agentMeta.toolResultIsError : undefined };
    },
    async writeMessage(message, existing, cursor, toolResultIsError) {
      assertCommit();
      if (!existing) {
        const agentMeta = cursor ? { ...message.agentMeta, remoteReadCursor: cursor } as AgentMeta : message.agentMeta;
        await createMessage(sessionId, { ...message, agentMeta, agentKind: agentKind === 'claude-code' ? 'cc' : agentKind },
          { assertCommit, shouldBroadcast: isCurrent, expectedClearBoundaryMs: clearedAt });
        return;
      }
      const isErrorChanged = toolResultIsError !== undefined && (toolResultIsError ?? undefined) !== existing.toolResultIsError;
      if (cursor || isErrorChanged || existing.content !== message.content) {
        const updated = await updateMessageContent(sessionId, existing.clientId, message.content, undefined,
          { isCurrent, assertCommit, role: message.role, remoteReadCursor: cursor, toolResultIsError });
        if (!updated) throw new Error('Remote read message was superseded');
        if (isCurrent()) broadcastMessageRow(sessionId, updated);
      }
    },
  }, checkpoint, events, agentKind);
}
