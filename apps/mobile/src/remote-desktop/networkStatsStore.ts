import { useMemo, useSyncExternalStore } from "react";
import type { DesktopNetworkStats } from "./networkStats";

export type NetworkStatsStore = {
  getNetworkStats(): DesktopNetworkStats | null;
  subscribeNetworkStats(listener: () => void): () => void;
  setNetworkStats(next: DesktopNetworkStats | null): void;
};

const nothing = () => null;

function sameReadings(previous: DesktopNetworkStats, next: DesktopNetworkStats): boolean {
  const previousQuality = previous.videoQuality;
  const nextQuality = next.videoQuality;
  return (
    previous.transport === next.transport &&
    previous.bytesPerSecond === next.bytesPerSecond &&
    previous.latencyMs === next.latencyMs &&
    (previousQuality === nextQuality ||
      (previousQuality !== null &&
        nextQuality !== null &&
        previousQuality.decodedFps === nextQuality.decodedFps &&
        previousQuality.packetLossPercent === nextQuality.packetLossPercent))
  );
}

export function createNetworkStatsStore(): NetworkStatsStore {
  let stats: DesktopNetworkStats | null = null;
  const listeners = new Set<() => void>();
  return {
    getNetworkStats: () => stats,
    subscribeNetworkStats: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setNetworkStats: (next) => {
      const previous = stats;
      if (previous === next) return;
      if (previous && next && sameReadings(previous, next)) {
        previous.at = next.at;
        return;
      }
      stats = next;
      for (const listener of listeners) {
        try {
          listener();
        } catch {}
      }
    },
  };
}

export function useNetworkStats(
  store: NetworkStatsStore,
  enabled: boolean,
): DesktopNetworkStats | null {
  return useSyncExternalStore<DesktopNetworkStats | null>(
    store.subscribeNetworkStats,
    enabled ? store.getNetworkStats : nothing,
    enabled ? store.getNetworkStats : nothing,
  );
}

export function useNetworkHasVideoQuality(store: NetworkStatsStore): boolean {
  const select = useMemo(() => {
    const get = store.getNetworkStats;
    return () => Boolean(get()?.videoQuality);
  }, [store]);
  return useSyncExternalStore(store.subscribeNetworkStats, select, select);
}

export function useNetworkLatency(store: NetworkStatsStore, enabled: boolean): number | null {
  const select = useMemo(() => {
    const get = store.getNetworkStats;
    return () => {
      const latencyMs = get()?.latencyMs;
      return typeof latencyMs === "number" ? Math.round(latencyMs) : null;
    };
  }, [store]);
  return useSyncExternalStore<number | null>(
    store.subscribeNetworkStats,
    enabled ? select : nothing,
    enabled ? select : nothing,
  );
}
