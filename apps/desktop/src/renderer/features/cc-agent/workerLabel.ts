import { createWorkerLabel } from '@cindy/maker-shared/orca-team';
import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { orcaWorkerRolesForLabelSuggestion, type OrcaWorkerLabelSuggestions } from '../../../shared/orcaWorkerLabelSuggestion';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export { createWorkerLabel, shouldShowWorkerLabel } from '@cindy/maker-shared/orca-team';

export function requestWorkerLabelSuggestions(roles: readonly string[]): Promise<OrcaWorkerLabelSuggestions> | undefined {
  const candidates = orcaWorkerRolesForLabelSuggestion(roles);
  if (!candidates.length || typeof window === 'undefined' || !window.electronAPI?.orcaSuggestWorkerLabels) return undefined;
  const owner = getDataOwnerGeneration();
  return (async () => {
    try {
      const suggestions = await window.electronAPI.orcaSuggestWorkerLabels(candidates);
      return isDataOwnerGenerationCurrent(owner) ? suggestions : {};
    } catch {
      return {};
    }
  })();
}

export function workerRoleForLabel(role: string, suggestions?: OrcaWorkerLabelSuggestions): string {
  const label = suggestions?.[role.trim().toLowerCase()];
  return typeof label === 'string' && label ? label : role;
}

type WorkerName = Pick<WorkerInfo, 'role' | 'label'> & { bot?: { name: string } };
export type WorkerIdentity = WorkerName & Pick<WorkerInfo, 'workerId'>;
type PlannedWorker = Omit<WorkerIdentity, 'label'> & { label?: string | null };

function workerLabelSerial(baseLabel: string, label: string | null): string | null {
  const prefix = `${baseLabel}-`;
  const serial = label?.startsWith(prefix) ? label.slice(prefix.length) : '';
  return /^\d+$/.test(serial) ? serial : null;
}

export function getCustomBuiltinWorkerLabel({ role, label }: WorkerName): string | null {
  if (!label || !BUILTIN_WORKER_ROLES.includes(role)) return null;
  const baseLabel = createWorkerLabel(role, []);
  return label === baseLabel || workerLabelSerial(baseLabel, label) ? null : label;
}

export function formatWorkerTeamName(worker: WorkerName, t: TFunction): string {
  if (worker.bot?.name) return worker.bot.name;
  const role = workerRoleName(worker.role, t);
  const serial = workerLabelSerial(createWorkerLabel(worker.role, []), worker.label);
  return serial ? `${role} ${serial}` : role;
}

export function planWorkerTeamNames(
  workers: readonly PlannedWorker[],
  existing: readonly WorkerIdentity[],
  occupiedLabels: readonly string[],
  t: TFunction,
) {
  const occupied = [...occupiedLabels, ...existing.flatMap(({ label }) => label ? [label] : []),
    ...workers.flatMap(({ label }) => label ? [label] : [])];
  const planned = workers.map(worker => {
    if (worker.label) return { ...worker, label: worker.label };
    const label = createWorkerLabel(worker.role, occupied);
    occupied.push(label);
    return { ...worker, label };
  });
  const roster = [...existing, ...planned];
  return {
    names: planned.map(worker => getWorkerDisplayIdentity(worker, roster, t).name),
    existingNames: new Map(existing.map(worker => {
      const identity = getWorkerDisplayIdentity(worker, roster, t);
      return [worker.workerId, identity.qualifier ? identity.name : formatWorkerTeamName(worker, t)];
    })),
  };
}

export function existingWorkerTeamIdentities(members: readonly { identity?: WorkerIdentity }[] = []): WorkerIdentity[] {
  return members.flatMap(({ identity }) => identity ? [identity] : []);
}

function workerRoleName(role: string, t: TFunction): string {
  return BUILTIN_WORKER_ROLES.includes(role) ? t(`orca.createWorker.templates.${role}.name`) : role;
}

function getWorkerDisplayName(worker: WorkerName, t: TFunction): string {
  return BUILTIN_WORKER_ROLES.includes(worker.role)
    ? formatWorkerTeamName(worker, t)
    : worker.bot?.name ?? worker.role;
}

function getWorkerDisplayNameWithCustomLabel(worker: WorkerName, t: TFunction): string {
  const displayName = getWorkerDisplayName(worker, t);
  const customLabel = getCustomBuiltinWorkerLabel(worker);
  return customLabel ? `${displayName} #${customLabel}` : displayName;
}

function shortenBuiltinLabel(role: string, label: string): string {
  const prefix = `${createWorkerLabel(role, [])}-`;
  return label.startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : label;
}

export function getBuiltinWorkerPillLabel(worker: WorkerIdentity, workers: readonly WorkerIdentity[], t: TFunction): string | null {
  const label = getCustomBuiltinWorkerLabel(worker);
  if (!label || worker.bot?.name) return null;

  const displayName = getWorkerDisplayName(worker, t);
  const shortLabel = shortenBuiltinLabel(worker.role, label);
  const rawName = `${displayName} ${label}`;
  const shortName = `${displayName} ${shortLabel}`;
  let rawNameTaken = false;
  let shortNameTaken = false;

  for (const other of workers) {
    if (other.workerId === worker.workerId) continue;
    const otherName = getWorkerDisplayName(other, t);
    const otherLabel = other.bot?.name ? null : getCustomBuiltinWorkerLabel(other);
    const otherRawName = otherLabel ? `${otherName} ${otherLabel}` : otherName;
    rawNameTaken ||= rawName === otherName || rawName === otherRawName;
    shortNameTaken ||= shortName === otherName || shortName === otherRawName ||
      (shortLabel !== label && otherLabel !== null &&
        shortName === `${otherName} ${shortenBuiltinLabel(other.role, otherLabel)}`);
  }

  if (!shortNameTaken) return shortLabel;
  return rawNameTaken ? `#${label}` : label;
}

export function getWorkerDisplayIdentity(worker: WorkerIdentity, workers: readonly WorkerIdentity[], t: TFunction) {
  const displayName = getWorkerDisplayName(worker, t);
  const customLabel = getCustomBuiltinWorkerLabel(worker);
  const nameWithCustomLabel = customLabel ? `${displayName} #${customLabel}` : displayName;
  const namesakes = workers.filter(other =>
    other.workerId !== worker.workerId && getWorkerDisplayNameWithCustomLabel(other, t) === nameWithCustomLabel);
  const label = customLabel ?? (namesakes.length ? worker.label : null);
  const role = worker.bot?.name && namesakes.length && (!label || namesakes.some(other => other.label === label))
    ? workerRoleName(worker.role, t)
    : null;
  const qualifier = label ? `#${label}${role ? ` · ${role}` : ''}` : role ? `· ${role}` : null;
  return {
    displayName, label, role, qualifier,
    name: qualifier ? `${displayName} ${qualifier}` : displayName,
  };
}
