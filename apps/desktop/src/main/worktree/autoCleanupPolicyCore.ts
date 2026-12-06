/**
 * Auto-cleanup policy and its Desktop store boundary. The Host shares the cleanup read helpers
 * without loading electron-store or exposing the Desktop's policy.
 */
import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
  type WorktreeAutoCleanupPolicyPatch,
} from '../../shared/worktreeWorkspaceClutter';

/** The only store shape the policy needs; electron-store satisfies it in the Desktop. */
export interface WorktreeAutoCleanupPolicyStore {
  get(key: 'overrides', defaultValue: WorktreeAutoCleanupPolicyPatch): WorktreeAutoCleanupPolicyPatch;
  set(key: 'overrides', value: WorktreeAutoCleanupPolicyPatch): void;
}

let policyStore: WorktreeAutoCleanupPolicyStore | null = null;

/** Bound by the Desktop launcher, which owns policy reads and writes. */
export function configureWorktreeAutoCleanupPolicyStore(next: WorktreeAutoCleanupPolicyStore | null): void {
  policyStore = next;
}

const defaultsOnlyStore: WorktreeAutoCleanupPolicyStore = {
  get: (_key, defaultValue) => defaultValue,
  set: () => {},
};

function getPolicyStore(): WorktreeAutoCleanupPolicyStore {
  return policyStore ?? defaultsOnlyStore;
}

function isValidIdleDays(value: unknown): value is WorktreeAutoCleanupDays {
  return typeof value === 'number' && (WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS as readonly number[]).includes(value);
}

export function getWorktreeAutoCleanupPolicy(): WorktreeAutoCleanupPolicy {
  const raw = getPolicyStore().get('overrides', {});
  const overrides = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as WorktreeAutoCleanupPolicyPatch : {};
  const enabled = typeof overrides.enabled === 'boolean'
    ? overrides.enabled
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.enabled;
  const idleDays = isValidIdleDays(overrides.idleDays)
    ? overrides.idleDays
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.idleDays;
  const deleteMergedBranches = typeof overrides.deleteMergedBranches === 'boolean'
    ? overrides.deleteMergedBranches
    : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY.deleteMergedBranches;
  const customized =
    typeof overrides.enabled === 'boolean' ||
    isValidIdleDays(overrides.idleDays) ||
    typeof overrides.deleteMergedBranches === 'boolean';
  return { enabled, idleDays, deleteMergedBranches, customized };
}

export function setWorktreeAutoCleanupPolicy(
  patch: WorktreeAutoCleanupPolicyPatch,
): WorktreeAutoCleanupPolicy {
  const currentRaw = getPolicyStore().get('overrides', {});
  const next: WorktreeAutoCleanupPolicyPatch = {
    ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? currentRaw : {}),
  };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (isValidIdleDays(patch.idleDays)) next.idleDays = patch.idleDays;
  if (typeof patch.deleteMergedBranches === 'boolean') {
    next.deleteMergedBranches = patch.deleteMergedBranches;
  }
  getPolicyStore().set('overrides', next);
  return getWorktreeAutoCleanupPolicy();
}
