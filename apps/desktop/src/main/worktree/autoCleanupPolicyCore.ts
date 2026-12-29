import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
  type WorktreeAutoCleanupPolicyPatch,
} from '../../shared/worktreeWorkspaceClutter';

export interface WorktreeAutoCleanupPolicyStore {
  get(key: 'overrides', defaultValue: WorktreeAutoCleanupPolicyPatch): WorktreeAutoCleanupPolicyPatch;
  set(key: 'overrides', value: WorktreeAutoCleanupPolicyPatch): void;
}

let policyStore: WorktreeAutoCleanupPolicyStore | null = null;

export function configureWorktreeAutoCleanupPolicyStore(next: WorktreeAutoCleanupPolicyStore | null): void {
  policyStore = next;
}

function getPolicyStore(): WorktreeAutoCleanupPolicyStore {
  if (!policyStore) throw new Error('Worktree auto-cleanup policy store is not configured');
  return policyStore;
}

function isValidIdleDays(value: unknown): value is WorktreeAutoCleanupDays {
  return typeof value === 'number' && (WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS as readonly number[]).includes(value);
}

export function getWorktreeAutoCleanupPolicy(store = getPolicyStore()): WorktreeAutoCleanupPolicy {
  const raw = store.get('overrides', {});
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
  store = getPolicyStore(),
  assertWritable?: () => void,
): WorktreeAutoCleanupPolicy {
  const currentRaw = store.get('overrides', {});
  const next: WorktreeAutoCleanupPolicyPatch = {
    ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? currentRaw : {}),
  };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (isValidIdleDays(patch.idleDays)) next.idleDays = patch.idleDays;
  if (typeof patch.deleteMergedBranches === 'boolean') {
    next.deleteMergedBranches = patch.deleteMergedBranches;
  }
  assertWritable?.();
  store.set('overrides', next);
  return getWorktreeAutoCleanupPolicy(store);
}
