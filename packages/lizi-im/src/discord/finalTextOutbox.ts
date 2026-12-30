import { createHash } from 'node:crypto';
import { ConnectionBackoff, ConnectionRetry } from '../connectionRetry.js';
import { chunkDiscordFinalText } from './chunk.js';
import { discordOperationFailure } from './operations.js';

export interface DiscordFinalTextStorage {
  key: string;
  read(): string | null;
  write(contents: string): void;
  assertCurrent(): void;
  authorizationStamp(lane: string): string;
  credentialStamp?(): string;
}
interface Segment { text: string; state: 'pending' | 'sending' | 'sent' | 'uncertain' }
function isSettledSegment(segment: Segment): boolean {
  return segment.state === 'sent' || (segment.state === 'pending' && !segment.text.trim());
}
interface Entry {
  key: string; identity: string; lane: string; createdAt: number; authorization: string;
  state: 'pending' | 'delivered' | 'uncertain' | 'cancelled' | 'expired'; segments: Segment[];
  receipts?: string[];
  deliveredAt?: number;
  progressMessageId?: string;
}
interface Ledger { version: 1; entries: Entry[] }
const TTL = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 4096;
const RETRY_OPTIONS = { baseMs: 2000, maxMs: 30_000 } as const;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

interface LaneBackoffState {
  notBefore: number;
  backoff: ConnectionBackoff;
}

function isGlobalRateLimit(error: unknown): boolean {
  const e = error as {
    global?: unknown;
    scope?: unknown;
    rawError?: { global?: unknown } | null;
  } | null;
  if (e?.global === true || e?.rawError?.global === true || e?.scope === 'global') return true;
  if (
    e?.global === false ||
    e?.rawError?.global === false ||
    e?.scope === 'user' ||
    e?.scope === 'shared'
  ) {
    return false;
  }
  return true;
}

function rateLimitRetryAfterSeconds(error: unknown): number {
  const e = error as {
    retry_after?: unknown;
    retryAfter?: unknown;
    rawError?: { retry_after?: unknown } | null;
  } | null;
  const raw = e?.retry_after ?? e?.retryAfter ?? e?.rawError?.retry_after;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 1;
}

