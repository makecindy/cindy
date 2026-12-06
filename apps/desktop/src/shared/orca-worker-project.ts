/** Existing INVALID_PARAMS message reasons sent over device-link. Keep these exact
 * strings compatible with older controllers; the renderer maps them to translated UI. */
export const ORCA_WORKER_PROJECT_REJECTION_MESSAGES = {
  workingDirUnavailable: 'working_dir is unavailable or collaboration is disabled for that directory; no Worker was started',
  workingDirInvalid: 'working_dir must be an existing absolute directory on the Worker host',
  worktreeDirectoryMissing: 'Worker worktree directory does not exist',
  sourceBranchMissing: 'Worktree source_branch must reference an existing commit',
} as const;

/** Worker project selection on the Desktop Lead computer. */
export interface WorkerWorktreeRequest {
  sourceBranch: string;
}
/** Metadata registered under the Worker session, never inferred from its cwd. */
export interface WorkerOwnedWorktree {
  path: string;
  branch: string;
}
export interface WorkerProjectInfo {
  directory: string;
  baseRepo: string | null;
  branch: string | null;
  /** Main-process HEAD probe; branch retains the full commit ID when detached. */
  headState?: 'branch' | 'detached' | 'unborn';
  exists: boolean;
  dirty: boolean;
  isWorktree: boolean;
  /** Checkout root name, even when telemetry points into a subdirectory. */
  worktreeName?: string;
}
export interface WorkerProjectContext {
  recordedDirectory: string;
  inherited: WorkerProjectInfo;
  selected: WorkerProjectInfo;
  dialogue: boolean;
  projects: Array<{ path: string; name: string; description: string; missing: boolean }>;
}

/** Actual revision used to create a Worker checkout, including a rejected preference. */
export interface WorkerWorktreeSourceSelection {
  sourceBranch: string;
  source: 'memory' | 'current' | 'explicit';
  fallbackReason?: string;
}

/** Local branch names that look like an origin shorthand need an explicit namespace. */
export function qualifyLocalWorkerBranch(branch: string): string {
  return branch.startsWith('origin/') ? `refs/heads/${branch}` : branch;
}
