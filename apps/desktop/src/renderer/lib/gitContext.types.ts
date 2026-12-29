export interface GitHeadInfo {
  kind: 'branch' | 'detached';
  branch: string | null;
  shortSha: string | null;
}

export interface GitContextSnapshot {
  workdir: string;
  head: GitHeadInfo | null;
}

export type GitContextDirSource = 'telemetry' | 'worktree' | 'workingDir' | 'remote' | null;

export interface SessionGitDirResult {
  workdir: string | null;
  head: GitHeadInfo | null;
  source: GitContextDirSource;
  sshProbeFailed?: true;
}

export type {
  SessionPrRef,
  PrStatusKind,
  PrStatusResult,
  PrStatusFailureReason,
} from '@cindy/maker-shared';
