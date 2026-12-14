import { createWorkerLabel } from '@cindy/maker-shared/orca-team';
import type { TFunction } from 'i18next';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export { createWorkerLabel, shouldShowWorkerLabel } from '@cindy/maker-shared/orca-team';

type WorkerName = Pick<WorkerInfo, 'role' | 'label'> & { bot?: { name: string } };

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
  const serial = BUILTIN_WORKER_ROLES.includes(worker.role)
    ? workerLabelSerial(createWorkerLabel(worker.role, []), worker.label)
    : null;
  return serial ? `${role} ${serial}` : role;
}

export function planWorkerTeamNames(
  workers: readonly Omit<WorkerName, 'label'>[],
  occupiedLabels: readonly string[],
  t: TFunction,
): string[] {
  const occupied = [...occupiedLabels];
  return workers.map(worker => {
    const label = createWorkerLabel(worker.role, occupied);
    occupied.push(label);
    return formatWorkerTeamName({ ...worker, label }, t);
  });
}

function workerRoleName(role: string, t: TFunction): string {
  return BUILTIN_WORKER_ROLES.includes(role) ? t(`orca.createWorker.templates.${role}.name`) : role;
}

function getWorkerDisplayNameWithCustomLabel(worker: WorkerName, t: TFunction): string {
  const displayName = formatWorkerTeamName(worker, t);
  const customLabel = getCustomBuiltinWorkerLabel(worker);
  return customLabel ? `${displayName} #${customLabel}` : displayName;
}

export function getWorkerDisplayIdentity(worker: WorkerInfo, workers: readonly WorkerInfo[], t: TFunction) {
  const displayName = formatWorkerTeamName(worker, t);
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
