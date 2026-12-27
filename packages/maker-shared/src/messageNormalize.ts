import { unwrapCindyCallToolEnvelope, unwrapOrcaCallToolEnvelope } from './cindyCallTool.js';
import {
  isAgentTaskToolName,
  isClaudeSubagentToolName,
  PI_SUBAGENT_RUNTIME_TOOL_NAME,
  PI_SUBAGENT_TOOL_NAME,
  type AgentTaskUpdate,
} from './agentTask.js';

export interface MessageNormalizeSourceMessageLike {
  id?: string | null;
  clientId?: string | null;
  role: string;
  content?: unknown;
  toolUseId?: string | null;
  createdAt?: string;
  agentMeta?: unknown;
}

export function readExplicitToolResultIsError(agentMeta: unknown): boolean | undefined {
  const record = readRecord(agentMeta);
  return typeof record?.toolResultIsError === 'boolean' ? record.toolResultIsError : undefined;
}

export interface AcpToolPresentation {
  kind?: string;
  path?: string | null;
  legacyCommandPreview?: true;
}

export function readAcpToolPresentation(content: unknown): AcpToolPresentation | undefined {
  const record = readRecord(content);
  const kind = readNonEmptyString(record?.acpKind);
  if (readNonEmptyString(record?.mcpToolName) || (!kind && !Array.isArray(record?.acpLocations))) return undefined;
  const input = readRecord(record?.input);
  const legacyCommandPreview = record?.mobilePayloadProjected === true
    && typeof input?.command === 'string' && input.acpCommandComplete !== true;
  const hints: AcpToolPresentation = { ...(kind ? { kind } : {}), ...(legacyCommandPreview ? { legacyCommandPreview: true } : {}) };
  if (Array.isArray(record?.acpLocations)) {
    if (record.acpLocations.length === 0) return { ...hints, path: null };
    for (const location of record.acpLocations) {
      const path = readNonEmptyString(readRecord(location)?.path);
      if (path?.trim()) return { ...hints, path };
    }
  }
  return kind ? hints : undefined;
}

interface ToolPresentation {
  acp?: AcpToolPresentation;
  mcpToolName?: string;
}

export function isAgentTaskToolCall(
  toolName: string,
  message: ToolPresentation & { content?: unknown },
  update?: AgentTaskUpdate,
): boolean {
  if (!isAgentTaskToolName(toolName)) return false;
  if (update || !isClaudeSubagentToolName(toolName)) return true;
  return !message.acp && !message.mcpToolName
    && !readAcpToolPresentation(message.content) && !readNonEmptyString(readRecord(message.content)?.mcpToolName);
}

export function mergeTruncatedToolPresentation(preferred: ToolPresentation, other: ToolPresentation): ToolPresentation {
  const acp = preferred.acp;
  const mcpToolName = preferred.mcpToolName ?? other.mcpToolName;
  if (mcpToolName) return { mcpToolName };
  if (!acp) return { acp: other.acp };
  const fallback = other.acp;
  if (!fallback || (acp.kind && fallback.kind && acp.kind !== fallback.kind)) return { acp };
  const kind = acp.kind ?? fallback.kind;
  const path = acp.path === undefined ? fallback.path : acp.path;
  if (kind === acp.kind && path === acp.path) return { acp };
  return { acp: { ...acp, ...(kind ? { kind } : {}), ...(path !== undefined ? { path } : {}) } };
}

export function projectAcpLocations(path: AcpToolPresentation['path'], fits: (path: string) => boolean) {
  if (path === null) return { acpLocations: [] };
  return path && fits(path) ? { acpLocations: [{ path }] } : {};
}

export interface MessageNormalizeToolUse {
  mcpToolName?: string;
  acp?: AcpToolPresentation;
  toolUseId?: string;
  toolName: string;
  input: unknown;
}

export interface MessageToolResultPairing<
  TMessage extends MessageNormalizeSourceMessageLike = MessageNormalizeSourceMessageLike,
> {
  resultByToolUseId: ReadonlyMap<string, string>;
  resultIsErrorByToolUseId: ReadonlyMap<string, boolean>;
  rawResultsByToolUseId?: ReadonlyMap<string, unknown>;
  adjacencyResultByMessageKey: ReadonlyMap<string, string>;
  adjacencyResultIsErrorByMessageKey: ReadonlyMap<string, boolean>;
  toolNameByUseId: ReadonlyMap<string, string>;
  resultContentFor(message: TMessage, tool: MessageNormalizeToolUse): string | undefined;
  resultIsErrorFor(message: TMessage, tool: MessageNormalizeToolUse): boolean | undefined;
  hasResultFor(message: TMessage, tool: MessageNormalizeToolUse): boolean;
  resultCreatedAtFor(message: TMessage, tool: MessageNormalizeToolUse): string | undefined;
}

export interface MessageToolResultPairingOptions {
  contentToPreview?(content: unknown): string;
  keepRawResults?: boolean;
}

interface CreatedAtSortOrder {
  keys: string[];
  order: number[];
}

let lastCreatedAtSort: CreatedAtSortOrder | null = null;

