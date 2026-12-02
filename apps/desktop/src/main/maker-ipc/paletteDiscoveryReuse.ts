/**
 * Short reuse window for the `/` command palette's Skill listing.
 *
 * One palette load reaches `maker:list-agent-skills` from several places (mount,
 * context switch, the open itself), and each miss starts an isolated discovery
 * process and rescans every Skill root. Every change Cindy knows about — SkillHub
 * activation, Pi package install/update, the Pi runtime catalog retry, a Ghost
 * install/toggle — asks for `forceReload`, which clears the snapshot for every
 * context. Only an edit made outside Cindy can be up to one window stale.
 */

/**
 * Identity of one scan, taken before it starts. Treat it as opaque and hand it
 * back to `write` when the scan finishes.
 */
export interface PaletteScanStamp {
  /** Generation the scan started under; a `clear()` moves it on, so a scan that
   * began before the clear can no longer publish its pre-change result. */
  generation: number;
  /** Monotonic start order across every scan this store has stamped; never
   * resets, so inside one generation an earlier-started scan can be told from a
   * later one even though no `clear()` separates them. */
  seq: number;
  /** When the scan began. The entry's TTL counts from here — the data was read
   * during the scan, so counting from completion would overstate its freshness. */
  startedAt: number;
}

export interface PaletteDiscoveryReuse<T> {
  read(key: string): T | undefined;
  /** Stamp a scan is about to start with. One stamp per scan; concurrent scans
   * each take their own. */
  generation(): PaletteScanStamp;
  /**
   * `limits.ttlMs` sets this entry's own window; it never extends past the store
   * default — a write whose data carries its own expiry (a warm cache it merged
   * from) may only be kept shorter.
   */
  /**
   * Publish a finished scan's listing. Rejected when the scan started before a
   * `clear()`, or — inside the same generation — before the scan whose result is
   * already stored for this key: the later-started scan read newer data, and the
   * earlier one finishing last must not overwrite it and restart the window.
   */
  write(key: string, value: T, stamp: PaletteScanStamp, limits?: { ttlMs?: number }): void;
  clear(): void;
}

export function createPaletteDiscoveryReuse<T>(
  options: {
    ttlMs: number;
    maxEntries?: number;
    now?: () => number;
    /** Data owner the entries belong to; another owner must never read them. */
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
      // Touch so eviction follows the entry a session keeps coming back to.
      entries.delete(scoped);
      entries.set(scoped, entry);
      return entry.value;
    },
    generation: () => ({ generation, seq: ++seq, startedAt: now() }),
    write(key, value, stamp, limits) {
      if (stamp.generation !== generation) return;
      const scoped = scopedKey(key);
      const current = entries.get(scoped);
      // A scan that started earlier than the stored one read older data — its
      // finishing later (a slow scan, a runner that stalled) must not overwrite
      // the newer roster or restart the reuse window from its completion.
      if (current && stamp.seq < current.seq) return;
      // Re-insert so the eviction order follows the most recent use.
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
