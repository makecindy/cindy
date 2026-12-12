import { PI_SUBAGENT_TOOL_NAME } from '@cindy/maker-shared/agent-task';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import type {
  SessionTreeEntryKind,
  SessionTreeHistoryMessage,
  SessionTreeNode,
  SessionTreeSnapshot,
} from '../../types/capabilities.js';

type UnknownRecord = Record<string, unknown>;

interface RawTreeNode {
  entry?: UnknownRecord;
  children?: unknown;
  label?: unknown;
  labelTimestamp?: unknown;
}

const PREVIEW_LIMIT = 180;

export const PI_NATIVE_SUBAGENT_CALL_ENTRY = 'cindy-native-subagent-call';
export const PI_NATIVE_SUBAGENT_DISPLAY_NAME = 'dynamic:subagent';

function recordOf(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : null;
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    const block = recordOf(raw);
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'thinking' && typeof block.thinking === 'string') parts.push(block.thinking);
    else if (block.type === 'toolCall' && typeof block.name === 'string') parts.push(`↳ ${block.name}`);
    else if (block.type === 'image') parts.push('[image]');
  }
  return parts.join('\n\n');
}

function oneLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > PREVIEW_LIMIT ? `${collapsed.slice(0, PREVIEW_LIMIT - 1)}…` : collapsed;
}

function entryKind(type: unknown): SessionTreeEntryKind {
  switch (type) {
    case 'message':
    case 'compaction':
    case 'branch_summary':
    case 'model_change':
    case 'thinking_level_change':
    case 'label':
    case 'custom':
      return type;
    default:
      return 'other';
  }
}

function describeEntry(entry: UnknownRecord): {
  role?: SessionTreeNode['role'];
  preview: string;
} {
  if (entry.type === 'message') {
    const message = recordOf(entry.message);
    if (!message) return { role: 'system', preview: '' };
    const role = message?.role;
    if (role === 'user') return { role: 'user', preview: oneLine(textFromContent(message.content)) };
    if (role === 'assistant') return { role: 'assistant', preview: oneLine(textFromContent(message.content)) };
    if (role === 'toolResult') {
      const name = typeof message.toolName === 'string' ? message.toolName : 'tool';
      const text = oneLine(textFromContent(message.content));
      return { role: 'tool', preview: text ? `${name}: ${text}` : name };
    }
    if (role === 'branchSummary' || role === 'compactionSummary') {
      return { role: 'summary', preview: oneLine(message.summary) };
    }
    return { role: 'system', preview: oneLine(textFromContent(message.content)) };
  }
  if (entry.type === 'branch_summary') {
    return { role: 'summary', preview: oneLine(entry.summary) };
  }
  if (entry.type === 'compaction') {
    return { role: 'summary', preview: oneLine(entry.summary) };
  }
  if (entry.type === 'model_change') {
    return { role: 'system', preview: oneLine(entry.modelId) };
  }
  if (entry.type === 'thinking_level_change') {
    return { role: 'system', preview: oneLine(entry.thinkingLevel) };
  }
  if (entry.type === 'label') return { role: 'system', preview: oneLine(entry.label) };
  const customType = typeof entry.customType === 'string' ? entry.customType : String(entry.type ?? 'entry');
  return { role: 'system', preview: customType };
}

function isNativeSubagentCallEntry(entry: UnknownRecord | undefined): boolean {
  return entry?.type === 'custom' && entry.customType === PI_NATIVE_SUBAGENT_CALL_ENTRY;
}

function normalizeNodes(raw: unknown, hiddenParents: Map<string, string | null>): SessionTreeNode[] {
  if (!Array.isArray(raw)) return [];
  const nodes: SessionTreeNode[] = [];
  for (const value of raw) {
    const node = recordOf(value) as RawTreeNode | null;
    const entry = recordOf(node?.entry);
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const rawParentId = typeof entry.parentId === 'string' ? entry.parentId : null;
    const parentId = rawParentId && hiddenParents.has(rawParentId)
      ? hiddenParents.get(rawParentId) ?? null
      : rawParentId;
    if (isNativeSubagentCallEntry(entry)) {
      hiddenParents.set(entry.id, parentId);
      for (const child of normalizeNodes(node?.children, hiddenParents)) nodes.push(child);
      continue;
    }
    const described = describeEntry(entry);
    nodes.push({
      id: entry.id,
      parentId,
      kind: entryKind(entry.type),
      ...(described.role ? { role: described.role } : {}),
      preview: described.preview,
      ...(typeof entry.timestamp === 'string' ? { timestamp: entry.timestamp } : {}),
      ...(typeof node?.label === 'string' ? { label: node.label } : {}),
      ...(typeof node?.labelTimestamp === 'string' ? { labelTimestamp: node.labelTimestamp } : {}),
      children: normalizeNodes(node?.children, hiddenParents),
    });
  }
  return nodes;
}

