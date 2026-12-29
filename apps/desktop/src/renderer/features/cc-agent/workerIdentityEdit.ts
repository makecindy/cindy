import type { ExistingMemberSave } from './useExistingWorkerRuntime';
import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export interface EditWorkerForm {
  role?: string;
  label?: string;
}

export type WorkerIdentity = { role: string; label: string | null };

export function workerIdentityFields(identity: WorkerIdentity) {
  const predefined = BUILTIN_WORKER_ROLES.includes(identity.role);
  return { role: predefined ? identity.role : '', customRole: predefined ? '' : identity.role, label: identity.label ?? '' };
}

export function validateWorkerIdentityEdit(
  fields: ReturnType<typeof workerIdentityFields>,
  baseline: WorkerIdentity,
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

type IdentityFields = ReturnType<typeof workerIdentityFields>;
type IdentityField = 'role' | 'label';

export type WorkerIdentityDraft = {
  memberId: string;
  baseline: WorkerIdentity;
  touched: Partial<Record<IdentityField, boolean>>;
  fields: IdentityFields;
};

export function workerIdentityDraftFields(draft: WorkerIdentityDraft | null, identity: WorkerIdentity): IdentityFields {
  const latest = workerIdentityFields(identity);
  return {
    role: draft?.touched.role ? draft.fields.role : latest.role,
    customRole: draft?.touched.role ? draft.fields.customRole : latest.customRole,
    label: draft?.touched.label ? draft.fields.label : latest.label,
  };
}

export function validateWorkerIdentityDraft(draft: WorkerIdentityDraft, identity: WorkerIdentity) {
  const fields = workerIdentityDraftFields(draft, identity);
  const result = validateWorkerIdentityEdit(fields, identity);
  const patch: EditWorkerForm = {};
  if (draft.touched.role && result.patch.role !== undefined) patch.role = result.patch.role;
  if (draft.touched.label && result.patch.label !== undefined) patch.label = result.patch.label;
  const conflicts = {
    role: patch.role !== undefined && identity.role !== draft.baseline.role,
    label: patch.label !== undefined && identity.label !== draft.baseline.label,
  };
  const invalidRole = !!draft.touched.role && (!fields.role && !fields.customRole.trim() || result.reservedRole
    || !normalizeOrcaWorkerRole(fields.customRole || fields.role).ok);
  const invalidLabel = !!draft.touched.label && result.invalidLabel;
  return { patch, conflicts, invalidRole, invalidLabel, reservedRole: result.reservedRole };
}

export type SaveWorkerIdentity = (
  workerId: string,
  patch: EditWorkerForm,
  options?: {
    save?: ExistingMemberSave;
    baseline: WorkerIdentity;
  },
) => Promise<true | string | undefined>;
