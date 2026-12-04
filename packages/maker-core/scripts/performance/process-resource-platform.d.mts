export interface ProcessCounterRow {
  pid: number; receipt: string; createdAt: string | null; cpuSeconds: number | null;
  workingSetBytes: number | null; peakWorkingSetBytes: number | null; privateBytes: number | null;
  fieldStatus: Record<string, { available: boolean; reason: string | null }>;
  identityResolution?: string;
}
export function readProcessCounters(pids: number[], options?: Record<string, unknown>): Promise<ProcessCounterRow[]>;
export function cpuInterval(current: Partial<ProcessCounterRow>, previous: Partial<ProcessCounterRow> | undefined,
  atMs: number, previousAtMs: number | undefined): { cpuPercentOneCore: number | null; cpuIntervalSeconds: number | null; reason: string | null };