function activePathIds(
  leafId: string | null,
  parentFor: (id: string) => string | null | undefined,
): string[] {
  const reversed: string[] = [];
  const seen = new Set<string>();
  let cursor = leafId;
  while (cursor && !seen.has(cursor)) {
    const parent = parentFor(cursor);
    if (parent === undefined) break;
    seen.add(cursor);
    reversed.push(cursor);
    cursor = parent;
  }
  return reversed.reverse();
}

export function rawPiSessionTreeLeafId(data: unknown): string | null {
  const leafId = recordOf(data)?.leafId;
  return typeof leafId === 'string' ? leafId : null;
}

export function normalizePiSessionTree(data: unknown): SessionTreeSnapshot {
  const payload = recordOf(data);
  const hiddenParents = new Map<string, string | null>();
  const roots = normalizeNodes(payload?.tree, hiddenParents);
  const rawLeafId = rawPiSessionTreeLeafId(data);
  const leafId = rawLeafId && hiddenParents.has(rawLeafId)
    ? hiddenParents.get(rawLeafId) ?? null
    : rawLeafId;
  const parents = new Map<string, string | null>();
  const walk = (nodes: readonly SessionTreeNode[]): void => {
    for (const node of nodes) {
      parents.set(node.id, node.parentId);
      walk(node.children);
    }
  };
  walk(roots);
  return { roots, leafId, activePathIds: activePathIds(leafId, id => parents.get(id)) };
}

export function piRetryBranch(data: unknown, entryId: string): {
  parentId: string | null; requestTooLarge: boolean;
} | null {
  const tree = normalizePiSessionTree(data);
  const entries = rawNodeMap(data);
  return piRetryActiveBranch(tree.activePathIds.map(id => entries.get(id)!), entryId, PI_NATIVE_SUBAGENT_CALL_ENTRY);
}

export function piRetryActiveBranch(
  branch: readonly UnknownRecord[], entryId: string, hiddenCustomType: string,
): { parentId: string | null; requestTooLarge: boolean } | null {
  const index = branch.findIndex(entry => entry.id === entryId);
  if (index < 0) return null;
  const entry = branch[index];
  if (entry?.type !== 'message' || (entry.message as UnknownRecord | null)?.role !== 'user') return null;
  const tail = branch.slice(index + 1).filter(item => item.type !== 'custom' || item.customType !== hiddenCustomType);
  if (!tail.length) return null;
  let requestTooLarge = false;
  let hasFailedResponse = false;
  for (const item of tail) {
    if (item?.type === 'model_change' || item?.type === 'thinking_level_change') continue;
    if (item?.type === 'context_edit' && item.replacement === null) continue;
    const message = item?.message as UnknownRecord | undefined;
    if (item?.type !== 'message' || message?.role !== 'assistant' ||
        message.stopReason !== 'error' || !Array.isArray(message.content) || message.content.length !== 0) {
      throw new Error('Pi retry would discard output or session state');
    }
    hasFailedResponse = true;
    requestTooLarge ||= /(?:\b413\b|Failed to buffer the request body:\s*length limit exceeded|BadRequest\.TooLarge|Exceeded limit on max bytes to request body)/i.test(
      typeof message.errorMessage === 'string' ? message.errorMessage : '',
    );
  }
  if (!hasFailedResponse) throw new Error('Pi retry has no failed response');
  return { parentId: typeof entry.parentId === 'string' ? entry.parentId : null, requestTooLarge };
}

