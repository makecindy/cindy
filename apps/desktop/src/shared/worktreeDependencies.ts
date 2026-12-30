export const WORKTREE_DEPENDENCY_CHANNELS = {
  STATUS: 'worktree:dependencies:status',
  CONTROL: 'worktree:dependencies:control',
} as const;

export const DEPENDENCY_MANAGERS = ['pnpm', 'npm', 'yarn', 'bun'] as const;
export type DependencyManager = (typeof DEPENDENCY_MANAGERS)[number];

export const WORKTREE_DEPENDENCY_STATES = [
  'none', 'checking', 'needs-approval', 'queued', 'running', 'done', 'failed', 'cancelled',
] as const;
export type WorktreeDependencyState = (typeof WORKTREE_DEPENDENCY_STATES)[number];

export const WORKTREE_DEPENDENCY_FAILURES = ['missing-manager', 'timeout', 'exit', 'start'] as const;
export type WorktreeDependencyFailure = (typeof WORKTREE_DEPENDENCY_FAILURES)[number];

export const WORKTREE_DEPENDENCY_ACTIONS = ['approve', 'skip', 'cancel', 'retry'] as const;
export type WorktreeDependencyAction = (typeof WORKTREE_DEPENDENCY_ACTIONS)[number];

export interface WorktreeDependencyStatus {
  state: WorktreeDependencyState;
  manager?: DependencyManager;
  command?: string;
  lockfile?: string;
  fingerprint?: string;
  approval?: 'first' | 'changed';
  scripts?: string[];
  scriptCount?: number;
  failure?: WorktreeDependencyFailure;
  output?: string;
}

export interface WorktreeDependencyControl {
  sessionId: string;
  action: WorktreeDependencyAction;
  fingerprint?: string;
}

export function parseWorktreeDependencyControl(input: unknown): WorktreeDependencyControl | null {
  if (typeof input !== 'object' || input === null) return null;
  const { sessionId, action, fingerprint } = input as Record<string, unknown>;
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512) return null;
  if (!WORKTREE_DEPENDENCY_ACTIONS.includes(action as WorktreeDependencyAction)) return null;
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))) return null;
  if (action === 'approve' && fingerprint === undefined) return null;
  return {
    sessionId,
    action: action as WorktreeDependencyAction,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
}
