export const WORKTREE_UNMERGED_STATUS_CHANNEL = 'worktree:unmerged-status:v1';
export const WORKTREE_UNMERGED_BATCH_LIMIT = 8;

export const WORKTREE_UNMERGED_STATES = ['uncommitted', 'unmerged', 'none', 'unknown'] as const;
export type WorktreeUnmergedState = (typeof WORKTREE_UNMERGED_STATES)[number];

export interface WorktreeUnmergedStatusRequest {
  sessionIds: string[];
  refresh?: boolean;
}

export interface WorktreeUnmergedStatusItem {
  sessionId: string;
  state: WorktreeUnmergedState;
}

export interface WorktreeUnmergedStatusResponse {
  items: WorktreeUnmergedStatusItem[];
}

export function isWorktreeUnmergedStatusRequest(value: unknown): value is WorktreeUnmergedStatusRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { sessionIds, refresh, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0
    && (refresh === undefined || typeof refresh === 'boolean')
    && Array.isArray(sessionIds) && sessionIds.length <= WORKTREE_UNMERGED_BATCH_LIMIT
    && sessionIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
}