export class DiscordFinalTextOutbox {
  private draining: Promise<void> | null = null;
  private drainRequested = false;
  private stopped = false;
  private backoffGeneration = 0;
  private globalRetryNotBefore = 0;
  private readonly laneBackoffs = new Map<string, LaneBackoffState>();
  private readonly activeSegments = new Set<string>();
  private readonly retry = new ConnectionRetry(RETRY_OPTIONS);
  constructor(private readonly deps: {
    storage(): DiscordFinalTextStorage | null;
    identity(): string;
    ready(): boolean;
    prepare(lane: string): Promise<{ assertCurrent(): void; send(text: string, nonce: string): Promise<string>; removeProgress?(messageId: string): Promise<void> }>;
    warn(code: string): void;
    now?: () => number;
  }) {}
  private now() { return this.deps.now?.() ?? Date.now(); }
  private key(requestId: string, lane: string) { return hash(`${this.deps.identity()}\n${lane}\n${requestId}`); }
  private read(store: DiscordFinalTextStorage): Ledger {
    store.assertCurrent();
    const raw = store.read();
    const parsed: Ledger = raw ? JSON.parse(raw) : { version: 1, entries: [] };
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error('DISCORD_OUTBOX_INVALID');
    const entries = parsed.entries.filter(e => Number.isFinite(e.createdAt));
    for (const e of entries) {
      if (this.now() - e.createdAt >= TTL) {
        if (e.state === 'pending' || e.state === 'uncertain') e.state = 'expired';
        e.segments = [];
        delete e.receipts;
        delete e.progressMessageId;
      }
      if (e.deliveredAt && this.now() - e.deliveredAt > 60 * 60 * 1000) delete e.receipts;
      for (const [index, segment] of e.segments.entries()) if (segment.state === 'sending' && !this.activeSegments.has(`${store.key}:${e.key}:${index}`)) { e.state = 'uncertain'; segment.state = 'uncertain'; }
    }
    const ledger: Ledger = { version: 1, entries };
    if (raw && JSON.stringify(ledger) !== raw) { store.assertCurrent(); store.write(JSON.stringify(ledger)); }
    return ledger;
  }
  private mutate<T>(store: DiscordFinalTextStorage, change: (ledger: Ledger) => T): T {
    const ledger = this.read(store);
    const result = change(ledger);
    store.assertCurrent();
    store.write(JSON.stringify(ledger));
    return result;
  }
  hasCompleted(requestId: string, lane: string): boolean {
    const store = this.deps.storage();
    return !!store && this.read(store).entries.some(e => e.key === this.key(requestId, lane));
  }
  invalidate(): void {
    const store = this.deps.storage();
    if (!store) return;
    this.mutate(store, ledger => { for (const e of ledger.entries) { e.state = 'cancelled'; e.segments = []; delete e.progressMessageId; } });
    this.resetBackoffs();
  }
  restoreCredentialStamp(previous: string): void {
    const store = this.deps.storage();
    const current = store?.credentialStamp?.();
    if (!store || !current || current === previous) return;
    this.mutate(store, ledger => {
      for (const entry of ledger.entries) {
        if (entry.identity !== this.deps.identity() || !entry.authorization.startsWith(`${previous}:`)) continue;
        const restored = `${current}:${entry.authorization.slice(previous.length + 1)}`;
        if (restored === store.authorizationStamp(entry.lane)) entry.authorization = restored;
      }
    });
  }
  summary(lane?: string) {
    const store = this.deps.storage();
    if (!store) return { available: false };
    const entries = this.read(store).entries.filter(e => !lane || e.lane === lane);
    return { available: true, pending: entries.filter(e => e.state === 'pending').length, uncertain: entries.filter(e => e.state === 'uncertain').length,
      deliveries: entries.filter(e => e.state === 'pending' || e.state === 'uncertain').map(e => ({ key: e.key, lane: e.lane, createdAt: e.createdAt, state: e.state, confirmedSegments: e.segments.filter(s => s.state === 'sent').length })),
      note: 'Text delivery expires after 24 hours; completed-input tombstones remain within the 4096-entry capacity. Uncertain POST receipts require manual history verification. Nonces only deduplicate for a few minutes.' };
  }
  async complete(requestId: string, lane: string, text: string, progressMessageId?: string): Promise<Entry['state']> {
    if (this.stopped) throw new Error('DISCORD_OUTBOX_STOPPED');
    const store = this.deps.storage();
    if (!store) throw new Error('DISCORD_OUTBOX_STORAGE_UNAVAILABLE');
    const key = this.key(requestId, lane);
    this.mutate(store, ledger => {
      if (ledger.entries.some(e => e.key === key)) return;
      const segments: Segment[] = chunkDiscordFinalText(text).map(text => ({ text, state: 'pending' }));
      if (ledger.entries.length >= MAX_ENTRIES) {
        const oldest = ledger.entries.filter(e => !e.segments.length).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) ledger.entries.splice(ledger.entries.indexOf(oldest), 1);
      }
      if (ledger.entries.length >= MAX_ENTRIES || ledger.entries.filter(e => e.segments.length).length >= 256 ||
          Buffer.byteLength(JSON.stringify(ledger)) + Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('DISCORD_OUTBOX_CAPACITY');
      ledger.entries.push({ key, identity: this.deps.identity(), lane, createdAt: this.now(), authorization: store.authorizationStamp(lane), state: segments.length ? 'pending' : 'delivered', segments, ...(progressMessageId ? { progressMessageId } : {}) });
    });
    await this.drain();
    const state = this.read(store).entries.find(e => e.key === key)?.state ?? 'cancelled';
    if (state === 'pending' && !this.stopped) this.retry.schedule(() => { void this.drain(); });
    return state;
  }
  start() { this.stopped = false; }
  stop() { this.stopped = true; this.drainRequested = false; this.resetBackoffs(); }
  private resetBackoffs(): void {
    this.backoffGeneration += 1;
    this.retry.reset();
    this.globalRetryNotBefore = 0;
    this.laneBackoffs.clear();
  }
  private backoffLane(lane: string, minimumDelayMs = 0, exactDelayMs?: number): void {
    let state = this.laneBackoffs.get(lane);
    if (!state) {
      state = { notBefore: 0, backoff: new ConnectionBackoff(RETRY_OPTIONS) };
      this.laneBackoffs.set(lane, state);
    }
    const delay = exactDelayMs !== undefined
      ? Math.max(0, exactDelayMs)
      : state.backoff.nextDelay(minimumDelayMs);
    state.notBefore = Math.max(state.notBefore, this.now() + delay);
  }
  private clearLaneBackoff(lane: string): void {
    this.laneBackoffs.delete(lane);
  }
  private scheduleEarliestWake(entries: Entry[], referenceNow = this.now()): void {
    if (this.stopped) return;
    const activeLanes = new Set<string>();
    for (const entry of entries) {
      if (entry.state === 'pending' || (entry.state === 'delivered' && entry.progressMessageId)) {
        activeLanes.add(entry.lane);
      }
    }
    for (const lane of this.laneBackoffs.keys()) {
      if (!activeLanes.has(lane)) this.laneBackoffs.delete(lane);
    }
    if (activeLanes.size === 0) {
      this.retry.reset();
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    if (this.globalRetryNotBefore > referenceNow) {
      earliest = this.globalRetryNotBefore;
    } else {
      for (const [lane, state] of this.laneBackoffs) {
        if (activeLanes.has(lane) && state.notBefore > referenceNow) earliest = Math.min(earliest, state.notBefore);
      }
    }
    if (!Number.isFinite(earliest)) {
      this.retry.reset();
      return;
    }
    this.retry.reset();
    this.retry.schedule(() => { void this.drain(); }, { fixedDelayMs: Math.max(0, earliest - this.now()) });
  }
  private deferLaneOrGlobal(
    store: DiscordFinalTextStorage,
    lane: string,
    error: unknown,
    failure: { errorCode: string; retryAfter?: number },
  ): 'global' | 'lane' {
    if (failure.errorCode === 'DISCORD_RATE_LIMITED') {
      const delayMs = Math.max(1, rateLimitRetryAfterSeconds(error)) * 1000;
      if (isGlobalRateLimit(error)) {
        const referenceNow = this.now();
        this.globalRetryNotBefore = Math.max(this.globalRetryNotBefore, referenceNow + delayMs);
        this.scheduleEarliestWake(this.read(store).entries, referenceNow);
        return 'global';
      }
      this.backoffLane(lane, 0, delayMs);
      return 'lane';
    }
    this.backoffLane(lane, (failure.retryAfter ?? 0) * 1000);
    return 'lane';
  }
  drain(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.draining) { this.drainRequested = true; return this.draining; }
    this.draining = this.flush().catch(() => { this.deps.warn('DISCORD_OUTBOX_UNAVAILABLE'); }).finally(() => {
      this.draining = null;
      if (this.drainRequested) { this.drainRequested = false; void this.drain(); }
    });
    return this.draining;
  }
  private async flush(): Promise<void> {
    const store = this.deps.storage();
    if (!store) return;
    this.mutate(store, () => undefined);
    if (!this.deps.ready()) return;
    for (;;) {
      if (this.stopped || !this.deps.ready()) return;
      store.assertCurrent();
      const entries = this.read(store).entries;
      const now = this.now();
      if (now < this.globalRetryNotBefore) {
        this.scheduleEarliestWake(entries, now);
        return;
      }
      const blockedLanes = new Set<string>();
      for (const [lane, state] of this.laneBackoffs) {
        if (state.notBefore > now) blockedLanes.add(lane);
      }
      const entry =
        entries.find(e => e.state === 'pending' && !blockedLanes.has(e.lane)) ??
        entries.find(e => e.state === 'delivered' && !!e.progressMessageId && !blockedLanes.has(e.lane));
      if (!entry) {
        this.scheduleEarliestWake(entries, now);
        return;
      }
      const backoffGen = this.backoffGeneration;
      const valid = () => {
        if (this.stopped) throw new Error('DISCORD_OUTBOX_STOPPED');
        store.assertCurrent();
        if (this.now() - entry.createdAt >= TTL) throw new Error('DISCORD_OUTBOX_EXPIRED');
        if (entry.identity !== this.deps.identity() || entry.authorization !== store.authorizationStamp(entry.lane)) throw new Error('DISCORD_OUTBOX_REVOKED');
      };
      let target: Awaited<ReturnType<typeof this.deps.prepare>>;
      try {
        valid();
        target = await this.deps.prepare(entry.lane);
        if (!this.deps.ready()) return;
        valid(); target.assertCurrent();
        if (backoffGen !== this.backoffGeneration) continue;
      } catch (error) {
        if (this.stopped || !this.deps.ready()) return;
        if (backoffGen !== this.backoffGeneration) continue;
        const code = error instanceof Error ? error.message : '';
        const failure = discordOperationFailure(error);
        if (code === 'DISCORD_OUTBOX_EXPIRED') { this.mutate(store, () => undefined); continue; }
        if (/CHANGED|REVOKED|DENIED|not enabled|owner changed|connection changed/.test(code) ||
            failure.errorCode === 'DISCORD_NOT_FOUND' || failure.errorCode === 'DISCORD_PERMISSION_DENIED') {
          this.mutate(store, ledger => { const current = ledger.entries.find(e => e.key === entry.key); if (current) { current.state = 'cancelled'; current.segments = []; } });
          continue;
        }
        if (this.deferLaneOrGlobal(store, entry.lane, error, failure) === 'global') return;
        continue;
      }
      if (entry.state === 'delivered' && entry.progressMessageId) {
        try {
          valid(); target.assertCurrent();
          await target.removeProgress?.(entry.progressMessageId);
          valid(); target.assertCurrent();
        } catch (error) {
          if (this.stopped || !this.deps.ready()) return;
          if (backoffGen !== this.backoffGeneration) continue;
          const failure = discordOperationFailure(error);
          if (failure.errorCode !== 'DISCORD_NOT_FOUND') {
            this.deps.warn('DISCORD_PROGRESS_CLEANUP_FAILED');
            const status = (error as { status?: number } | null)?.status;
            const rejected = failure.errorCode === 'DISCORD_PERMISSION_DENIED' ||
              failure.errorCode === 'DISCORD_LANE_DENIED' || failure.errorCode === 'DISCORD_NOT_OWN_MESSAGE' ||
              status === 400 || status === 401;
            if (!rejected) {
              if (this.deferLaneOrGlobal(store, entry.lane, error, failure) === 'global') return;
              continue;
            }
          }
        }
        if (backoffGen === this.backoffGeneration) this.clearLaneBackoff(entry.lane);
        this.mutate(store, ledger => {
          const current = ledger.entries.find(e => e.key === entry.key);
          if (current) delete current.progressMessageId;
        });
        continue;
      }
      const index = entry.segments.findIndex(s => s.state === 'pending' && !isSettledSegment(s));
      if (index < 0) {
        this.mutate(store, ledger => {
          const current = ledger.entries.find(e => e.key === entry.key)!;
          current.state = current.segments.every(isSettledSegment) ? 'delivered' : 'uncertain';
          if (current.state === 'delivered') current.segments = [];
        });
        continue;
      }
      valid(); target.assertCurrent();
      const activeKey = `${store.key}:${entry.key}:${index}`;
      this.activeSegments.add(activeKey);
      try {
        this.mutate(store, ledger => { ledger.entries.find(e => e.key === entry.key)!.segments[index].state = 'sending'; });
        let messageId: string;
        try {
          messageId = await target.send(entry.segments[index].text, hash(`${entry.key}:${index}`).slice(0, 25));
          valid(); target.assertCurrent();
        } catch (error) {
          const failure = error as { status?: number; retry_after?: number };
          this.mutate(store, ledger => {
            const current = ledger.entries.find(e => e.key === entry.key)!;
            if (current.state === 'cancelled' || !current.segments[index]) return;
            if (failure.status === 429) { current.state = 'pending'; current.segments[index].state = 'pending'; return; }
            if (failure.status && failure.status >= 400 && failure.status < 500) { current.state = 'cancelled'; current.segments = []; return; }
            current.state = 'uncertain'; current.segments[index].state = 'uncertain';
          });
          if (failure.status === 429) {
            if (this.stopped || !this.deps.ready()) return;
            if (backoffGen !== this.backoffGeneration) continue;
            if (this.deferLaneOrGlobal(store, entry.lane, error, { errorCode: 'DISCORD_RATE_LIMITED', retryAfter: failure.retry_after }) === 'global') return;
            continue;
          }
          this.deps.warn(failure.status && failure.status < 500 ? 'DISCORD_DELIVERY_REJECTED' : 'DISCORD_DELIVERY_UNCERTAIN');
          continue;
        }
        if (backoffGen === this.backoffGeneration) this.clearLaneBackoff(entry.lane);
        this.mutate(store, ledger => {
          const current = ledger.entries.find(e => e.key === entry.key)!;
          if (current.state === 'cancelled' || !current.segments[index]) return;
          current.state = 'pending'; current.segments[index] = { text: '', state: 'sent' };
          (current.receipts ??= []).push(messageId);
          if (current.segments.every(isSettledSegment)) { current.state = 'delivered'; current.deliveredAt = this.now(); current.segments = []; }
        });
      } finally { this.activeSegments.delete(activeKey); }
    }
  }
}
