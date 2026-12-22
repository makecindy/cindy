export const MACHINE_STATUS_CHANNEL = 'maker:machine:status';

export interface MachineStatus {
  capturedAt: string;
  cpu: {
    logicalCores: number;
    busyPercent: number | null;
    loadAverage1m: number | null;
  };
  memory: {
    totalBytes: number;
    availableBytes: number | null;
  };
  disk: { freeBytes: number; totalBytes: number } | null;
  idleSeconds: number | null;
  onBattery: boolean | null;
  runningTasks: number | null;
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function parseMachineStatus(value: unknown): MachineStatus | null {
  const root = record(value);
  const cpu = record(root?.cpu);
  const memory = record(root?.memory);
  const logicalCores = count(cpu?.logicalCores);
  const totalBytes = count(memory?.totalBytes);
  if (!root || typeof root.capturedAt !== 'string' || !logicalCores || !totalBytes) return null;
  const disk = record(root.disk);
  const freeBytes = count(disk?.freeBytes);
  const diskTotal = count(disk?.totalBytes);
  return {
    capturedAt: root.capturedAt,
    cpu: { logicalCores, busyPercent: count(cpu?.busyPercent), loadAverage1m: count(cpu?.loadAverage1m) },
    memory: { totalBytes, availableBytes: count(memory?.availableBytes) },
    disk: freeBytes !== null && diskTotal !== null ? { freeBytes, totalBytes: diskTotal } : null,
    idleSeconds: count(root.idleSeconds),
    onBattery: typeof root.onBattery === 'boolean' ? root.onBattery : null,
    runningTasks: count(root.runningTasks),
  };
}
