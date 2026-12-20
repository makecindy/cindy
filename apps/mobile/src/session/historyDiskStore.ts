import { observeHistoryPending } from '../debug/androidCrashWork';
import { utf8ByteLength } from './utf8ByteLength';

export const HISTORY_DISK_BUDGET_BYTES = Infinity;
export const HISTORY_DISK_DOCUMENT_BUDGET_BYTES = 512 * 1024 * 1024;
export const HISTORY_DISK_ITEM_BYTES = 8 * 1024 * 1024;
const INDEX_ACCESS_FLUSH_INTERVAL_MS = 5 * 60_000;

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

function measureHistoryValueBytes(value: unknown, limit: number, mode: 'upper' | 'exact' | 'heap', depth = 0): number {
  if (limit <= 0 || depth > 64) return Infinity;
  if (typeof value === 'string') {
    if (mode !== 'exact') {
      const fast = mode === 'heap' ? 24 + 2 * value.length : 2 + 6 * value.length;
      return fast > limit ? Infinity : fast;
    }
    return stringJsonBytes(value, limit);
  }
  if (!value || typeof value !== 'object') return 32;
  let bytes = 16;
  const add = (child: unknown) => { bytes += measureHistoryValueBytes(child, limit - bytes, mode, depth + 1) + 16; };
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

export function estimateHistoryHeapBytes(value: unknown, limit: number): number {
  return measureHistoryValueBytes(value, limit, 'heap');
}

export function historyUpperBoundBytes(value: unknown, limit: number, depth = 0): number {
  return measureHistoryValueBytes(value, limit, 'upper', depth);
}

export function historyValueBytes(value: unknown, limit: number, depth = 0): number {
  const fast = historyUpperBoundBytes(value, limit, depth);
  if (fast <= limit) return fast;
  return measureHistoryValueBytes(value, limit, 'exact', depth);
}

export function historyExactValueBytes(value: unknown, limit: number, depth = 0): number {
  return measureHistoryValueBytes(value, limit, 'exact', depth);
}
export interface HistoryDiskIO {
  read(name: string): Promise<string | null>;
  promoteLegacy?(name: string, text: string, getIndex: () => string | null): Promise<void>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  files(): Promise<string[]>;
}
type Entry = { file: string; bytes: number; accessed: number };

function hashCharRange(
  text: string,
  start: number,
  end: number,
  step: number,
  state: [number, number, number, number],
): void {
  let [h1, h2, h3, h4] = state;
  for (let i = start; i < end; i += step) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
    h3 = Math.imul(((h3 << 5) - h3 + code) | 0, 0x27d4eb2f);
    h4 = Math.imul(h4 ^ ((code << 7) | (code >>> 9)), 0x165667b1);
  }
  state[0] = h1;
  state[1] = h2;
  state[2] = h3;
  state[3] = h4;
}

function contentDigest(text: string, bytes: number): string {
  const len = text.length;
  const state: [number, number, number, number] = [
    0x811c9dc5 | 0,
    0x9e3779b1 | 0,
    0x85ebca77 | 0,
    0xc2b2ae3d | 0,
  ];
  hashCharRange(text, 0, len, 1, state);
  return `${bytes}:${len}:${(state[0] >>> 0).toString(16)}:${(state[1] >>> 0).toString(16)}:${(state[2] >>> 0).toString(16)}:${(state[3] >>> 0).toString(16)}`;
}

function measureUtf8Bytes(text: string): number {
  let extra = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) {
      if (code < 0x800) {
        extra += 1;
      } else if ((code & 0xfc00) !== 0xdc00 || i === 0 || (text.charCodeAt(i - 1) & 0xfc00) !== 0xd800) {
        extra += 2;
      }
    }
  }
  return len + extra;
}

export function measureAndDigestUtf8(text: string): { bytes: number; digest: string } {
  const bytes = measureUtf8Bytes(text);
  return { bytes, digest: contentDigest(text, bytes) };
}

