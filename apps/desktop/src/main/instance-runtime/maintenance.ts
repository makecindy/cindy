export interface InstanceMaintenanceGate {
  admit(kind: 'remote-input'): void;
  run<T>(kind: 'remote-input', work: () => Promise<T>): Promise<T>;
}

let gate: InstanceMaintenanceGate | null = null;

export function connectInstanceMaintenance(value: InstanceMaintenanceGate): void { gate = value; }

export function admitRemoteChange(): void { gate?.admit('remote-input'); }
export function runRemoteChange<T>(work: () => Promise<T>): Promise<T> {
  return gate ? gate.run('remote-input', work) : work();
}

export const MAINTENANCE_RETRY = 'CLOUD_MAINTENANCE_RETRY';

export async function runReportedRemoteChange<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await runRemoteChange(work);
  } catch (error) {
    if (isMaintenanceRetry(error)) throw new Error(`[${MAINTENANCE_RETRY}] maintenance is in progress; try again shortly`);
    throw error;
  }
}
export function isMaintenanceRetry(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === MAINTENANCE_RETRY;
}
