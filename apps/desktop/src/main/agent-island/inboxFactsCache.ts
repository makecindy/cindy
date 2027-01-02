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
  refresh: () => void;
  onChanged: () => void;
  onReadFailed: (error: unknown, detail: { sessions: number; attempts: number }) => void;
  onReadRecovered: (detail: { attempts: number }) => void;
}

function failureKind(error: unknown): string {
  let kind = String(error);
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth += 1) {
    const { code } = cause as NodeJS.ErrnoException;
    if (typeof code === 'string') return code;
    kind = `${cause.name}: ${cause.message}`;
  }
  return kind;
}

export class InboxFactsCache {
  private readonly entries = new Map<string, CachedFacts>();
  private readonly reading = new Map<string, FactsRead>();
  private readonly activeBatches = new Set<symbol>();
  private readonly edited = new Set<string>();
  private wanted: ReadonlyMap<string, string> = new Map();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private readonly failedIds = new Set<string>();
  private readonly failureLoggedAt = new Map<string, number>();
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
    for (const id of this.edited) if (!wanted.has(id)) this.edited.delete(id);
    this.flush();
  }

  discard(sessionId: string): boolean {
    const cached = this.entries.get(sessionId);
    if (cached) cached.stamp = null;
    this.reading.delete(sessionId);
    if (!this.wanted.has(sessionId)) return false;
    this.edited.add(sessionId);
    return true;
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
    this.forgetSettledFailures();
    const due = this.dueReads();
    if (!due.length) return;
    const batch = Symbol();
    const ids = due.map(([id]) => id);
    for (const [id, stamp] of due) {
      this.reading.set(id, { stamp, batch, stale: false });
      this.edited.delete(id);
    }
    this.activeBatches.add(batch);
    void this.deps.read(ids).then(
      (facts) => this.settle(batch, ids, { facts }),
      (error: unknown) => this.settle(batch, ids, { error }),
    );
  }

  private dueReads(): Array<[string, string]> {
    if (this.activeBatches.size >= MAX_ACTIVE_BATCHES) return [];
    return [...this.wanted].filter(([id, stamp]) => (!this.retryTimer || this.edited.has(id))
      && this.entries.get(id)?.stamp !== stamp && this.reading.get(id)?.stamp !== stamp);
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
      if ('error' in outcome) {
        this.failedIds.add(id);
        continue;
      }
      this.failedIds.delete(id);
      const facts = outcome.facts.get(id) ?? null;
      if (JSON.stringify(this.get(id) ?? null) !== JSON.stringify(facts)) changed = true;
      this.entries.set(id, { stamp: read.stale ? null : read.stamp, facts });
    }
    if ('error' in outcome) this.failed(outcome.error, ids.length, owned > 0);
    else if (this.succeeded()) changed = true;
    if (changed) this.deps.onChanged();
    this.forgetSettledFailures();
    if (this.dueReads().length) this.deps.refresh();
  }

  private failed(error: unknown, sessions: number, retry: boolean): void {
    this.failures += 1;
    const now = Date.now();
    for (const [kind, at] of this.failureLoggedAt) {
      if (now - at >= FAILURE_LOG_INTERVAL_MS) this.failureLoggedAt.delete(kind);
    }
    const kind = failureKind(error);
    if (!this.failureLoggedAt.has(kind)) {
      this.failureLoggedAt.set(kind, now);
      this.deps.onReadFailed(error, { sessions, attempts: this.failures });
    }
    if (!retry || this.retryTimer) return;
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.deps.refresh();
    }, ceiling * (0.5 + Math.random() / 2));
    this.retryTimer.unref?.();
  }

  private succeeded(): boolean {
    if (!this.failures || this.failedIds.size) return false;
    const attempts = this.failures;
    this.failures = 0;
    this.failureLoggedAt.clear();
    this.deps.onReadRecovered({ attempts });
    return true;
  }

  private forgetSettledFailures(): void {
    for (const id of this.failedIds) {
      const stamp = this.wanted.get(id);
      if (stamp === undefined || this.entries.get(id)?.stamp === stamp) this.failedIds.delete(id);
    }
    if (this.failedIds.size) return;
    this.failures = 0;
    this.cancelRetry();
  }

  private cancelRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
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
    this.edited.clear();
    this.activeBatches.clear();
    this.cancelRetry();
    this.failures = 0;
    this.failedIds.clear();
    this.failureLoggedAt.clear();
  }
}
