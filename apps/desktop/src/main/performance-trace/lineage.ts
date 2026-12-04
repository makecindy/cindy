import { createHash } from 'node:crypto';

export type TraceLink = { traceId: string; spanId: string };
export type LineageEntry = TraceLink & { key: string; expires: number };
const MAX_ENTRIES = 256;
const TTL = 86400_000;
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
/** Local owner-scoped checkpoint. Never exports anchors or extends retention when reloaded. */
export class TraceLineage {
  private pending: Promise<void> = Promise.resolve();
  flush(): Promise<void> { return this.pending; }
  async claim(key: string): Promise<void> {
    await this.pending;
    const hashed = digest(key);
    if (!this.entries.has(hashed) || !this.store) return;
    if (!await this.store.claim(hashed).catch(() => false)) this.entries.delete(hashed);
  }
  private entries = new Map<string, LineageEntry>();
  constructor(value?: unknown, private clock = Date.now, private store?: {
    put(entry: LineageEntry): Promise<boolean>; claim(key: string): Promise<boolean>;
  }) {
    const data = value as { version?: unknown; entries?: unknown } | undefined;
    if (data?.version !== 1 || !Array.isArray(data.entries)) return;
    for (const row of data.entries.slice(0, MAX_ENTRIES)) {
      if (!row || typeof row !== 'object') continue;
      const e = row as LineageEntry;
      if (typeof e.key !== 'string' || typeof e.traceId !== 'string' || typeof e.spanId !== 'string'
        || !/^[a-f0-9]{64}$/.test(e.key) || !/^[a-f0-9]{32}$/.test(e.traceId)
        || !/^[a-f0-9]{16}$/.test(e.spanId) || /^0+$/.test(e.traceId) || /^0+$/.test(e.spanId)
        || !Number.isFinite(e.expires) || e.expires <= this.clock() || e.expires > this.clock() + TTL) continue;
      this.entries.set(e.key, { key: e.key, traceId: e.traceId, spanId: e.spanId, expires: e.expires });
    }
  }
  put(key: string, link: TraceLink): void {
    const hashed = digest(key);
    if (this.entries.size >= MAX_ENTRIES && !this.entries.has(hashed)) return;
    const entry = { key: hashed, ...link, expires: this.clock() + TTL };
    this.entries.set(hashed, entry);
    if (this.store) this.pending = this.pending.then(async () => {
      if (!await this.store!.put(entry).catch(() => false)) this.entries.delete(hashed);
    });
  }
  take(key: string): TraceLink | undefined {
    const hashed = digest(key); const entry = this.entries.get(hashed); this.entries.delete(hashed);
    if (entry && this.store) this.pending = this.pending.then(async () => { await this.store!.claim(hashed).catch(() => false); });
    if (entry && entry.expires > this.clock()) return { traceId: entry.traceId, spanId: entry.spanId };
  }
  snapshot(): { version: 1; entries: LineageEntry[] } {
    return { version: 1, entries: [...this.entries.values()].filter(e => e.expires > this.clock()) };
  }
}
