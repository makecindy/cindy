import {
  buildMessageRenderItems,
  isSteerUserRow,
  type MessageRenderOptions,
} from '@cindy/maker-shared/message-render';
import { isSubagentResultError } from '@cindy/maker-shared/agent-task';
import { isAgentTaskToolCall } from '@cindy/maker-shared/message-normalize';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type { RemoteMessage } from '@/session/types';
import type { MobileMessageRenderItem, MobileSubagentGroupItem } from '@/session/messageRenderModel';

const SUBAGENT_TOOL_NAME = 'Agent';
export const MAX_SUBAGENT_NEST_DEPTH = 5;

interface SubagentResultMeta {
  createdAtMs: number;
  isError?: boolean;
}

function resultTextOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((block) => {
        const record = readRecord(block);
        return typeof record?.text === 'string' ? record.text : '';
      })
      .filter(Boolean)
      .join('\n');
    return joined || undefined;
  }
  const record = readRecord(content);
  return typeof record?.text === 'string'
    ? record.text
    : typeof record?.content === 'string' ? record.content : undefined;
}

function buildSubagentResultMeta(
  messages: readonly RemoteMessage[],
  agentIds: ReadonlySet<string>,
): Map<string, SubagentResultMeta> {
  const map = new Map<string, SubagentResultMeta>();
  if (agentIds.size === 0) return map;
  for (const message of messages) {
    if (message.role !== 'tool_result') continue;
    const id = rawToolUseId(message);
    if (!id || !agentIds.has(id)) continue;
    const ms = Date.parse(message.createdAt);
    if (!Number.isFinite(ms)) continue;
    map.set(id, { createdAtMs: ms, isError: isSubagentResultError(resultTextOf(message.content)) });
  }
  return map;
}

export function hasSubagentMessages(normalized: readonly NormalizedRemoteMessage[]): boolean {
  return normalized.some(isAgentToolUse);
}

export function buildSubagentAwareRenderItems(
  normalized: readonly NormalizedRemoteMessage[],
  messages: readonly RemoteMessage[],
  options: MessageRenderOptions & { preserveSourceOrder?: boolean },
): MobileMessageRenderItem[] {
  const presentAgentIds = new Set<string>();
  for (const message of normalized) {
    if (!isAgentToolUse(message)) continue;
    const id = normalizedToolUseId(message);
    if (id) presentAgentIds.add(id);
  }

  const byParent = new Map<string, NormalizedRemoteMessage[]>();
  const topLevel: NormalizedRemoteMessage[] = [];
  for (const message of normalized) {
    const parent = parentUuidOf(message);
    if (parent && presentAgentIds.has(parent)) {
      const bucket = byParent.get(parent);
      if (bucket) bucket.push(message);
      else byParent.set(parent, [message]);
    } else {
      topLevel.push(message);
    }
  }
  if (!options.preserveSourceOrder) {
    for (const bucket of byParent.values()) bucket.sort(compareByCreatedAt);
  }

  const resultMeta = buildSubagentResultMeta(messages, presentAgentIds);
  const consumed = new Set<string>();
  const out = buildLevel(topLevel, byParent, resultMeta, options, 0, consumed);

  const leftover = normalized.filter((message) => {
    const parent = parentUuidOf(message);
    return parent !== null && byParent.has(parent) && !consumed.has(parent);
  });
  if (leftover.length > 0) {
    if (!options.preserveSourceOrder) leftover.sort(compareByCreatedAt);
    for (const item of buildMessageRenderItems(leftover, options)) out.push(item);
  }
  return out;
}

function buildLevel(
  level: readonly NormalizedRemoteMessage[],
  byParent: ReadonlyMap<string, NormalizedRemoteMessage[]>,
  resultMeta: ReadonlyMap<string, SubagentResultMeta>,
  options: MessageRenderOptions,
  depth: number,
  consumed: Set<string>,
): MobileMessageRenderItem[] {
  const out: MobileMessageRenderItem[] = [];
  let run: NormalizedRemoteMessage[] = [];
  let nextUserIndex = 0;
  const flushRun = (endIndex: number) => {
    if (run.length === 0) return;
    nextUserIndex = Math.max(nextUserIndex, endIndex);
    while (nextUserIndex < level.length
      && (level[nextUserIndex].kind !== 'user' || isSteerUserRow(level[nextUserIndex].source))) nextUserIndex++;
    const boundary = level[nextUserIndex];
    if (boundary && isContinuationMessage(boundary.source)) {
      for (const item of buildMessageRenderItems([...run, boundary], options)) {
        if (!(item.type === 'message' && item.message === boundary)) out.push(item);
      }
    } else {
      for (const item of buildMessageRenderItems(run, options)) out.push(item);
    }
    run = [];
  };
  for (let index = 0; index < level.length; index++) {
    const message = level[index];
    if (isAgentToolUse(message) && depth < MAX_SUBAGENT_NEST_DEPTH) {
      flushRun(index);
      out.push(buildSubagentGroup(message, byParent, resultMeta, options, depth, consumed));
    } else {
      run.push(message);
    }
  }
  flushRun(level.length);
  return out;
}

