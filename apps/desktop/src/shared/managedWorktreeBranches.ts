import { normalizeWorktreeBranchPrefix } from '@cindy/maker-shared/project-alias-sync';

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

export function getBranchName(name: string, prefix = MANAGED_WORKTREE_BRANCH_PREFIX): string {
  return `${prefix}/${name}`;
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

export function ownsManagedBranch(meta: {
  branch: string;
  name: string;
  generation?: string;
  managedBranch?: string;
}): boolean {
  if (!('managedBranch' in meta)) return isManagedWorktreeBranchForName(meta.branch, meta.name);
  if (!meta.generation || typeof meta.branch !== 'string' || meta.branch !== meta.managedBranch ||
      typeof meta.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name)) return false;
  const prefix = meta.branch.slice(0, -meta.name.length - 1);
  return normalizeWorktreeBranchPrefix(prefix) === prefix && meta.branch === getBranchName(meta.name, prefix);
}
