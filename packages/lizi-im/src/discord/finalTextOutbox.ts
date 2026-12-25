import { createHash } from 'node:crypto';
import { ConnectionRetry } from '../connectionRetry.js';
import { chunkDiscordFinalText } from './chunk.js';
import { discordOperationFailure } from './operations.js';

export interface DiscordFinalTextStorage {
  key: string;
  read(): string | null;
  write(contents: string): void;
  preserveCorrupt?(): void;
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
function isSegment(value: unknown): value is Segment {
  const segment = value as Segment | null;
  return typeof segment?.text === 'string' && ['pending', 'sending', 'sent', 'uncertain'].includes(segment.state);
}
function isEntry(value: unknown): value is Entry {
  const entry = value as Entry | null;
  return !!entry && [entry.key, entry.identity, entry.lane, entry.authorization].every(field => typeof field === 'string') &&
    Number.isFinite(entry.createdAt) && ['pending', 'delivered', 'uncertain', 'cancelled', 'expired'].includes(entry.state) &&
    Array.isArray(entry.segments) && entry.segments.every(isSegment) &&
    (entry.receipts === undefined || Array.isArray(entry.receipts)) &&
    (entry.progressMessageId === undefined || typeof entry.progressMessageId === 'string');
}
function parseEntries(raw: string): unknown[] | null {
  try {
    const parsed = JSON.parse(raw) as Ledger | null;
    return parsed?.version === 1 && Array.isArray(parsed.entries) ? parsed.entries : null;
  } catch {
    return null;
  }
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class DiscordFinalTextOutbox {
  private draining: Promise<void> | null = null;
  private drainRequested = false;
  private stopped = false;
  private retryNotBefore = 0;
  private readonly activeSegments = new Set<string>();
  private readonly retry = new ConnectionRetry({ baseMs: 2000, maxMs: 30_000 });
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
    const saved = raw ? parseEntries(raw) : [];
    const entries = saved?.filter(isEntry) ?? [];
    const corrupt = saved?.length !== entries.length;
    if (corrupt) {
      if (!store.preserveCorrupt) throw new Error('DISCORD_OUTBOX_INVALID');
      store.preserveCorrupt();
    }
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
    if (corrupt) this.deps.warn('DISCORD_OUTBOX_CORRUPT_RECOVERED');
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
    this.retry.reset();
    this.retryNotBefore = 0;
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
  stop() { this.stopped = true; this.drainRequested = false; this.retry.reset(); }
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
      if (this.now() < this.retryNotBefore) {
        this.retry.schedule(() => { void this.drain(); }, { minimumDelayMs: this.retryNotBefore - this.now() });
        return;
      }
      store.assertCurrent();
      const entries = this.read(store).entries;
      const entry = entries.find(e => e.state === 'pending') ?? entries.find(e => e.state === 'delivered' && e.progressMessageId);
      if (!entry) { this.retry.reset(); return; }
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
      } catch (error) {
        if (this.stopped || !this.deps.ready()) return;
        const code = error instanceof Error ? error.message : '';
        const failure = discordOperationFailure(error);
        if (code === 'DISCORD_OUTBOX_EXPIRED') { this.mutate(store, () => undefined); continue; }
        if (/CHANGED|REVOKED|DENIED|not enabled|owner changed|connection changed/.test(code) ||
            failure.errorCode === 'DISCORD_NOT_FOUND' || failure.errorCode === 'DISCORD_PERMISSION_DENIED') {
          this.mutate(store, ledger => { const current = ledger.entries.find(e => e.key === entry.key); if (current) { current.state = 'cancelled'; current.segments = []; } });
          continue;
        }
        this.retry.schedule(() => { void this.drain(); }, { minimumDelayMs: (failure.retryAfter ?? 0) * 1000 });
        return;
      }
      if (entry.state === 'delivered' && entry.progressMessageId) {
        try {
          valid(); target.assertCurrent();
          await target.removeProgress?.(entry.progressMessageId);
          valid(); target.assertCurrent();
        } catch (error) {
          const failure = discordOperationFailure(error);
          if (failure.errorCode !== 'DISCORD_NOT_FOUND') {
            this.deps.warn('DISCORD_PROGRESS_CLEANUP_FAILED');
            const status = (error as { status?: number } | null)?.status;
            const rejected = failure.errorCode === 'DISCORD_PERMISSION_DENIED' ||
              failure.errorCode === 'DISCORD_LANE_DENIED' || failure.errorCode === 'DISCORD_NOT_OWN_MESSAGE' ||
              status === 400 || status === 401;
            if (!rejected) {
              if (failure.errorCode === 'DISCORD_RATE_LIMITED') this.retryNotBefore = this.now() + Math.max(1, failure.retryAfter ?? 1) * 1000;
              this.retry.schedule(() => { void this.drain(); }, { minimumDelayMs: (failure.retryAfter ?? 0) * 1000 });
              return;
            }
          }
        }
        this.mutate(store, ledger => { delete ledger.entries.find(e => e.key === entry.key)!.progressMessageId; });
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
            this.retryNotBefore = this.now() + Math.max(1, failure.retry_after ?? 1) * 1000;
            this.retry.reset();
            this.retry.schedule(() => { void this.drain(); }, { minimumDelayMs: this.retryNotBefore - this.now() });
            return;
          }
          this.deps.warn(failure.status && failure.status < 500 ? 'DISCORD_DELIVERY_REJECTED' : 'DISCORD_DELIVERY_UNCERTAIN');
          continue;
        }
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