export function sortMessagesByCreatedAt<
  TMessage extends MessageNormalizeSourceMessageLike,
>(messages: readonly TMessage[]): TMessage[] {
  if (messages.length < 2) return messages.slice();
  const cached = lastCreatedAtSort;
  if (cached !== null && cached.keys.length === messages.length && sameCreatedAtKeys(cached.keys, messages)) {
    return cached.order.map((index) => messages[index]);
  }
  const keys = messages.map((message) => String(message.createdAt ?? ''));
  const order = keys
    .map((_, index) => index)
    .sort((a, b) => {
      const byTime = keys[a].localeCompare(keys[b]);
      return byTime === 0 ? a - b : byTime;
    });
  lastCreatedAtSort = { keys, order };
  return order.map((index) => messages[index]);
}

export function messageNormalizeKey(message: MessageNormalizeSourceMessageLike): string {
  return readNonEmptyString(message.id)
    ?? readNonEmptyString(message.clientId)
    ?? `${message.role}:${message.createdAt ?? ''}`;
}

export function parseMessageToolUse(message: MessageNormalizeSourceMessageLike): MessageNormalizeToolUse {
  const content = readRecord(message.content);
  const toolUseId = readNonEmptyString(message.toolUseId) ?? readNonEmptyString(content?.toolUseId);
  let toolName = readNonEmptyString(content?.toolName) ?? '';
  let input = content?.input ?? null;
  if (toolName === PI_SUBAGENT_RUNTIME_TOOL_NAME) toolName = PI_SUBAGENT_TOOL_NAME;
  if (toolName === 'cindy_mcp_call_tool') {
    const gateway = readRecord(input);
    const server = readNonEmptyString(gateway?.server);
    const tool = readNonEmptyString(gateway?.tool);
    const args = gateway?.args;
    if (server && tool && (args === undefined || readRecord(args))) {
      toolName = `mcp:${server}:${tool}`;
      input = args ?? {};
    }
  }
  if (toolName === 'mcp:cindy:call_tool' || toolName === 'mcp__cindy__call_tool') {
    const unwrapped = unwrapCindyCallToolEnvelope(input);
    if (unwrapped) {
      toolName = `mcp:cindy:${unwrapped.name}`;
      input = unwrapped.args;
    }
  }
  if (toolName === 'mcp:cindy_orca:call_tool' || toolName === 'mcp__cindy_orca__call_tool') {
    const unwrapped = unwrapOrcaCallToolEnvelope(input);
    if (unwrapped) {
      toolName = `mcp:cindy_orca:${unwrapped.name}`;
      input = unwrapped.args;
    }
  }
  const acp = readAcpToolPresentation(content);
  const mcpToolName = readNonEmptyString(content?.mcpToolName);
  return {
    ...(mcpToolName ? { mcpToolName } : {}),
    ...(acp ? { acp } : {}),
    toolUseId: toolUseId ?? undefined,
    toolName,
    input,
  };
}

const COMMAND_TOOL_NAME = /^(?:bash|powershell|exec|exec_command|shell|local_shell|run_command|commandexecution)$/i;
const MERGED_RESULT_SUMMARY_MAX_CHARS = 200;

export function isToolResultOfAnotherTool(
  tool: Pick<MessageNormalizeToolUse, 'toolUseId' | 'toolName'>,
  result: { toolUseId?: string | null; content: string },
  toolNameByUseId: ReadonlyMap<string, string>,
): boolean {
  if (!result.toolUseId || result.toolUseId === tool.toolUseId) return false;
  const owner = toolNameByUseId.get(result.toolUseId);
  if (owner === undefined) return Boolean(tool.toolUseId);
  if (owner !== tool.toolName || COMMAND_TOOL_NAME.test(owner)) return true;
  const text = result.content.trim();
  return text.length > MERGED_RESULT_SUMMARY_MAX_CHARS || text.includes('\n')
    || text.includes('cindy_process_media') || text.includes('tool_result_compacted');
}

export function buildMessageToolResultPairing<
  TMessage extends MessageNormalizeSourceMessageLike,
