export interface MemoryStatus {
  enabled: boolean;
  source: 'agent-default' | 'host-runtime' | 'user-config';
  stats?: MemoryStats;
}

export interface MemoryStats {
  entryCount?: number;
  sizeBytes?: number;
  storagePath?: string;
}

export interface MemorySetResult {
  effective: 'immediate' | 'next-session';
}

export interface MemoryResetResult {
  removedEntries?: number;
  removedBytes?: number;
}
