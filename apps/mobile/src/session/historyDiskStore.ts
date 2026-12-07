/** Default total quota for disposable cache stores; persistent document stores pass a finite LRU cap. */
export const HISTORY_DISK_BUDGET_BYTES = Infinity;
/** Finite LRU quota for `Paths.document/history-views-v1` (512 MiB covers ~30 days of task histories without growing unboundedly). */
export const HISTORY_DISK_DOCUMENT_BUDGET_BYTES = 512 * 1024 * 1024;
export const HISTORY_DISK_ITEM_BYTES = 8 * 1024 * 1024;
/** Avoid rewriting index.json on rapid repeated opens while keeping LRU ordering accurate. */
const INDEX_ACCESS_FLUSH_INTERVAL_MS = 5 * 60_000;

/** Exact UTF-8 + JSON-escape upper bound for one string, with early exit and no copying. */
function stringJsonBytes(value: string, limit: number): number {
  let bytes = 2;
  if (value.length + bytes > limit) return Infinity;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x2028 || code === 0x2029) {
      bytes += 6;
    } else if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > limit) return Infinity;
  }
  return bytes;
}

function measureHistoryValueBytes(value: unknown, limit: number, exact: boolean, depth = 0): number {
  if (limit <= 0 || depth > 64) return Infinity;
  if (typeof value === 'string') {
    if (!exact) {
      const fast = 2 + 6 * value.length;
      return fast > limit ? Infinity : fast;
    }
    return stringJsonBytes(value, limit);
  }
  if (!value || typeof value !== 'object') return 32;
  let bytes = 16;
  const add = (child: unknown) => { bytes += measureHistoryValueBytes(child, limit - bytes, exact, depth + 1) + 16; };
  if (value instanceof Map) {
    for (const [key, child] of value) { add(key); add(child); if (bytes > limit) return Infinity; }
  } else if (value instanceof Set || Array.isArray(value)) {
    for (const child of value) { add(child); if (bytes > limit) return Infinity; }
  } else {
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      add(key); add((value as Record<string, unknown>)[key]);
      if (bytes > limit) return Infinity;
    }
  }
  return bytes;
}

/**
 * Tight JSON/UTF-8 upper bound with early exit; never copies message bodies.
 * Fast-paths ordinary snapshots with O(1)-per-string worst-case math, falling back to a
 * character-level UTF-8 scan only when the conservative bound exceeds `limit`.
 */
export function historyValueBytes(value: unknown, limit: number, depth = 0): number {
  const fast = measureHistoryValueBytes(value, limit, false, depth);
  if (fast <= limit) return fast;
  return measureHistoryValueBytes(value, limit, true, depth);
}

/**
 * Exact JSON/UTF-8 byte upper bound with early exit (never returns the 6x fast-path estimate).
 * Used when accumulating individual item sizes during oversized-snapshot tail trimming so ASCII
 * and CJK items fill the full 8 MiB ceiling instead of stopping at ~1.3–4 MiB.
 */
export function historyExactValueBytes(value: unknown, limit: number, depth = 0): number {
  return measureHistoryValueBytes(value, limit, true, depth);
}
export interface HistoryDiskIO {
  read(name: string): Promise<string | null>;
  promoteLegacy?(name: string, text: string, getIndex: () => string | null): Promise<void>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  files(): Promise<string[]>;
}
type Entry = { file: string; bytes: number; accessed: number };

