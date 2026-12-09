import type { SelectableCompanion } from './WorkerFormFields';
import type { ExecutionDeviceOption, WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';

export const WORKER_TEAM_TEMPLATES = [
  { id: 'developmentReview', roles: ['developer', 'reviewer'] },
  { id: 'developmentTest', roles: ['developer', 'tester'] },
  { id: 'delivery', roles: ['developer', 'tester', 'reviewer'] },
] as const;

export interface WorkerTeamDraft {
  members: readonly WorkerMemberDraft[];
  pinnedDevices: readonly string[];
  customRoles: readonly string[];
}

export interface WorkerTeamDevice extends ExecutionDeviceOption {
  online: boolean;
}

export interface WorkerTeamLimits {
  activeCount: number;
  softLimit: number;
  hardLimit: number;
}

export type WorkerTeamMemberSeed =
  | { kind: 'worker'; role: string; executionDeviceId: string | null }
  | { kind: 'companion'; companion: SelectableCompanion };

export function workerTeamMemberDraft(
  seed: WorkerTeamMemberSeed,
  restore: (seed: WorkerTeamMemberSeed) => WorkerDraftValues,
): WorkerDraftValues {
  const restored = restore(seed);
  if (seed.kind === 'companion') {
    return {
      ...restored,
      selectedBotKey: seed.companion.key,
      executionDeviceId: seed.companion.deviceId,
    };
  }
  return {
    ...restored,
    selectedRole: seed.role,
    customRole: '',
    selectedBotKey: null,
    executionDeviceId: seed.executionDeviceId,
  };
}
