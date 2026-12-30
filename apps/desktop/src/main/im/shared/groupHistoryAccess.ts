import type { GroupHistorySearchLane } from './groupHistorySearch';

export type GroupHistoryAccessLevel = 'lane' | 'owner';

export interface GroupHistoryAccessScope {
  access: GroupHistoryAccessLevel;
  provider: string;
  lane: GroupHistorySearchLane | null;
  readImage?: (fileId: string) => Promise<Buffer | null>;
  readMessageImages?: (messageId: string) => Promise<import('@cindy/im').IMAttachment[]>;
  readMessageFiles?: (messageId: string) => Promise<import('@cindy/im').FeishuDownloadResult>;
}

interface ActiveAccess {
  sessionInstanceId: string;
  token: symbol;
  scope: GroupHistoryAccessScope;
}

const activeBySession = new Map<string, ActiveAccess>();

function assertScope(scope: GroupHistoryAccessScope): void {
  if (!scope.provider.trim()) throw new Error('group history access provider is required');
  if (scope.lane && scope.lane.provider !== scope.provider) {
    throw new Error('group history access lane provider mismatch');
  }
}

export function beginGroupHistoryAccess(args: {
  sessionId: string;
  sessionInstanceId: string;
  scope: GroupHistoryAccessScope;
}): () => void {
  if (!args.sessionId) throw new Error('group history access sessionId is required');
  if (!args.sessionInstanceId) {
    throw new Error('group history access sessionInstanceId is required');
  }
  assertScope(args.scope);
  const token = Symbol('group-history-access');
  activeBySession.set(args.sessionId, {
    sessionInstanceId: args.sessionInstanceId,
    token,
    scope: { ...args.scope },
  });
  return () => {
    const active = activeBySession.get(args.sessionId);
    if (active?.token === token) activeBySession.delete(args.sessionId);
  };
}

export function readGroupHistoryAccess(args: {
  sessionId?: string;
  sessionInstanceId?: string;
}): GroupHistoryAccessScope | null {
  if (!args.sessionId || !args.sessionInstanceId) return null;
  const active = activeBySession.get(args.sessionId);
  if (!active || active.sessionInstanceId !== args.sessionInstanceId) return null;
  return active.scope;
}

export function resetGroupHistoryAccessForTests(): void {
  activeBySession.clear();
}
