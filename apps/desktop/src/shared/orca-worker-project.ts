export const ORCA_WORKER_PROJECT_REJECTION_MESSAGES = {
  workingDirUnavailable: 'working_dir is unavailable or collaboration is disabled for that directory; no Worker was started',
  workingDirInvalid: 'working_dir must be an existing absolute directory on the Worker host',
  worktreeDirectoryMissing: 'Worker worktree directory does not exist',
  sourceBranchMissing: 'Worktree source_branch must reference an existing commit',
} as const;

export interface WorkerWorktreeRequest {
  sourceBranch: string;
}
export interface WorkerOwnedWorktree {
  path: string;
  branch: string;
}
export interface WorkerProjectInfo {
  directory: string;
  baseRepo: string | null;
  branch: string | null;
  headState?: 'branch' | 'detached' | 'unborn';
  exists: boolean;
  dirty: boolean;
  isWorktree: boolean;
  worktreeName?: string;
}
export interface WorkerProjectContext {
  recordedDirectory: string;
  inherited: WorkerProjectInfo;
  selected: WorkerProjectInfo;
  dialogue: boolean;
  projects: Array<{ path: string; name: string; description: string; missing: boolean }>;
}

export interface WorkerWorktreeSourceSelection {
  sourceBranch: string;
  source: 'memory' | 'current' | 'explicit';
  fallbackReason?: string;
}

export function qualifyLocalWorkerBranch(branch: string): string {
  return branch.startsWith('origin/') ? `refs/heads/${branch}` : branch;
}

export function qualifyWorkerRemoteSource(source: string): string {
  return source.startsWith('origin/') ? `refs/remotes/${source}` : source;
}