function rawNodeMap(data: unknown, nativeCalls?: Map<string, Set<string>>): Map<string, UnknownRecord> {
  const payload = recordOf(data);
  const map = new Map<string, UnknownRecord>();
  const walk = (nodes: unknown, assistantEntryId?: string): void => {
    if (!Array.isArray(nodes)) return;
    for (const raw of nodes) {
      const node = recordOf(raw);
      const entry = recordOf(node?.entry);
      let owningAssistant = assistantEntryId;
      if (entry && typeof entry.id === 'string') {
        map.set(entry.id, entry);
        if (nativeCalls) {
          const role = entry.type === 'message' ? recordOf(entry.message)?.role : undefined;
          if (role === 'assistant') owningAssistant = entry.id;
          if (role === 'user') owningAssistant = undefined;
          if (owningAssistant && isNativeSubagentCallEntry(entry)) {
            const callId = recordOf(entry.data)?.toolCallId;
            if (typeof callId === 'string' && callId) {
              let calls = nativeCalls.get(owningAssistant);
              if (!calls) nativeCalls.set(owningAssistant, calls = new Set());
              calls.add(callId);
            }
          }
        }
      }
      walk(node?.children, owningAssistant);
    }
  };
  walk(payload?.tree);
  return map;
}

function timestampOf(entry: UnknownRecord): number {
  if (typeof entry.timestamp === 'string') {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  const message = recordOf(entry.message);
  return typeof message?.timestamp === 'number' && Number.isFinite(message.timestamp)
    ? message.timestamp
    : Date.now();
}

function safeToolArguments(value: unknown): Record<string, unknown> {
  return recordOf(value) ?? {};
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function piContextTokensFromTree(
  data: unknown,
  snapshot: SessionTreeSnapshot = normalizePiSessionTree(data),
): number {
  const entries = rawNodeMap(data);
  let contextTokens = 0;
  for (const entryId of snapshot.activePathIds) {
    const entry = entries.get(entryId);
    if (!entry || entry.type !== 'message') continue;
    const message = recordOf(entry.message);
    if (message?.role !== 'assistant') continue;
    const usage = recordOf(message.usage);
    if (!usage) continue;
    contextTokens = finiteNonNegative(usage.input)
      + finiteNonNegative(usage.cacheRead)
      + finiteNonNegative(usage.cacheWrite);
  }
  return contextTokens;
}

export function activePiHistoryFromTree(
  data: unknown,
  snapshot: SessionTreeSnapshot = normalizePiSessionTree(data),
): SessionTreeHistoryMessage[] {
  const nativeCalls = new Map<string, Set<string>>();
  const entries = rawNodeMap(data, nativeCalls);
  const callOutcomes = new Map<string, { isError: boolean; details?: UnknownRecord }>();
  const openCalls = new Map<string, string[]>();
  const suppressedCalls = new Set<string>();
  let nativePlanActive = false;
  for (const entryId of snapshot.activePathIds) {
    const entry = entries.get(entryId);
    if (!entry) continue;
    if (entry.type === 'custom_message') {
      if (entry.customType === 'plan-mode-execute') nativePlanActive = true;
      if (entry.customType === 'plan-complete') nativePlanActive = false;
      continue;
    }
    if (entry.type === 'custom' && entry.customType === 'plan-mode') {
      const data = recordOf(entry.data);
      if (typeof data?.executing === 'boolean') nativePlanActive = data.executing;
      continue;
    }
    if (entry.type !== 'message') continue;
    const message = recordOf(entry.message);
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (let index = 0; index < message.content.length; index += 1) {
        const block = recordOf(message.content[index]);
        if (block?.type !== 'toolCall' || typeof block.id !== 'string') continue;
        const queue = openCalls.get(block.id) ?? [];
        const callKey = `${entryId}:${index}`;
        queue.push(callKey);
        if (nativePlanActive) suppressedCalls.add(callKey);
        openCalls.set(block.id, queue);
      }
      continue;
    }
    if (message?.role !== 'toolResult' || typeof message.toolCallId !== 'string') continue;
    const callKey = openCalls.get(message.toolCallId)?.shift();
    if (!callKey) continue;
    callOutcomes.set(callKey, { isError: message.isError === true, details: recordOf(message.details) ?? undefined });
  }
  const out: SessionTreeHistoryMessage[] = [];
  let lastCreatedAt = 0;
  const push = (message: Omit<SessionTreeHistoryMessage, 'createdAt'>, timestamp: number): void => {
    const createdAt = Math.max(timestamp, lastCreatedAt + 1);
    lastCreatedAt = createdAt;
    out.push({ ...message, createdAt });
  };

  for (const entryId of snapshot.activePathIds) {
    const entry = entries.get(entryId);
    if (!entry || entry.type !== 'message') continue;
    const message = recordOf(entry.message);
    if (!message) continue;
    const baseTs = timestampOf(entry);
    if (message.role === 'user') {
      push({
        clientId: `pi-tree-${entryId}-user`,
        role: 'user',
        content: { text: textFromContent(message.content) },
        agentMeta: { uuid: entryId },
      }, baseTs);
      continue;
    }
    if (message.role === 'assistant') {
      const meta = {
        uuid: entryId,
        ...(typeof message.model === 'string' ? { model: message.model } : {}),
        ...(typeof message.stopReason === 'string' ? { stopReason: message.stopReason } : {}),
        ...(recordOf(message.usage) ? { usage: message.usage as Record<string, unknown> } : {}),
      };
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (let index = 0; index < blocks.length; index += 1) {
        const block = recordOf(blocks[index]);
        if (!block) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          push({
            clientId: `pi-tree-${entryId}-text-${index}`,
            role: 'assistant',
            content: block.text,
            agentMeta: meta,
          }, baseTs + index);
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          push({
            clientId: `pi-tree-${entryId}-thinking-${index}`,
            role: 'thinking',
            content: {
              kind: 'thinking',
              text: block.thinking,
              durationMs: 0,
              isRedacted: block.redacted === true,
              finishedAt: baseTs + index,
            },
            agentMeta: meta,
          }, baseTs + index);
        } else if (block.type === 'toolCall' && typeof block.id === 'string') {
          const rawName = block.name === PI_SUBAGENT_TOOL_NAME && nativeCalls.get(entryId)?.has(block.id)
            ? PI_NATIVE_SUBAGENT_DISPLAY_NAME
            : typeof block.name === 'string' ? block.name : 'tool';
          const callKey = `${entryId}:${index}`;
          const outcome = callOutcomes.get(callKey);
          const suppressed = suppressedCalls.has(callKey);
          const owned = rawName === 'TodoWrite' ? Array.isArray(outcome?.details?.cindyTodos)
            : rawName === 'update_plan' ? Array.isArray(outcome?.details?.cindyPlan)
              : false;
          const neutral = (rawName === 'TodoWrite' || rawName === 'update_plan')
            && (outcome?.isError === true || (suppressed && (owned || outcome === undefined)));
          let toolName = rawName;
          if (neutral && rawName === 'TodoWrite') toolName = 'pi:todo_write';
          if (neutral && rawName === 'update_plan') toolName = 'pi:update_plan';
          const details = neutral ? undefined : outcome?.details;
          const input = rawName === 'TodoWrite' && Array.isArray(details?.cindyTodos)
            ? { todos: details.cindyTodos }
            : rawName === 'update_plan' && Array.isArray(details?.cindyPlan)
              ? { plan: details.cindyPlan }
              : undefined;
          push({
            clientId: `pi-tree-${entryId}-tool-${index}`,
            role: 'tool_use',
            toolUseId: block.id,
            content: parseMessageToolUse({
              role: 'tool_use',
              toolUseId: block.id,
              content: { toolName, input: input ?? safeToolArguments(block.arguments) },
            }),
            agentMeta: meta,
          }, baseTs + index);
        }
      }
      continue;
    }
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      push({
        clientId: `pi-tree-${entryId}-result`,
        role: 'tool_result',
        toolUseId: message.toolCallId,
        content: textFromContent(message.content),
        agentMeta: { uuid: entryId },
      }, baseTs);
    }
  }
  return out;
}

export function findPiTreeEntry(data: unknown, entryId: string): UnknownRecord | null {
  return rawNodeMap(data).get(entryId) ?? null;
}

export function userDraftTextFromPiEntry(entry: UnknownRecord | null): string | undefined {
  if (entry?.type !== 'message') return undefined;
  const message = recordOf(entry.message);
  if (message?.role !== 'user') return undefined;
  const text = textFromContent(message.content).trim();
  return text.length > 0 ? text : undefined;
}
