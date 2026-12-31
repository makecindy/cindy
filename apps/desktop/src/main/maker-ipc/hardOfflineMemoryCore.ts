export const HARD_OFFLINE_MEMORY_WINDOW_MS = 120_000;

export interface HardOfflineMemoryPorts {
  now(): number;
  systemOnline?(): boolean;
}

export interface HardOfflineMemory {
  noteHardOffline(): void;
  noteOutboundOnline(): void;
  isLocallyOffline(): boolean;
}

export function createHardOfflineMemory(ports: HardOfflineMemoryPorts): HardOfflineMemory {
  let lastHardOfflineAt = 0;
  let lastOutboundOnlineAt = 0;
  return {
    noteHardOffline(): void {
      lastHardOfflineAt = ports.now();
    },
    noteOutboundOnline(): void {
      lastOutboundOnlineAt = ports.now();
    },
    isLocallyOffline(): boolean {
      if (ports.systemOnline?.() === false) return true;
      return lastHardOfflineAt > lastOutboundOnlineAt && ports.now() - lastHardOfflineAt < HARD_OFFLINE_MEMORY_WINDOW_MS;
    },
  };
}
