import type { TFunction } from 'i18next';
import {
  formatCollabTargetsSummary,
  type CommandIntentAction,
  type ToolUseDescriptor,
} from '@cindy/maker-shared';

import {
  COLLAB_ROW_COUNT_VERB_KEY,
  COLLAB_ROW_VERB_KEY,
  INTENT_ROW_VERB_KEY,
} from '../../../shared/agentActionVerbKeys';

import type { ChatMessage } from '@/lib/makerChatStore';

export type Verb =
  | 'edited'
  | 'created'
  | 'ran'
  | 'read'
  | 'updated'
  | 'searched'
  | 'fetched'
  | 'used';

export interface VerbEntry {
  verb: Verb;
  count: number;
}

export interface AgentActionSummary {
  verbs: VerbEntry[];
  totalCalls: number;
  truncatedExtra: number;
}

const TOOL_TO_VERB: Record<string, Verb> = {
  Edit: 'edited',
  MultiEdit: 'edited',
  file_change: 'edited',
  Write: 'created',
  Bash: 'ran',
  exec: 'ran',
  Read: 'read',
  TodoWrite: 'updated',
  Glob: 'searched',
  Grep: 'searched',
  WebFetch: 'fetched',
  WebSearch: 'fetched',
  web_search: 'fetched',
  bash: 'ran',
  read: 'read',
  ls: 'read',
  edit: 'edited',
  write: 'created',
  grep: 'searched',
  find: 'searched',
};

const ORDER: Verb[] = [
  'edited',
  'ran',
  'read',
  'updated',
  'created',
  'searched',
  'fetched',
  'used',
];

const PART_KEY: Record<Verb, string> = {
  edited: 'chat.agentActions.part.edited',
  created: 'chat.agentActions.part.created',
  ran: 'chat.agentActions.part.ran',
  read: 'chat.agentActions.part.read',
  updated: 'chat.agentActions.part.updated',
  searched: 'chat.agentActions.part.searched',
  fetched: 'chat.agentActions.part.fetched',
  used: 'chat.agentActions.part.used',
};

const ROW_VERB_KEY: Record<Verb, string> = {
  edited: 'chat.agentActionRow.verb.edited',
  created: 'chat.agentActionRow.verb.created',
  ran: 'chat.agentActionRow.verb.ran',
  read: 'chat.agentActionRow.verb.read',
  updated: 'chat.agentActionRow.verb.updated',
  searched: 'chat.agentActionRow.verb.searched',
  fetched: 'chat.agentActionRow.verb.fetched',
  used: 'chat.agentActionRow.verb.used',
};

export function verbLabelKeyForIntent(action: CommandIntentAction): string {
  return INTENT_ROW_VERB_KEY[action];
}

export function verbLabelKeyForCollab(
  descriptor: Extract<ToolUseDescriptor, { kind: 'collab' }>,
): { key: string; count?: number } | null {
  if (descriptor.action === 'other') return null;
  if (!descriptor.targets?.length && descriptor.targetCount && descriptor.targetCount > 0) {
    return { key: COLLAB_ROW_COUNT_VERB_KEY[descriptor.action], count: descriptor.targetCount };
  }
  return { key: COLLAB_ROW_VERB_KEY[descriptor.action] };
}

export function formatCollabRowLabel(
  descriptor: Extract<ToolUseDescriptor, { kind: 'collab' }>,
  t: TFunction,
): string {
  if (descriptor.action === 'other') {
    return `${t('chat.agentActionRow.verb.used')} ${descriptor.toolLabel}`.trim();
  }
  const targets = formatCollabTargetsSummary(descriptor.targets, descriptor.targetCount);
  if (targets) {
    return `${t(COLLAB_ROW_VERB_KEY[descriptor.action])} ${targets}`.trim();
  }
  if (descriptor.targetCount && descriptor.targetCount > 0) {
    return t(COLLAB_ROW_COUNT_VERB_KEY[descriptor.action], { count: descriptor.targetCount });
  }
  return t(COLLAB_ROW_VERB_KEY[descriptor.action]);
}

export function verbForTool(toolName: string, acpKind?: string): Verb {
  switch (acpKind) {
    case 'read': return 'read';
    case 'edit': return 'edited';
    case 'search': return 'searched';
    case 'command':
    case 'execute': return 'ran';
  }
  return TOOL_TO_VERB[toolName] ?? 'used';
}

export function verbLabelKeyForRow(verb: Verb): string {
  return ROW_VERB_KEY[verb];
}

export function aggregateVerbs(toolCalls: ChatMessage[]): AgentActionSummary {
  const counter = new Map<Verb, number>();
  for (const msg of toolCalls) {
    const v = verbForTool(msg.toolName ?? '', msg.acp?.kind);
    counter.set(v, (counter.get(v) ?? 0) + 1);
  }

  let entries: VerbEntry[] = ORDER.flatMap((verb) => {
    const count = counter.get(verb);
    return count === undefined ? [] : [{ verb, count }];
  });

  const truncatedExtra = entries.length > 5 ? entries.length - 5 : 0;
  if (truncatedExtra > 0) {
    entries = entries.slice(0, 5);
  }

  return {
    verbs: entries,
    totalCalls: toolCalls.length,
    truncatedExtra,
  };
}

function capitalizeFirst(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatSummary(summary: AgentActionSummary, t: TFunction): string {
  const parts: string[] = summary.verbs.map((e) => t(PART_KEY[e.verb], { count: e.count }));
  if (summary.truncatedExtra > 0) {
    parts.push(t('chat.agentActions.more', { count: summary.truncatedExtra }));
  }

  if (parts.length === 0) return '';
  if (parts.length === 1) return capitalizeFirst(parts[0]);

  const separator = t('chat.agentActions.separator');
  const lastSeparator = t('chat.agentActions.lastSeparator');
  const body = `${parts.slice(0, -1).join(separator)}${lastSeparator}${parts[parts.length - 1]}`;
  return capitalizeFirst(body);
}
