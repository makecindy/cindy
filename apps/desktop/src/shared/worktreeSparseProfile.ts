export const WORKTREE_SPARSE_PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

export function isValidWorktreeSparseProfileId(value: unknown): value is string {
  return typeof value === 'string' && WORKTREE_SPARSE_PROFILE_ID_RE.test(value);
}
