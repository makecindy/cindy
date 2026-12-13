import { createWorkerLabel } from '@cindy/maker-shared/orca-team';
import type { TFunction } from 'i18next';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';

export { createWorkerLabel, shouldShowWorkerLabel } from '@cindy/maker-shared/orca-team';

type WorkerName = Pick<WorkerInfo, 'role' | 'label' | 'bot'>;

export function formatWorkerTeamName(worker: WorkerName, t: TFunction): string {
  if (worker.bot?.name) return worker.bot.name;
  const role = BUILTIN_WORKER_ROLES.includes(worker.role)
    ? t(`orca.createWorker.templates.${worker.role}.name`)
    : worker.role;
  const prefix = `${createWorkerLabel(worker.role, [])}-`;
  const serial = worker.label?.startsWith(prefix) ? worker.label.slice(prefix.length) : '';
  return /^\d+$/.test(serial) ? `${role} ${serial}` : role;
}

export function getWorkerDisplayName(worker: WorkerName, t: TFunction): string {
  return BUILTIN_WORKER_ROLES.includes(worker.role)
    ? formatWorkerTeamName(worker, t)
    : worker.bot?.name ?? worker.role;
}
