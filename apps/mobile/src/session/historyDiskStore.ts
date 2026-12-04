/** Disk retention has no total quota; explicit lifecycle cleanup still applies. */
export const HISTORY_DISK_BUDGET_BYTES = Infinity;
export const HISTORY_DISK_ITEM_BYTES = 8 * 1024 * 1024;

/** Conservative JSON/UTF-8 bound with early exit; never copies message bodies. */
export function historyValueBytes(value: unknown, limit: number, depth = 0): number {
  if (limit <= 0 || depth > 64) return Infinity;
  if (typeof value === 'string') return 2 + 6 * value.length;
  if (!value || typeof value !== 'object') return 32;
  let bytes = 16;
  const add = (child: unknown) => { bytes += historyValueBytes(child, limit - bytes, depth + 1) + 16; };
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
export interface HistoryDiskIO {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  files(): Promise<string[]>;
}
type Entry = { file: string; bytes: number; accessed: number };

export class HistoryDiskStore {
  private entries: Record<string, Entry> | null = null;
  private writtenDigests = new Map<string, Promise<string | null>>();
  private pendingWrites = new Map<string, Promise<boolean>>();
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  constructor(
    private io: HistoryDiskIO,
    private digest: (text: string) => Promise<string>,
    private budget = HISTORY_DISK_BUDGET_BYTES,
  ) {}
  private async tryDigest(text: string): Promise<string | null> {
    try { return await this.digest(text); }
    catch { return null; } // A missing digest disables dedup, not cache reads or writes.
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
  read(key: string, current: () => boolean): Promise<string | null> {
    const epoch = this.epoch;
    return this.run(async () => {
      await this.init();
      if (epoch !== this.epoch || !current()) return null;
      const entry = this.entries![key];
      if (!entry || entry.bytes > HISTORY_DISK_ITEM_BYTES) return null;
      const text = await this.io.read(entry.file);
      if (epoch !== this.epoch || !current()) return null;
      if (text === null) {
        delete this.entries![key];
        this.writtenDigests.delete(key);
        await this.persist();
      } else {
        // A body file is immutable. Only a subsequent write needs its digest;
        // do not delay cached history or hash the same file on every read.
        if (!this.writtenDigests.has(key)) this.writtenDigests.set(key, this.tryDigest(text));
        entry.accessed = Date.now();
        // With no eviction quota an access time has no durable meaning. Avoid
        // rewriting the full index on every conversation hydration.
        if (Number.isFinite(this.budget)) await this.persist();
      }
      return text;
    }).catch(() => null);
  }
  write(key: string, text: string, current: () => boolean): Promise<boolean> {
    if (text.length > HISTORY_DISK_ITEM_BYTES) return Promise.resolve(false);
    const epoch = this.epoch;
    const authorized = () => epoch === this.epoch && current();
    // UTF-8 bytes, rather than JS UTF-16 code units, own the disk budget.
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > Math.min(this.budget, HISTORY_DISK_ITEM_BYTES)) return Promise.resolve(false);
    // Hash outside the shared disk queue while keeping same-key writes in order.
    const previousWrite = this.pendingWrites.get(key);
    const result = (async () => {
      await previousWrite;
      if (!authorized()) return false;
      const digest = await this.tryDigest(text);
      if (!authorized()) return false;
      const cachedDigest = digest !== null ? this.writtenDigests.get(key) : undefined;
      const previousDigest = await cachedDigest;
      if (!authorized()) return false;
      return this.commitWrite(key, text, bytes, digest, cachedDigest, previousDigest, authorized);
    })().catch(() => false).finally(() => {
      if (this.pendingWrites.get(key) === result) this.pendingWrites.delete(key);
    });
    this.pendingWrites.set(key, result);
    return result;
  }
  private commitWrite(key: string, text: string, bytes: number, digest: string | null,
    cachedDigest: Promise<string | null> | undefined, previousDigest: string | null | undefined,
    authorized: () => boolean): Promise<boolean> {
    return this.run(async () => {
      await this.init();
      if (!authorized()) return false;
      const existing = this.entries![key];
      if (existing?.bytes === bytes && digest !== null && digest === previousDigest && this.writtenDigests.get(key) === cachedDigest) {
        existing.accessed = Date.now();
        return true;
      }
      const file = `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.json`;
      await this.io.write(file, text);
      if (!authorized()) { await this.io.remove(file); return false; }
      const previous = { ...this.entries! };
      const old = this.entries![key];
      this.entries![key] = { file, bytes, accessed: Date.now() };
      const discarded = old ? [old.file] : [];
      const evictedKeys: string[] = [];
      let total = Number.isFinite(this.budget)
        ? Object.values(this.entries!).reduce((sum, entry) => sum + entry.bytes, 0) : 0;
      for (const [candidate, entry] of Number.isFinite(this.budget)
        ? Object.entries(this.entries!).sort((a, b) => a[1].accessed - b[1].accessed) : []) {
        if (total <= this.budget) break;
        if (candidate === key) continue;
        delete this.entries![candidate]; total -= entry.bytes; discarded.push(entry.file); evictedKeys.push(candidate);
      }
      try { await this.persist(); }
      catch (error) { this.entries = previous; await this.io.remove(file); throw error; }
      this.writtenDigests.set(key, Promise.resolve(digest));
      for (const evicted of evictedKeys) this.writtenDigests.delete(evicted);
      for (const name of discarded) await this.io.remove(name);
      return authorized();
    });
  }
  clear(matches: (key: string) => boolean = () => true): Promise<void> {
    // Revoke queued work immediately, including reads already waiting on native IO.
    this.epoch++;
    this.pendingWrites.clear();
    return this.run(async () => {
      await this.init();
      for (const [key, entry] of Object.entries(this.entries!)) {
        if (!matches(key)) continue;
        // Keep failed deletions indexed so a subsequent clear retries them.
        await this.io.remove(entry.file);
        delete this.entries![key];
        this.writtenDigests.delete(key);
      }
      await this.persist();
    });
  }
}
