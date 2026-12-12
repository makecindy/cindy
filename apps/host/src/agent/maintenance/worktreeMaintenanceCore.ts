import path from 'node:path';
import type { WorktreeAutoCleanupPolicyPatch } from '../../../../desktop/src/shared/worktreeWorkspaceClutter.js';
import { createRemotePrecreatedLedger } from '../../../../desktop/src/main/remotePrecreatedWorktreeLedgerCore.js';
import { coercePendingRemotePrecreatedWorktree, coercePendingRemotePrecreatedWorktreeTarget } from '../../../../desktop/src/shared/remotePrecreatedWorktreeLedger.js';
import { getWorktreeAutoCleanupPolicy, setWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { ProfileJsonStore } from '../../../../desktop/src/main/worktree/profileJsonStoreCore.js';
import { withWorktreeGitAdmission } from '../../../../desktop/src/main/worktree/gitExec.js';
import { cleanupIdleWorktrees } from '../../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { controlWorktreeRecycle, listWorktreeRecycleStatus } from '../../../../desktop/src/main/worktree/recycleControlsCore.js';
import { parseWorktreeCleanup, parseWorktreePolicy, retryWorktreeProvisioning } from '../../../../desktop/src/main/worktree/worktreeMaintenanceInputCore.js';
import type { HandoffProvisioningService } from '../../../../desktop/src/main/worktree/handoffProvisioning.js';
import type { WorktreeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { admittedOperation, type DomainAdmission } from './admissionCore.js';

export interface WorktreeMaintenanceResources {
  profileDir: string;
  ownerRoot(): string;
  ownerId(): string | null;
  getProvisioning(): HandoffProvisioningService | null;
  runningPaths(): Promise<readonly string[] | null>;
  retrySuspended(record: WorktreeRecycleRecord): boolean;
  recycleChanged(): void;
  policyChanged(): void;
}

export function worktreeMaintenancePolicyStore(profileDir: string) {
  const policyFile = new ProfileJsonStore(path.join(profileDir, 'worktree-cleanup-policy.json'), true, { repairReads: false });
  const policy = {
    get: () => policyFile.getValue('overrides', {}) as WorktreeAutoCleanupPolicyPatch,
    set: (key: string, value: WorktreeAutoCleanupPolicyPatch) => policyFile.setValue(key, value),
  };
  return policy;
}

export function createWorktreeMaintenanceCore(admission: DomainAdmission | undefined, resources: WorktreeMaintenanceResources) {
  const ledger = createRemotePrecreatedLedger(resources.ownerId, () => {
    const store = new ProfileJsonStore(path.join(resources.ownerRoot(), 'remote-precreated-worktree-ledger', 'remote-precreated-worktree-ledger.json'), false, { repairReads: false });
    return { get: (key, fallback) => store.getValue(key, fallback), set: (key, value) => store.setValue(key, value) };
  });
  const policy = worktreeMaintenancePolicyStore(resources.profileDir);
  return {
    'remote-precreated-worktree-ledger:list': admittedOperation(admission, 'remote-precreated-worktree-ledger:list', async () =>
      ledger.listRemotePrecreatedWorktreeLedger({ persist: false })),
    'remote-precreated-worktree-ledger:register': admittedOperation(admission, 'remote-precreated-worktree-ledger:register', async (_, value: unknown) => {
      if (!coercePendingRemotePrecreatedWorktree(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree record');
      return { persisted: ledger.registerRemotePrecreatedWorktreeLedgerRecord(value) };
    }),
    'remote-precreated-worktree-ledger:forget': admittedOperation(admission, 'remote-precreated-worktree-ledger:forget', async (_, value: unknown) => {
      if (!coercePendingRemotePrecreatedWorktreeTarget(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree target');
      return { persisted: ledger.forgetRemotePrecreatedWorktreeLedgerRecord(value) };
    }),
    'worktree:provisioning:retry': admittedOperation(admission, 'worktree:provisioning:retry', (lease, id: unknown) =>
      retryWorktreeProvisioning(id, resources.getProvisioning, () => lease.assertCurrent())),
    'worktree-recycle:list': admittedOperation(admission, 'worktree-recycle:list', async lease => {
      const statuses = await listWorktreeRecycleStatus(resources.retrySuspended, () => lease.assertCurrent());
      lease.assertCurrent();
      return statuses;
    }),
    'worktree-recycle:control': admittedOperation(admission, 'worktree-recycle:control', async (lease, input: unknown) => {
      await controlWorktreeRecycle(input, () => lease.assertCurrent());
      resources.recycleChanged();
    }),
    'worktree:cleanup-idle': admittedOperation(admission, 'worktree:cleanup-idle', (lease, input: unknown) =>
      withWorktreeGitAdmission(() => lease.assertCurrent(), () => cleanupIdleWorktrees(parseWorktreeCleanup(input), {
        assertWriteAllowed: () => lease.assertCurrent(),
        readRunningSessionPaths: resources.runningPaths,
        withLegacyGuard: run => run(() => { lease.assertCurrent(); return true; }),
      }))),
    'worktree:get-auto-cleanup-policy': admittedOperation(admission, 'worktree:get-auto-cleanup-policy', async () => getWorktreeAutoCleanupPolicy(policy)),
    'worktree:set-auto-cleanup-policy': admittedOperation(admission, 'worktree:set-auto-cleanup-policy', async (_, input: unknown) => {
      const result = setWorktreeAutoCleanupPolicy(parseWorktreePolicy(input), policy);
      resources.policyChanged();
      return result;
    }),
  };
}
