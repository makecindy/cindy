export interface PaletteDiscoveryReuse<T> {
  read(key: string): T | undefined;
  generation(): number;
  write(key: string, value: T, generation: number, limits?: { ttlMs?: number }): void;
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
  const entries = new Map<string, { at: number; value: T; ttlMs?: number }>();
  const scopedKey = (key: string) => (options.scope ? `${options.scope()}\u0000${key}` : key);
  let generation = 0;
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
    generation: () => generation,
    write(key, value, stamped, limits) {
      if (stamped !== generation) return;
      const scoped = scopedKey(key);
      entries.delete(scoped);
      entries.set(scoped, {
        at: now(),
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