>(
  sortedMessages: readonly TMessage[],
  options: MessageToolResultPairingOptions = {},
): MessageToolResultPairing<TMessage> {
  const resultByToolUseId = new Map<string, string>();
  const resultIsErrorByToolUseId = new Map<string, boolean>();
  const rawResultsByToolUseId = options.keepRawResults ? new Map<string, unknown>() : undefined;
  const toolNameByUseId = new Map<string, string>();
  const contentToPreview = options.contentToPreview ?? messageContentToPreview;

  for (const message of sortedMessages) {
    if (message.role !== 'tool_use') continue;
    const tool = parseMessageToolUse(message);
    if (tool.toolUseId) toolNameByUseId.set(tool.toolUseId, tool.toolName);
  }

  const settledToolUseIds = new Set<string>();
  const resultCreatedAtByToolUseId = new Map<string, string>();

  for (const message of sortedMessages) {
    if (message.role !== 'tool_result') continue;
    const toolUseId = readToolResultUseId(message);
    if (!toolUseId) continue;
    settledToolUseIds.add(toolUseId);
    rawResultsByToolUseId?.set(toolUseId, message.content);
    const resultCreatedAt = readNonEmptyString(message.createdAt);
    if (resultCreatedAt) resultCreatedAtByToolUseId.set(toolUseId, resultCreatedAt);
    const content = contentToPreview(message.content);
    if (shouldHideToolResult(toolNameByUseId.get(toolUseId) ?? '', content)) continue;
    resultByToolUseId.set(toolUseId, content);
    const explicitIsError = readExplicitToolResultIsError(message.agentMeta);
    if (explicitIsError === undefined) resultIsErrorByToolUseId.delete(toolUseId);
    else resultIsErrorByToolUseId.set(toolUseId, explicitIsError);
  }

  const adjacencyResultByMessageKey = new Map<string, string>();
  const adjacencyResultIsErrorByMessageKey = new Map<string, boolean>();
  const settledAdjacencyMessageKeys = new Set<string>();
  for (let index = 0; index < sortedMessages.length; index++) {
    const message = sortedMessages[index];
    if (message.role !== 'tool_use') continue;
    const tool = parseMessageToolUse(message);
    if (tool.toolUseId && settledToolUseIds.has(tool.toolUseId)) continue;

    const adjacent = sortedMessages[index + 1];
    if (adjacent?.role !== 'tool_result') continue;
    const content = contentToPreview(adjacent.content);
    if (isToolResultOfAnotherTool(tool, { toolUseId: readToolResultUseId(adjacent), content }, toolNameByUseId)) continue;
    settledAdjacencyMessageKeys.add(messageNormalizeKey(message));
    if (shouldHideToolResult(tool.toolName, content)) continue;
    const messageKey = messageNormalizeKey(message);
    adjacencyResultByMessageKey.set(messageKey, content);
    const explicitIsError = readExplicitToolResultIsError(adjacent.agentMeta);
    if (explicitIsError === undefined) adjacencyResultIsErrorByMessageKey.delete(messageKey);
    else adjacencyResultIsErrorByMessageKey.set(messageKey, explicitIsError);
  }

  return {
    resultByToolUseId,
    resultIsErrorByToolUseId,
    ...(rawResultsByToolUseId && { rawResultsByToolUseId }),
    adjacencyResultByMessageKey,
    adjacencyResultIsErrorByMessageKey,
    toolNameByUseId,
    resultContentFor(message, tool) {
      if (tool.toolUseId) {
        const byId = resultByToolUseId.get(tool.toolUseId);
        if (byId !== undefined) return byId;
      }
      return adjacencyResultByMessageKey.get(messageNormalizeKey(message));
    },
    resultIsErrorFor(message, tool) {
      if (tool.toolUseId) {
        const byId = resultByToolUseId.get(tool.toolUseId);
        if (byId !== undefined) return resultIsErrorByToolUseId.get(tool.toolUseId);
      }
      return adjacencyResultIsErrorByMessageKey.get(messageNormalizeKey(message));
    },
    hasResultFor(message, tool) {
      if (tool.toolUseId && settledToolUseIds.has(tool.toolUseId)) return true;
      return settledAdjacencyMessageKeys.has(messageNormalizeKey(message));
    },
    resultCreatedAtFor(_message, tool) {
      if (!tool.toolUseId) return undefined;
      return resultCreatedAtByToolUseId.get(tool.toolUseId);
    },
  };
}

export function messageContentToPreview(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(messageContentToPreview).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') return record.text;
    if (record.type === 'thinking' && typeof record.thinking === 'string') return record.thinking;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.content === 'string') return record.content;
    return JSON.stringify(content, null, 2);
  }
  return content == null ? '' : String(content);
}

export function shouldHideToolResult(toolName: string, content: string): boolean {
  return isOrcaCommunicationTool(toolName) && isEmptyOrcaCommunicationResult(content);
}

export function isOrcaCommunicationTool(toolName: string): boolean {
  const normalized = toolName.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
  return normalized === 'mcp:orca_worker_bridge:send_to_lead'
    || normalized === 'mcp:orca_worker_bridge:read_lead'
    || normalized === 'mcp:orca_worker_bridge:lead_status'
    || toolName === 'send_to_lead'
    || toolName === 'read_lead'
    || toolName === 'lead_status';
}

export function isEmptyOrcaCommunicationResult(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const hasUserFacingContent = ['message', 'result', 'text', 'content', 'error', 'detail']
      .some((key) => typeof record[key] === 'string' && record[key].trim().length > 0);
    if (hasUserFacingContent) return false;
    return record.ok === true;
  } catch {
    return false;
  }
}

function readToolResultUseId(message: MessageNormalizeSourceMessageLike): string | null {
  return readNonEmptyString(message.toolUseId) ?? readNonEmptyString(readRecord(message.content)?.toolUseId);
}

function sameCreatedAtKeys(keys: readonly string[], messages: readonly MessageNormalizeSourceMessageLike[]): boolean {
  for (let index = 0; index < keys.length; index += 1) {
    if (keys[index] !== String(messages[index].createdAt ?? '')) return false;
  }
  return true;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
