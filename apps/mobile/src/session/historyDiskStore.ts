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

/** Fast 128-bit content digest + length for deduplicating repeated identical disk writes. */
function contentDigest(text: string, bytes: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul((h3 << 5) - h3 + code, 0x27d4eb2f) >>> 0;
    h4 = Math.imul(h4 ^ ((code << 7) | (code >>> 9)), 0x165667b1) >>> 0;
  }
  return `${bytes}:${text.length}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}:${h4.toString(16)}`;
}

export class HistoryDiskStore {
  private entries: Record<string, Entry> | null = null;
  private writtenDigests = new Map<string, string>();
  private pendingClearPredicates: Array<(key: string) => boolean> = [];
  private tail: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  constructor(private io: HistoryDiskIO, private budget = HISTORY_DISK_BUDGET_BYTES) {}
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
  /** Index-only membership check without reading or parsing the message body file. */
  has(key: string, current: () => boolean): Promise<boolean> {
    const epoch = this.epoch;
    return this.run(async () => {
      await this.init();
      if (epoch !== this.epoch || !current()) return false;
      const entry = this.entries![key];
      return Boolean(entry && entry.bytes <= HISTORY_DISK_ITEM_BYTES);
    }).catch(() => false);
  }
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
        this.writtenDigests.set(key, contentDigest(text, entry.bytes));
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
    // UTF-8 bytes, rather than JS UTF-16 code units, own the disk budget.
    const bytes = new TextEncoder().encode(text).byteLength;
    const digest = contentDigest(text, bytes);
    return this.run(async () => {
      await this.init();
      if (epoch !== this.epoch || !current() || bytes > Math.min(this.budget, HISTORY_DISK_ITEM_BYTES)) return false;
      const existing = this.entries![key];
      if (existing && this.writtenDigests.get(key) === digest) {
        existing.accessed = Date.now();
        return true;
      }
      const file = `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.json`;
      await this.io.write(file, text);
      if (epoch !== this.epoch || !current()) { await this.io.remove(file); return false; }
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
      this.writtenDigests.set(key, digest);
      for (const evicted of evictedKeys) this.writtenDigests.delete(evicted);
      for (const name of discarded) await this.io.remove(name);
      return epoch === this.epoch && current();
    }).catch(() => false);
  }
  clear(matches: (key: string) => boolean = () => true): Promise<void> {
    // Revoke queued work immediately, including reads already waiting on native IO.
    this.epoch++;
    this.pendingClearPredicates.push(matches);
    return this.run(async () => {
      try {
        await this.init();
        for (const [key, entry] of Object.entries(this.entries!)) {
          if (!matches(key)) continue;
          // Keep failed deletions indexed so a subsequent clear retries them.
          await this.io.remove(entry.file);
          delete this.entries![key];
          this.writtenDigests.delete(key);
        }
        await this.persist();
      } finally {
        const index = this.pendingClearPredicates.indexOf(matches);
        if (index >= 0) this.pendingClearPredicates.splice(index, 1);
      }
    });
  }
}
