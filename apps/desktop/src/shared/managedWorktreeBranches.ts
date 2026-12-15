export const MANAGED_WORKTREE_BRANCH_PREFIX = 'cindy';
export const LEGACY_MANAGED_WORKTREE_BRANCH_PREFIX = 'xdt';

export const MANAGED_WORKTREE_BRANCH_PREFIXES = [
  MANAGED_WORKTREE_BRANCH_PREFIX,
  LEGACY_MANAGED_WORKTREE_BRANCH_PREFIX,
] as const;

export function blocksManagedWorktreeBranchNamespace(branch: string): boolean {
  return branch === MANAGED_WORKTREE_BRANCH_PREFIX;
}

export function getManagedWorktreeReservedName(branch: string): string | null {
  const currentMarker = `${MANAGED_WORKTREE_BRANCH_PREFIX}/`;
  if (branch.startsWith(currentMarker)) {
    return branch.slice(currentMarker.length).split('/')[0] || null;
  }

  const legacyMarker = `${LEGACY_MANAGED_WORKTREE_BRANCH_PREFIX}/`;
  if (branch.startsWith(legacyMarker)) {
    const name = branch.slice(legacyMarker.length);
    return name && !name.includes('/') ? name : null;
  }
  return null;
}

export function getBranchName(name: string): string {
  return `${MANAGED_WORKTREE_BRANCH_PREFIX}/${name}`;
}

export function getManagedWorktreeBranchCandidates(name: string): string[] {
  return MANAGED_WORKTREE_BRANCH_PREFIXES.map((prefix) => `${prefix}/${name}`);
}

export function getManagedWorktreeNameFromBranch(branch: string): string | null {
  for (const prefix of MANAGED_WORKTREE_BRANCH_PREFIXES) {
    const marker = `${prefix}/`;
    if (branch.startsWith(marker) && branch.length > marker.length) {
      const name = branch.slice(marker.length);
      return name.includes('/') ? null : name;
    }
  }
  return null;
}

export function isManagedWorktreeBranchForName(branch: string, name: string): boolean {
  return getManagedWorktreeBranchCandidates(name).includes(branch);
}
