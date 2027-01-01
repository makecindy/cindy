import type { ConversationSearchResponse } from './conversationSearch';

export type BotProfileLifecycleStatus =
  | 'active'
  | 'paused'
  | 'error'
  | 'archived'
  | 'deleting';

export type BotLifecycleAction = 'pause' | 'resume' | 'restart' | 'delete';

export type BotWorktreeDisposition = 'recycle' | 'retain';

export interface BotLifecycleActionRequest {
  botId: string;
  action: BotLifecycleAction;
  confirmName?: string;
  keepLocalProject?: boolean;
  worktreeDisposition?: BotWorktreeDisposition;
  keepTaskHistory?: boolean;
}

export interface BotLifecycleActionResult {
  botId: string;
  action: BotLifecycleAction;
  status: BotProfileLifecycleStatus | 'deleted';
  affected: {
    sessions: number;
    routes: number;
    automations: number;
    delegations: number;
    deliveries: number;
    worktrees: number;
  };
  warnings?: string[];
}

export const IMPORTED_AUTOMATION_RESTORE_SKIPPED_PREFIX = 'IMPORTED_AUTOMATION_RESTORE_SKIPPED:';

export function formatImportedAutomationRestoreSkippedWarning(name: string): string {
  return `${IMPORTED_AUTOMATION_RESTORE_SKIPPED_PREFIX}${name}`;
}

export function parseImportedAutomationRestoreSkippedWarnings(warnings?: readonly string[]): string[] {
  if (!warnings?.length) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const warning of warnings) {
    if (!warning.startsWith(IMPORTED_AUTOMATION_RESTORE_SKIPPED_PREFIX)) continue;
    const name = warning.slice(IMPORTED_AUTOMATION_RESTORE_SKIPPED_PREFIX.length).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export interface BotHistorySearchRequest {
  botId: string;
  query: string;
  limit?: number;
}

export type BotHistorySearchResponse = ConversationSearchResponse;
