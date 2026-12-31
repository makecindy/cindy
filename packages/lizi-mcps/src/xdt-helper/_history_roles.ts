import type { HistoryRole } from './_history_types.js';

export const SEARCH_HISTORY_ROLES = [
  'user',
  'assistant',
  'tool_use',
  'tool_result',
  'ask_user',
  'plan_review',
  'thinking',
] as const satisfies readonly HistoryRole[];

export const HISTORY_ROLES = [...SEARCH_HISTORY_ROLES, 'error'] as const satisfies readonly HistoryRole[];

export const DEFAULT_HISTORY_ROLES = ['user', 'assistant', 'ask_user', 'plan_review'] as const satisfies readonly HistoryRole[];

export function companionHistoryRoles(roles: readonly HistoryRole[] | null): Array<'user' | 'assistant'> {
  if (!roles?.length) return ['user', 'assistant'];
  return roles.filter((role): role is 'user' | 'assistant' => role === 'user' || role === 'assistant');
}