export class HistoryDiskStore {
  private entries: Record<string, Entry> | null = null;
  private writtenDigests = new Map<string, Promise<string | null>>();
  private pendingWrites = new Map<string, Promise<string | null>>();
  private pendingClearPredicates: Array<(key: string) => boolean> = [];
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private keyEpochs = new Map<string, number>();
  private activeKeys = new Map<string, number>();
  constructor(
    private io: HistoryDiskIO,
    private digest: (text: string) => Promise<string>,
    private budget = HISTORY_DISK_BUDGET_BYTES,
  ) {}
  private async tryDigest(text: string): Promise<string | null> {
    try { return await this.digest(text); }
    catch { return null; } // A missing digest disables dedup, not cache reads or writes.
  }
  private enterKey(key: string): { epoch: number; keyEpoch: number; isCurrent: () => boolean; leave: () => void } {
    const epoch = this.epoch;
    const keyEpoch = this.keyEpochs.get(key) ?? 0;
    this.activeKeys.set(key, (this.activeKeys.get(key) ?? 0) + 1);
    let left = false;
    return {
      epoch,
      keyEpoch,
      isCurrent: () => epoch === this.epoch && (this.keyEpochs.get(key) ?? 0) === keyEpoch,
      leave: () => {
        if (left) return;
        left = true;
        const remaining = (this.activeKeys.get(key) ?? 1) - 1;
        if (remaining > 0) {
          this.activeKeys.set(key, remaining);
        } else {
          this.activeKeys.delete(key);
          this.keyEpochs.delete(key);
        }
      },
    };
  }
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    // A failed remove/index write may leave orphaned files. Reconcile against disk before
    // the next operation instead of letting repeated IO failures escape quota accounting.
    this.tail = result.catch(() => {
      this.entries = null;
      this.writtenDigests.clear();
    });
    return result;
  }
  private runAfterPendingWrite<T>(key: string, operation: () => Promise<T>): Promise<T> {
    // Wait outside the disk queue: the pending write still needs that queue to commit,
    // and reads of other keys must not wait for this snapshot's digest.
    const pending = this.pendingWrites.get(key);
    return pending ? pending.then(() => this.run(operation)) : this.run(operation);
  }
  private async init(): Promise<void> {
    if (this.entries) return;
    let parsed: unknown;
    try { parsed = JSON.parse(await this.io.read('index.json') ?? '{}'); } catch { parsed = {}; }
    const files = new Set(await this.io.files());
    this.entries = Object.create(null) as Record<string, Entry>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        const e = value as Entry;
        if (e && /^view-[a-z0-9-]+\.json$/.test(e.file) && files.has(e.file)
          && Number.isFinite(e.bytes) && e.bytes > 0 && Number.isFinite(e.accessed)) this.entries[key] = e;
      }
    }
    const owned = new Set(Object.values(this.entries).map(e => e.file));
    for (const file of files) {
      if (file !== 'index.json' && !owned.has(file)) await this.io.remove(file);
    }
  }
  private persist(): Promise<void> { return this.io.write('index.json', JSON.stringify(this.entries)); }
  warm(): Promise<void> {
    return this.run(() => this.init()).catch(() => undefined);
  }
  /** Synchronous index lookup once initialized; returns null before index.json has loaded. */
  peek(key: string): boolean | null {
    if (this.pendingClearPredicates.some(matches => matches(key))) return false;
    if (!this.entries) return null;
    const entry = this.entries[key];
    return Boolean(entry && entry.bytes <= HISTORY_DISK_ITEM_BYTES);
  }
  isResident(key: string, file: string): boolean {
    return this.entries?.[key]?.file === file && this.peek(key) === true;
  }
  /** Index-only membership check without reading or parsing the message body file. */
  has(key: string, current: () => boolean): Promise<boolean> {
    const guard = this.enterKey(key);
    return this.runAfterPendingWrite(key, async () => {
      await this.init();
      if (!guard.isCurrent() || !current()) return false;
      const entry = this.entries![key];
      return Boolean(entry && entry.bytes <= HISTORY_DISK_ITEM_BYTES);
    }).catch(() => false).finally(guard.leave);
  }
  private scheduleReadMaintenance(key: string, file: string, text: string, persistAccess: boolean): void {
    if (!this.io.promoteLegacy && !persistAccess) return;
    const guard = this.enterKey(key);
    // Run serialized after read() resolves so cold-open paint never waits on index.json IO
    // and an index write failure never turns a valid disk hit into a cache miss.
    void this.run(async () => {
      if (!guard.isCurrent() || !this.entries) return;
      const current = this.entries[key];
      if (!current || current.file !== file) return;
      try {
        await this.io.promoteLegacy?.(file, text, () => guard.isCurrent() ? JSON.stringify(this.entries) : null);
      } catch { /* Keep the cache copy readable if promotion fails. */ }
      if (persistAccess && guard.isCurrent()) await this.persist();
    }).catch(() => undefined).finally(guard.leave);
  }
  read(key: string, current: () => boolean): Promise<string | null> {
    const guard = this.enterKey(key);
    return this.runAfterPendingWrite(key, async () => {
      await this.init();
      if (!guard.isCurrent() || !current()) return null;
      const entry = this.entries![key];
      if (!entry || entry.bytes > HISTORY_DISK_ITEM_BYTES) return null;
      const text = await this.io.read(entry.file);
      if (!guard.isCurrent() || !current()) return null;
      if (text === null) {
        delete this.entries![key];
        this.writtenDigests.delete(key);
        await this.persist();
      } else {
        // The body file is immutable. Only later deduplication needs its digest;
        // do not make opening the conversation wait or hash it on every read.
        if (!this.writtenDigests.has(key)) this.writtenDigests.set(key, this.tryDigest(text));
        const now = Date.now();
        const staleAccess = now - entry.accessed >= INDEX_ACCESS_FLUSH_INTERVAL_MS;
        entry.accessed = now;
        // With no eviction quota an access time has no durable meaning; with a finite quota,
        // throttle and defer access-time index rewrites off the cold-open read path.
        this.scheduleReadMaintenance(key, entry.file, text, Number.isFinite(this.budget) && staleAccess);
      }
      return text;
    }).catch(() => null).finally(guard.leave);
  }
  write(key: string, text: string, current: () => boolean): Promise<boolean> {
    return this.writeWithFile(key, text, current).then(file => file !== null);
  }
  writeWithFile(key: string, text: string, current: () => boolean): Promise<string | null> {
    if (text.length > HISTORY_DISK_ITEM_BYTES) return Promise.resolve(null);
    // UTF-8 bytes, rather than JS UTF-16 code units, own the disk budget.
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > Math.min(this.budget, HISTORY_DISK_ITEM_BYTES)) return Promise.resolve(null);
    const guard = this.enterKey(key);
    const authorized = () => guard.isCurrent() && current();
    // Keep same-key writes ordered without blocking unrelated disk work on hashing.
    const previousWrite = this.pendingWrites.get(key);
    const result = (async () => {
      await previousWrite;
      if (!authorized()) return null;
      const digest = await this.tryDigest(text);
      if (!authorized()) return null;
      const cachedDigest = digest === null ? undefined : this.writtenDigests.get(key);
      const previousDigest = await cachedDigest;
      if (!authorized()) return null;
      return this.commitWrite(key, text, bytes, digest, cachedDigest, previousDigest, authorized);
    })().catch(() => null).finally(() => {
      guard.leave();
      if (this.pendingWrites.get(key) === result) this.pendingWrites.delete(key);
    });
    this.pendingWrites.set(key, result);
    return result;
  }
  private commitWrite(key: string, text: string, bytes: number, digest: string | null,
    cachedDigest: Promise<string | null> | undefined, previousDigest: string | null | undefined,
    authorized: () => boolean): Promise<string | null> {
    return this.run(async () => {
      await this.init();
      if (!authorized()) return null;
      const existing = this.entries![key];
      if (existing?.bytes === bytes && digest !== null && digest === previousDigest
        && this.writtenDigests.get(key) === cachedDigest) {
        existing.accessed = Date.now();
        this.scheduleReadMaintenance(key, existing.file, text, false);
        return existing.file;
      }
      const file = `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.json`;
      await this.io.write(file, text);
      if (!authorized()) { await this.io.remove(file); return null; }
      const previous = { ...this.entries! };
      const old = this.entries![key];
      this.entries![key] = { file, bytes, accessed: Date.now() };
      const discarded = old ? [old.file] : [];
      const evictedKeys: string[] = [];
      let total = Number.isFinite(this.budget)
        ? Object.values(this.entries!).reduce((sum, entry) => sum + entry.bytes, 0) : 0;
      if (Number.isFinite(this.budget) && total > this.budget) {
        for (const [candidate, entry] of Object.entries(this.entries!).sort((a, b) => a[1].accessed - b[1].accessed)) {
          if (total <= this.budget) break;
          if (candidate === key) continue;
          delete this.entries![candidate]; total -= entry.bytes; discarded.push(entry.file); evictedKeys.push(candidate);
        }
      }
      try { await this.persist(); }
      catch (error) { this.entries = previous; await this.io.remove(file); throw error; }
      this.writtenDigests.set(key, Promise.resolve(digest));
      for (const evicted of evictedKeys) this.writtenDigests.delete(evicted);
      for (const name of discarded) await this.io.remove(name);
      return authorized() ? file : null;
    });
  }
  clear(matches?: (key: string) => boolean): Promise<void> {
    // Revoke queued work immediately, including reads/writes/has already waiting on native IO.
    // Global clears bump the store-wide epoch; scoped clears only fence matching in-flight keys
    // so clearing one task never cancels an unrelated task's concurrent read or write.
    const predicate = matches ?? (() => true);
    if (!matches) {
      this.epoch++;
      this.keyEpochs.clear();
      this.pendingWrites.clear();
    } else {
      for (const key of this.activeKeys.keys()) {
        if (matches(key)) {
          this.keyEpochs.set(key, (this.keyEpochs.get(key) ?? 0) + 1);
          this.pendingWrites.delete(key);
        }
      }
    }
    this.pendingClearPredicates.push(predicate);
    return this.run(async () => {
      try {
        await this.init();
        for (const [key, entry] of Object.entries(this.entries!)) {
          if (!predicate(key)) continue;
          // Keep failed deletions indexed so a subsequent clear retries them.
          await this.io.remove(entry.file);
          delete this.entries![key];
          this.writtenDigests.delete(key);
        }
        await this.persist();
      } finally {
        const index = this.pendingClearPredicates.indexOf(predicate);
        if (index >= 0) this.pendingClearPredicates.splice(index, 1);
      }
    });
  }
}
