export interface PaletteScanStamp {
  generation: number;
  seq: number;
  startedAt: number;
}

export interface PaletteDiscoveryReuse<T> {
  read(key: string): T | undefined;
  generation(): PaletteScanStamp;
  write(key: string, value: T, stamp: PaletteScanStamp, limits?: { ttlMs?: number }): void;
  clear(): void;
}

export function createPaletteDiscoveryReuse<T>(
  options: {
    ttlMs: number;
    maxEntries?: number;
    now?: () => number;
    scope?: () => string;
  },
): PaletteDiscoveryReuse<T> {
  const maxEntries = options.maxEntries ?? 16;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { at: number; seq: number; value: T; ttlMs?: number }>();
  const scopedKey = (key: string) => (options.scope ? `${options.scope()}\u0000${key}` : key);
  let generation = 0;
  let seq = 0;
  return {
    read(key) {
      const scoped = scopedKey(key);
      const entry = entries.get(scoped);
      if (!entry) return undefined;
      if (now() - entry.at >= (entry.ttlMs ?? options.ttlMs)) {
        entries.delete(scoped);
        return undefined;
      }
      entries.delete(scoped);
      entries.set(scoped, entry);
      return entry.value;
    },
    generation: () => ({ generation, seq: ++seq, startedAt: now() }),
    write(key, value, stamp, limits) {
      if (stamp.generation !== generation) return;
      const scoped = scopedKey(key);
      const current = entries.get(scoped);
      if (current && stamp.seq < current.seq) return;
      entries.delete(scoped);
      entries.set(scoped, {
        at: stamp.startedAt,
        seq: stamp.seq,
        value,
        ttlMs: limits?.ttlMs === undefined ? undefined : Math.min(limits.ttlMs, options.ttlMs),
      });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    clear() {
      entries.clear();
      generation += 1;
    },
  };
}
