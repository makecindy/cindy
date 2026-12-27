import type { SessionInboxFacts } from '../localDb/sessionInboxFacts.js';

const MAX_ACTIVE_BATCHES = 2;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 10_000;
const FAILURE_LOG_INTERVAL_MS = 60_000;

interface CachedFacts {
  stamp: string | null;
  facts: SessionInboxFacts | null;
}

interface FactsRead {
  stamp: string;
  batch: symbol;
  stale: boolean;
}

export interface InboxFactsCacheDeps {
  read: (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, SessionInboxFacts>>;
  databaseEpoch: () => number | undefined;
  onChanged: () => void;
  onReadFailed: (error: unknown, detail: { sessions: number; attempts: number }) => void;
  onReadRecovered: (detail: { attempts: number }) => void;
}

export class InboxFactsCache {
  private readonly entries = new Map<string, CachedFacts>();
  private readonly reading = new Map<string, FactsRead>();
  private readonly activeBatches = new Set<symbol>();
  private wanted: ReadonlyMap<string, string> = new Map();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private failureLoggedAt = -Infinity;
  private epoch: number | undefined;

  constructor(private readonly deps: InboxFactsCacheDeps) {
    this.epoch = deps.databaseEpoch();
  }

  get(sessionId: string): SessionInboxFacts | null | undefined {
    return this.entries.get(sessionId)?.facts;
  }

  sync(wanted: ReadonlyMap<string, string>): void {
    this.wanted = wanted;
    for (const id of this.entries.keys()) if (!wanted.has(id)) this.entries.delete(id);
    for (const id of this.reading.keys()) if (!wanted.has(id)) this.reading.delete(id);
    this.flush();
  }

  discard(sessionId: string): boolean {
    const cached = this.entries.get(sessionId);
    if (cached) cached.stamp = null;
    const wasReading = this.reading.delete(sessionId);
    return Boolean(cached) || wasReading;
  }

  markAllStale(): boolean {
    for (const cached of this.entries.values()) cached.stamp = null;
    for (const read of this.reading.values()) read.stale = true;
    return this.entries.size > 0;
  }

  reset(): void {
    this.entries.clear();
    this.wanted = new Map();
    this.forgetReads();
  }

  private flush(): void {
    this.followDatabase();
    if (this.retryTimer || this.activeBatches.size >= MAX_ACTIVE_BATCHES) return;
    const batch = Symbol();
    const ids: string[] = [];
    for (const [id, stamp] of this.wanted) {
      if (this.entries.get(id)?.stamp === stamp || this.reading.get(id)?.stamp === stamp) continue;
      this.reading.set(id, { stamp, batch, stale: false });
      ids.push(id);
    }
    if (!ids.length) return;
    this.activeBatches.add(batch);
    void this.deps.read(ids).then(
      (facts) => this.settle(batch, ids, { facts }),
      (error: unknown) => this.settle(batch, ids, { error }),
    );
  }

  private settle(
    batch: symbol,
    ids: readonly string[],
    outcome: { facts: ReadonlyMap<string, SessionInboxFacts> } | { error: unknown },
  ): void {
    this.followDatabase();
    if (!this.activeBatches.delete(batch)) {
      this.flush();
      return;
    }
    let owned = 0;
    let changed = false;
    for (const id of ids) {
      const read = this.reading.get(id);
      if (read?.batch !== batch) continue;
      owned += 1;
      this.reading.delete(id);
      if ('error' in outcome) continue;
      const facts = outcome.facts.get(id) ?? null;
      if (JSON.stringify(this.get(id) ?? null) !== JSON.stringify(facts)) changed = true;
      this.entries.set(id, { stamp: read.stale ? null : read.stamp, facts });
    }
    if ('error' in outcome) this.failed(outcome.error, ids.length, owned > 0);
    else this.succeeded();
    if (changed) this.deps.onChanged();
    this.flush();
  }

  private failed(error: unknown, sessions: number, retry: boolean): void {
    this.failures += 1;
    const now = Date.now();
    if (this.failures === 1 || now - this.failureLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
      this.failureLoggedAt = now;
      this.deps.onReadFailed(error, { sessions, attempts: this.failures });
    }
    if (!retry || this.retryTimer) return;
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.flush();
    }, ceiling * (0.5 + Math.random() / 2));
    this.retryTimer.unref?.();
  }

  private succeeded(): void {
    if (!this.failures) return;
    const attempts = this.failures;
    this.failures = 0;
    this.deps.onReadRecovered({ attempts });
  }

  private followDatabase(): void {
    const epoch = this.deps.databaseEpoch();
    if (epoch === this.epoch) return;
    this.epoch = epoch;
    for (const cached of this.entries.values()) cached.stamp = null;
    this.forgetReads();
  }

  private forgetReads(): void {
    this.reading.clear();
    this.activeBatches.clear();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.failures = 0;
  }
}