export class HistoryDiskStore {
  private entries: Record<string, Entry> | null = null;
  private writtenDigests = new Map<string, Promise<string | null>>();
  private pendingWrites = new Map<string, Promise<string | null>>();
  private pendingReads = new Map<string, Promise<unknown>>();
  private reading = new WeakSet<Entry>();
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
    catch { return null; }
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
    this.tail = result.catch(() => {
      this.entries = null;
      this.writtenDigests.clear();
    });
    return result;
  }
  private runRead<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const prior = Promise.all([this.pendingWrites.get(key), this.pendingReads.get(key)]);
    const start = () => (this.entries ? operation() : this.run(() => this.init()).then(operation));
    const result = prior.then(start);
    const settled: Promise<unknown> = result.catch(() => undefined);
    this.pendingReads.set(key, settled);
    void settled.finally(() => {
      if (this.pendingReads.get(key) === settled) this.pendingReads.delete(key);
    });
    return result;
  }
  private async init(mode: 'load' | 'clear-matching' | 'clear-all' = 'load'): Promise<void> {
    if (this.entries) return;
    let text: string | null = null;
    if (mode !== 'clear-all') {
      try { text = await this.io.read('index.json'); }
      catch (error) {
        if (mode !== 'clear-matching') throw error;
        text = await this.io.read('index.json');
      }
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text ?? '{}'); } catch { parsed = {}; }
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
  private pendingClearMatches(key: string): boolean {
    return this.pendingClearPredicates.some(matches => matches(key));
  }
  peek(key: string): boolean | null {
    if (this.pendingClearMatches(key)) return false;
    if (!this.entries) return null;
    const entry = this.entries[key];
    return Boolean(entry && entry.bytes <= HISTORY_DISK_ITEM_BYTES);
  }
  isResident(key: string, file: string): boolean {
    return this.entries?.[key]?.file === file && this.peek(key) === true;
  }
  has(key: string, current: () => boolean): Promise<boolean> {
    const guard = this.enterKey(key);
    return this.runRead(key, async () => {
      await this.init();
      if (!guard.isCurrent() || !current() || this.pendingClearMatches(key)) return false;
      const entry = this.entries![key];
      return Boolean(entry && entry.bytes <= HISTORY_DISK_ITEM_BYTES);
    }).catch(() => false).finally(guard.leave);
  }
  private scheduleReadMaintenance(key: string, file: string, text: string, persistAccess: boolean): void {
    if (!this.io.promoteLegacy && !persistAccess) return;
    const guard = this.enterKey(key);
    void this.run(async () => {
      if (!guard.isCurrent() || !this.entries) return;
      const current = this.entries[key];
      if (!current || current.file !== file) return;
      try {
        await this.io.promoteLegacy?.(file, text, () => guard.isCurrent() ? JSON.stringify(this.entries) : null);
      } catch { }
      if (persistAccess && guard.isCurrent()) await this.persist();
    }).catch(() => undefined).finally(guard.leave);
  }
  read(key: string, current: () => boolean): Promise<string | null> {
    const guard = this.enterKey(key);
    return this.runRead(key, async () => {
      await this.init();
      if (!guard.isCurrent() || !current() || this.pendingClearMatches(key)) return null;
      const entry = this.entries![key];
      if (!entry || entry.bytes > HISTORY_DISK_ITEM_BYTES) return null;
      this.reading.add(entry);
      try {
        let text: string | null | undefined;
        try { text = await this.io.read(entry.file); }
        catch { text = undefined; }
        if (!guard.isCurrent() || !current() || this.pendingClearMatches(key)) return null;
        if (text === null || text === undefined) {
          await this.run(async () => {
            if (this.entries?.[key] !== entry) return;
            this.writtenDigests.delete(key);
            if ((await this.io.files()).includes(entry.file)) return;
            delete this.entries[key];
            await this.persist();
          });
        } else if (this.entries?.[key] === entry) {
          if (!this.writtenDigests.has(key)) this.writtenDigests.set(key, this.tryDigest(text));
          const now = Date.now();
          const staleAccess = now - entry.accessed >= INDEX_ACCESS_FLUSH_INTERVAL_MS;
          entry.accessed = now;
          this.scheduleReadMaintenance(key, entry.file, text, Number.isFinite(this.budget) && staleAccess);
        }
        return text ?? null;
      } finally {
        this.reading.delete(entry);
      }
    }).catch(() => null).finally(guard.leave);
  }
  write(key: string, text: string, current: () => boolean): Promise<boolean> {
    return this.writeWithFile(key, text, current).then(file => file !== null);
  }
  writeWithFile(key: string, text: string, current: () => boolean): Promise<string | null> {
    if (text.length > HISTORY_DISK_ITEM_BYTES) return Promise.resolve(null);
    const bytes = utf8ByteLength(text);
    if (bytes > Math.min(this.budget, HISTORY_DISK_ITEM_BYTES)) return Promise.resolve(null);
    const guard = this.enterKey(key);
    const authorized = () => guard.isCurrent() && current();
    const previousWrite = this.pendingWrites.get(key);
    const observed = observeHistoryPending();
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
      observed?.();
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
        && this.writtenDigests.get(key) === cachedDigest && !this.reading.has(existing)) {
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
    const predicate = matches ?? (() => true);
    if (!matches) {
      this.epoch++;
      this.keyEpochs.clear();
      this.pendingWrites.clear();
      this.pendingReads.clear();
    } else {
      for (const key of this.activeKeys.keys()) {
        if (matches(key)) {
          this.keyEpochs.set(key, (this.keyEpochs.get(key) ?? 0) + 1);
          this.pendingWrites.delete(key);
          this.pendingReads.delete(key);
        }
      }
    }
    this.pendingClearPredicates.push(predicate);
    return this.run(async () => {
      try {
        await this.init(matches ? 'clear-matching' : 'clear-all');
        for (const [key, entry] of Object.entries(this.entries!)) {
          if (!predicate(key)) continue;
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
