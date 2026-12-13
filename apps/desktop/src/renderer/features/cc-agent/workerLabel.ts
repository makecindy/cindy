import { createWorkerLabel } from '@cindy/maker-shared/orca-team';
import type { TFunction } from 'i18next';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export { createWorkerLabel, shouldShowWorkerLabel } from '@cindy/maker-shared/orca-team';

type WorkerName = Pick<WorkerInfo, 'role' | 'label' | 'bot'>;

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
  const role = BUILTIN_WORKER_ROLES.includes(worker.role)
    ? t(`orca.createWorker.templates.${worker.role}.name`)
    : worker.role;
  const serial = workerLabelSerial(createWorkerLabel(worker.role, []), worker.label);
  return serial ? `${role} ${serial}` : role;
}

export function getWorkerDisplayName(worker: WorkerName, t: TFunction): string {
  return BUILTIN_WORKER_ROLES.includes(worker.role)
    ? formatWorkerTeamName(worker, t)
    : worker.bot?.name ?? worker.role;
}

export function getWorkerDisplayNameWithCustomLabel(worker: WorkerName, t: TFunction): string {
  const displayName = getWorkerDisplayName(worker, t);
  const customLabel = getCustomBuiltinWorkerLabel(worker);
  return customLabel ? `${displayName} #${customLabel}` : displayName;
}
