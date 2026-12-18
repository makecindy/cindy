import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export interface EditWorkerForm {
  role?: string;
  label?: string;
}

type Identity = { role: string; label: string | null };

export function workerIdentityFields(identity: Identity) {
  const predefined = BUILTIN_WORKER_ROLES.includes(identity.role);
  return { role: predefined ? identity.role : '', customRole: predefined ? '' : identity.role, label: identity.label ?? '' };
}

export function validateWorkerIdentityEdit(
  fields: ReturnType<typeof workerIdentityFields>,
  baseline: Identity,
  options?: { keepLabelWhenBlank?: boolean },
) {
  const role = normalizeOrcaWorkerRole(fields.customRole || fields.role);
  const reservedRole = !!fields.customRole.trim() && role.ok && BUILTIN_WORKER_ROLES.includes(role.value);
  const labelRequired = !!baseline.label && !options?.keepLabelWhenBlank;
  const label = fields.label.trim() || labelRequired ? normalizeOrcaWorkerLabel(fields.label) : null;
  const patch: EditWorkerForm = {};
  if (role.ok && !reservedRole && role.value !== baseline.role.trim()) patch.role = role.value;
  if (label?.ok && label.value !== baseline.label?.trim()) patch.label = label.value;
  return {
    patch,
    reservedRole,
    invalidLabel: label?.ok === false,
    valid: role.ok && !reservedRole && label?.ok !== false,
  };
}
