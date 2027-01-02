export { isValidWorktreeSparseProfileId, WORKTREE_SPARSE_PROFILE_ID_RE } from '@cindy/maker-shared/worktree-paths';

export interface WorktreeSparseProfileOption {
  id: string;
  label?: string;
  summary?: string;
  pathCount: number;
}

export interface ListSparseProfilesResp {
  profiles: WorktreeSparseProfileOption[];
  defaultProfile?: string;
}
