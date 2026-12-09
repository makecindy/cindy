import { formatCommandArguments, normalizeDisplayCommand } from './commandDisplay.js';
import type {
  SubagentControlAction,
  SubagentTranscriptEntry,
} from './subagentWorkspace.js';

export interface SubagentMessageItem {
  kind: 'parent' | 'subagent' | 'peer';
  id: string;
  content: string;
  occurredAt: number;
  controlAction?: SubagentControlAction;
}

export interface SubagentToolItem {
  kind: 'tool';
  id: string;
  toolName?: string;
  summary: string;
  inputJson?: string;
  result?: string;
  isError: boolean;
  done: boolean;
  occurredAt: number;
}

export interface SubagentSystemItem {
  kind: 'system-event';
  id: string;
  entry: SubagentTranscriptEntry;
}

export type SubagentConversationItem = SubagentMessageItem | SubagentToolItem | SubagentSystemItem;

export function subagentControlRejectionReason(entry: SubagentTranscriptEntry): string | undefined {
  if (entry.systemEvent?.kind !== 'control-error') return undefined;
  return /^Control request rejected: ([a-z][a-z-]*)$/.exec(entry.content)?.[1];
}

export function subagentControlRejectionKey(entry: SubagentTranscriptEntry): 'targetTerminal' | 'stopped' | 'unsupportedControl' | 'unknown' | undefined {
  const reason = subagentControlRejectionReason(entry);
  if (!reason) return undefined;
  switch (reason) {
    case 'target-terminal': return 'targetTerminal';
    case 'stopped': return 'stopped';
    case 'unsupported-control': return 'unsupportedControl';
    default: return 'unknown';
  }
}

export function presentSubagentTool(item: Pick<SubagentToolItem, 'toolName' | 'summary' | 'inputJson'>) {
  const name = item.toolName?.toLowerCase();
  const command = name === 'exec' || name === 'bash';
  const summary = item.summary.trim() || item.toolName;
  const commandLabel = command && (!summary || summary.toLowerCase() === name);
  let input = item.inputJson;
  if (input) {
    try {
      const value: unknown = JSON.parse(input);
      const record = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
      let args = value;
      if (record && Object.keys(record).length === 1 && 'command' in record) args = record.command;
      const shell = command ? formatCommandArguments(args) : null;
      input = shell ? normalizeDisplayCommand(shell) ?? shell : JSON.stringify(value, null, 2);
    } catch {
    }
  }
  return { summary, input, commandLabel };
}

export interface SubagentConversation {
  items: SubagentConversationItem[];
  system: SubagentTranscriptEntry[];
}

const EMPTY_CONVERSATION: SubagentConversation = { items: [], system: [] };

export function buildSubagentConversation(
  entries: readonly SubagentTranscriptEntry[],
): SubagentConversation {
  if (entries.length === 0) return EMPTY_CONVERSATION;
  const items: SubagentConversationItem[] = [];
  const system: SubagentTranscriptEntry[] = [];
  const openByCallId = new Map<string, SubagentToolItem>();
  const openAnonymous = new Map<string, SubagentToolItem[]>();

  for (const entry of entries) {
    if (entry.systemEvent?.kind === 'control-message-requested') {
      system.push(entry);
      items.push({ kind: 'system-event', id: entry.id, entry });
      continue;
    }
    if (entry.role === 'system') {
      system.push(entry);
      if (entry.systemEvent?.kind === 'control-error'
        || entry.systemEvent?.kind === 'command-refused') {
        items.push({ kind: 'system-event', id: entry.id, entry });
      }
      continue;
    }
    if (entry.role !== 'tool') {
      items.push({
        kind: entry.role,
        id: entry.id,
        content: entry.content,
        occurredAt: entry.occurredAt,
        ...(entry.controlAction ? { controlAction: entry.controlAction } : {}),
      });
      continue;
    }
    const childKey = entry.childId ?? '';
    const callKey = entry.toolCallId && JSON.stringify([childKey, entry.toolCallId]);
    const anonymous = openAnonymous.get(childKey);
    if (entry.toolPhase === 'end') {
      const paired = callKey ? openByCallId.get(callKey) : anonymous?.at(-1);
      if (paired) {
        paired.result = entry.content;
        paired.isError = entry.isError === true;
        paired.done = true;
        if (entry.toolName && !paired.toolName) paired.toolName = entry.toolName;
        if (callKey) openByCallId.delete(callKey);
        else anonymous?.pop();
        continue;
      }
      items.push({
        kind: 'tool',
        id: entry.id,
        ...(entry.toolName ? { toolName: entry.toolName } : {}),
        summary: entry.toolName ?? '',
        ...(entry.toolInputJson ? { inputJson: entry.toolInputJson } : {}),
        result: entry.content,
        isError: entry.isError === true,
        done: true,
        occurredAt: entry.occurredAt,
      });
      continue;
    }
    if (entry.toolPhase !== 'start') {
      items.push({
        kind: 'tool',
        id: entry.id,
        ...(entry.toolName ? { toolName: entry.toolName } : {}),
        summary: entry.toolName ?? '',
        ...(entry.toolInputJson ? { inputJson: entry.toolInputJson } : {}),
        result: entry.content,
        isError: entry.isError === true,
        done: true,
        occurredAt: entry.occurredAt,
      });
      continue;
    }
    const item: SubagentToolItem = {
      kind: 'tool',
      id: entry.id,
      ...(entry.toolName ? { toolName: entry.toolName } : {}),
      summary: entry.content,
      ...(entry.toolInputJson ? { inputJson: entry.toolInputJson } : {}),
      isError: entry.isError === true,
      done: false,
      occurredAt: entry.occurredAt,
    };
    items.push(item);
    if (callKey) openByCallId.set(callKey, item);
    else if (anonymous) anonymous.push(item);
    else openAnonymous.set(childKey, [item]);
  }

  return { items, system };
}

export function lastAssistantItemId(items: readonly SubagentConversationItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'subagent') return item.id;
  }
  return null;
}
