export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';

export const ACTIVE_WORKER_STATUSES = [
  'idle',
  'running',
  'done',
  'error',
] as const satisfies readonly OrcaWorkerStatus[];

export function isRunningWorkerStatus(status: OrcaWorkerStatus): boolean {
  return status === 'running';
}

export function isActiveWorkerStatus(status: OrcaWorkerStatus): boolean {
  return (ACTIVE_WORKER_STATUSES as readonly OrcaWorkerStatus[]).includes(status);
}