function buildSubagentGroup(
  agent: NormalizedRemoteMessage,
  byParent: ReadonlyMap<string, NormalizedRemoteMessage[]>,
  resultMeta: ReadonlyMap<string, SubagentResultMeta>,
  options: MessageRenderOptions,
  depth: number,
  consumed: Set<string>,
): MobileSubagentGroupItem {
  const id = normalizedToolUseId(agent);
  if (id) consumed.add(id);
  const children = id ? (byParent.get(id) ?? []) : [];
  const childItems = buildLevel(children, byParent, resultMeta, options, depth + 1, consumed);
  const input = readRecord(readRecord(agent.source.content)?.input);
  const description = readString(input?.description);
  const subagentType = readString(input?.subagent_type);
  const summary = agent.secondaryBody && agent.secondaryBody.trim() ? agent.secondaryBody : null;
  const result = id ? resultMeta.get(id) : undefined;
  const legacyAdjacencyFallback = !id;
  const hasResult = !!result || (legacyAdjacencyFallback && !!summary);
  const resultIsError =
    result?.isError === true
    || (legacyAdjacencyFallback && isSubagentResultError(agent.secondaryBody ?? undefined));
  const status = computeStatus(
    agent.agentTaskStatus,
    hasResult,
    options.isSessionStreaming === true,
    resultIsError,
  );
  const startMs = Date.parse(agent.createdAt);
  const durationMs = result && Number.isFinite(startMs) && result.createdAtMs >= startMs
    ? result.createdAtMs - startMs
    : undefined;
  return {
    type: 'subagent_group',
    sourceClientId: agent.source.clientId,
    key: `subagent-${id ?? agent.key}`,
    runAlias: id ?? undefined,
    header: { description, subagentType },
    childItems,
    summary,
    status,
    durationMs,
  };
}

function computeStatus(
  persistedStatus: MobileSubagentGroupItem['status'] | undefined,
  hasResult: boolean,
  streaming: boolean,
  resultIsError: boolean,
): MobileSubagentGroupItem['status'] {
  if (persistedStatus) return persistedStatus;
  if (resultIsError && hasResult) return 'failed';
  if (hasResult) return 'completed';
  return streaming ? 'running' : 'completed';
}

function isAgentToolUse(message: NormalizedRemoteMessage): boolean {
  return message.kind === 'tool' && message.label === SUBAGENT_TOOL_NAME
    && isAgentTaskToolCall(message.label, message.source);
}

function parentUuidOf(message: NormalizedRemoteMessage): string | null {
  const meta = message.source.agentMeta;
  if (!meta || typeof meta !== 'object') return null;
  const parent = (meta as Record<string, unknown>).parentUuid;
  return typeof parent === 'string' && parent ? parent : null;
}

function normalizedToolUseId(message: NormalizedRemoteMessage): string | null {
  const fromColumn = message.source.toolUseId;
  if (typeof fromColumn === 'string' && fromColumn) return fromColumn;
  const fromContent = readRecord(message.source.content)?.toolUseId;
  return typeof fromContent === 'string' && fromContent ? fromContent : null;
}

function rawToolUseId(message: RemoteMessage): string | null {
  if (typeof message.toolUseId === 'string' && message.toolUseId) return message.toolUseId;
  const fromContent = readRecord(message.content)?.toolUseId;
  return typeof fromContent === 'string' && fromContent ? fromContent : null;
}

function compareByCreatedAt(a: NormalizedRemoteMessage, b: NormalizedRemoteMessage): number {
  const byTime = a.createdAt.localeCompare(b.createdAt);
  if (byTime !== 0) return byTime;
  return (a.source.id || a.source.clientId || a.key).localeCompare(b.source.id || b.source.clientId || b.key);
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
