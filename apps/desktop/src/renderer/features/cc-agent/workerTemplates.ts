import {
  ORCA_PREDEFINED_WORKER_ROLES,
  ORCA_STARTER_TASK_WORKER_ROLES,
  orcaWorkerTaskAfterRoleChange,
  resolveOrcaWorkerRoleName,
} from '@cindy/maker-shared/orca-team';

export const BUILTIN_WORKER_ROLES: readonly string[] = ORCA_PREDEFINED_WORKER_ROLES;

export function workerStarterTaskKey(role: string): string | null {
  return ORCA_STARTER_TASK_WORKER_ROLES.includes(role)
    ? `orca.createWorker.templates.${role}.task`
    : null;
}

export const resolveCustomWorkerRole = resolveOrcaWorkerRoleName;

export const taskAfterTemplateChange = orcaWorkerTaskAfterRoleChange;
