import { ORCA_PREDEFINED_WORKER_ROLES, ORCA_WORKER_ROLE_MAX_LENGTH } from '@cindy/maker-shared/orca-team';

export const ORCA_WORKER_LABEL_BATCH_LIMIT = 32;

export type OrcaWorkerLabelSuggestions = Partial<Record<string, string | null>>;

const predefinedRoles = new Set<string>(ORCA_PREDEFINED_WORKER_ROLES);

export function orcaWorkerRolesForLabelSuggestion(roles: readonly unknown[]): string[] {
  const unique = new Map<string, string>();
  for (const value of roles) {
    if (typeof value !== 'string') continue;
    const role = value.trim();
    const key = role.toLowerCase();
    if (role.length > ORCA_WORKER_ROLE_MAX_LENGTH || !/[^\x00-\x7F]/.test(role)
      || predefinedRoles.has(key) || unique.has(key)) continue;
    unique.set(key, role);
    if (unique.size === ORCA_WORKER_LABEL_BATCH_LIMIT) break;
  }
  return [...unique.values()];
}
