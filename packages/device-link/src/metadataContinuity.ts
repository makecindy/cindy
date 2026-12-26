import { PROVIDER_GROUP_CHANGED_CHANNEL } from './providerGroup.js';

export const PROVIDER_METADATA_TRUST_MS = 30 * 60_000;
export const REMOTE_CATALOG_FRESH_MS = 15_000;
export const REMOTE_CATALOG_REFRESH_WAIT_MS = 2_000;
const CATALOG_CHANGE_BURST_MS = 15_000;
const CATALOG_CHANGE_BURST_REREADS = 3;
export function mayRereadInterruptedCatalog(interruptions: number, elapsedMs: number): boolean {
  return interruptions <= 1
    || (interruptions <= CATALOG_CHANGE_BURST_REREADS && elapsedMs < CATALOG_CHANGE_BURST_MS);
}
export const CATALOG_SOURCE_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:changed',
  'maker:agents:changed',
  'maker:model-catalog:changed',
  PROVIDER_GROUP_CHANGED_CHANNEL,
]);

export interface ProviderMetadataContinuity { stale: boolean; remainingMs: number }
export function isProviderAccessDeniedError(error: unknown): boolean {
  const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const message = typeof error === 'string' ? error : typeof row.message === 'string' ? row.message : '';
  const code = typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code
    : /\[([A-Z0-9_]+)\]/.exec(message)?.[1];
  if (code === 'REMOTE_AGENT_SHARE_UNAVAILABLE' || code === 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED') return true;
  return typeof code === 'string' && /REVOKED|DENIED|REMOVED|PAUSED|DISABLED|SUSPENDED|UNAUTHORIZED|FORBIDDEN|SCOPE_CHANGED/.test(code);
}
export function readProviderMetadataContinuity(value: unknown): ProviderMetadataContinuity | undefined {
  if (!value || typeof value !== 'object' || !('providerContinuity' in value)) return undefined;
  const stamp = (value as { providerContinuity: unknown }).providerContinuity;
  if (!stamp || typeof stamp !== 'object') return { stale: true, remainingMs: 0 };
  const row = stamp as { stale?: unknown; remainingMs?: unknown };
  return typeof row.stale === 'boolean' && typeof row.remainingMs === 'number' && Number.isFinite(row.remainingMs)
    && row.remainingMs > 0 && row.remainingMs <= PROVIDER_METADATA_TRUST_MS
    ? { stale: row.stale, remainingMs: row.remainingMs } : { stale: true, remainingMs: 0 };
}

interface SnapshotDeadline {
  wall: number;
  mono: number;
  timer?: ReturnType<typeof setTimeout>;
  expired(): void;
}

export class MetadataSnapshotExpiry {
  private readonly entries = new Map<string, SnapshotDeadline>();
  constructor(private readonly options?: { boundUnstampedRetention?: boolean }) {}

  forget(key: string): void {
    clearTimeout(this.entries.get(key)?.timer);
    this.entries.delete(key);
  }
  clear(): void { for (const key of this.entries.keys()) this.forget(key); }

  private remaining(entry: SnapshotDeadline): number {
    return Math.min(entry.wall - Date.now(), entry.mono - performance.now());
  }

  valid(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry?.timer === undefined || this.remaining(entry) > 0) return true;
    this.forget(key); entry.expired();
    return false;
  }

  retain(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.timer === undefined) this.arm(key, entry);
  }

  private arm(key: string, entry: SnapshotDeadline): void {
    entry.timer = setTimeout(() => {
      if (this.entries.get(key) !== entry) return;
      this.forget(key); entry.expired();
    }, Math.max(0, this.remaining(entry)));
  }

  remember(key: string, value: unknown, requestedAt: { wall: number; mono: number }, expired: () => void): boolean {
    this.forget(key);
    const stamp = readProviderMetadataContinuity(value);
    if (!stamp && !this.options?.boundUnstampedRetention) return true;
    const lifetime = stamp?.remainingMs ?? PROVIDER_METADATA_TRUST_MS;
    const entry = { wall: requestedAt.wall + lifetime, mono: requestedAt.mono + lifetime, expired };
    if (stamp && this.remaining(entry) <= 0) return false;
    this.entries.set(key, entry);
    if (stamp) this.arm(key, entry);
    return true;
  }
}

export interface MetadataContinuityScope {
  key: string;
  current(): boolean;
  signalingAvailable(): boolean;
  validForMs?: number;
  remainingTrustMs?(value: unknown): number;
  joinPending?: boolean;
  freshForMs?: number;
  waitForRefresh?: true;
  revision?: number;
}

export interface MetadataContinuityResult<T> {
  value: T;
  stale: boolean;
  remainingMs: number;
}

interface Entry {
  snapshot?: { json: string; wallUntil: number; monoUntil: number; storedWall: number; storedMono: number; revision?: number };
  flight?: Promise<MetadataContinuityResult<unknown>>;
  flightRevision?: number;
}

const SNAPSHOT_CHARACTER_BUDGET = 8 * 1024 * 1024;

export class MetadataContinuityReader {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly options: {
    retryable(error: unknown): boolean;
    wallNow?: () => number;
    monotonicNow?: () => number;
    refreshWaitMs?: number;
    onDenied?(resource: string, error: unknown): void;
  }) {}

  private wall(): number { return this.options.wallNow?.() ?? Date.now(); }
  private mono(): number { return this.options.monotonicNow?.() ?? performance.now(); }
  private id(scope: MetadataContinuityScope, resource: string): string { return JSON.stringify([scope.key, resource]); }

  invalidate(scope: MetadataContinuityScope, resource?: string): void {
    if (resource !== undefined) this.entries.delete(this.id(scope, resource));
    else for (const key of this.entries.keys()) if (JSON.parse(key)[0] === scope.key) this.entries.delete(key);
  }

  clear(): void { this.entries.clear(); }

  async read<T>(scope: MetadataContinuityScope, resource: string, request: () => Promise<T>): Promise<MetadataContinuityResult<T>> {
    const requireCurrent = () => {
      if (!scope.current()) throw new Error('Metadata scope changed');
    };
    requireCurrent();
    const key = this.id(scope, resource);
    let entry = this.entries.get(key);
    if (entry?.flight && (scope.joinPending === false || entry.flightRevision !== scope.revision)) {
      entry = { snapshot: entry.snapshot };
      this.entries.set(key, entry);
    }
    if (!entry) {
      if (this.entries.size >= 256) {
        const disposable = [...this.entries].find(([, value]) => !value.flight);
        if (disposable) this.entries.delete(disposable[0]);
        else {
          const wall = this.wall(), mono = this.mono();
          const requestedDuration = scope.validForMs ?? PROVIDER_METADATA_TRUST_MS;
          const duration = Number.isFinite(requestedDuration)
            ? Math.max(0, Math.min(PROVIDER_METADATA_TRUST_MS, requestedDuration)) : 0;
          const value = await request();
          requireCurrent();
          const forwarded = scope.remainingTrustMs?.(value) ?? duration;
          const lifetime = Number.isFinite(forwarded) ? Math.max(0, Math.min(duration, forwarded)) : 0;
          const remainingMs = Math.max(0, Math.min(wall + lifetime - this.wall(), mono + lifetime - this.mono()));
          return { value, stale: false, remainingMs };
        }
      }
      entry = {};
      this.entries.set(key, entry);
    }
    const currentEntry = entry;
    this.entries.delete(key); this.entries.set(key, currentEntry);
    const cached = (): MetadataContinuityResult<T> | null => {
      requireCurrent();
      if (this.entries.get(key) !== currentEntry || !currentEntry.snapshot) return null;
      const remainingMs = Math.min(currentEntry.snapshot.wallUntil - this.wall(), currentEntry.snapshot.monoUntil - this.mono());
      if (remainingMs <= 0) { delete currentEntry.snapshot; return null; }
      return { value: JSON.parse(currentEntry.snapshot.json) as T, stale: true, remainingMs };
    };
    const snapshot = cached();
    if (snapshot && !scope.signalingAvailable()) return snapshot;
    const freshForMs = scope.freshForMs ?? 0;
    const stored = currentEntry.snapshot;
    const unchecked = stored !== undefined && stored.revision !== scope.revision;
    if (snapshot && stored && freshForMs > 0 && !unchecked) {
      const age = Math.max(this.wall() - stored.storedWall, this.mono() - stored.storedMono);
      if (age >= 0 && age < freshForMs) return { ...snapshot, stale: false };
    }
    if (!entry.flight) {
      const wall = this.wall(), mono = this.mono();
      const requestedDuration = scope.validForMs ?? PROVIDER_METADATA_TRUST_MS;
      const duration = Number.isFinite(requestedDuration)
        ? Math.max(0, Math.min(PROVIDER_METADATA_TRUST_MS, requestedDuration)) : 0;
      let resolveRequest!: (value: T) => void;
      let rejectRequest!: (error: unknown) => void;
      const response = new Promise<T>((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; });
      const flight = response.then(value => {
        requireCurrent();
        const forwarded = scope.remainingTrustMs?.(value) ?? duration;
        const lifetime = Number.isFinite(forwarded) ? Math.max(0, Math.min(duration, forwarded)) : 0;
        const remainingMs = Math.min(wall + lifetime - this.wall(), mono + lifetime - this.mono());
        if (this.entries.get(key) === currentEntry && remainingMs > 0) {
          const json = JSON.stringify(value);
          if (json !== undefined && json.length <= 4 * 1024 * 1024) {
            let retained = [...this.entries.values()].reduce((total, value) => total
              + (value === currentEntry ? 0 : value.snapshot?.json.length ?? 0), 0);
            for (const [otherKey, other] of this.entries) {
              if (retained + json.length <= SNAPSHOT_CHARACTER_BUDGET) break;
              if (other === currentEntry || !other.snapshot) continue;
              retained -= other.snapshot.json.length; delete other.snapshot;
              if (!other.flight) this.entries.delete(otherKey);
            }
            currentEntry.snapshot = { json, wallUntil: wall + lifetime, monoUntil: mono + lifetime,
              storedWall: wall, storedMono: mono, revision: scope.revision };
          } else delete currentEntry.snapshot;
        }
        return { value, stale: false, remainingMs: Math.max(0, remainingMs) };
      }).catch(error => {
        const retryable = this.options.retryable(error);
        if (!retryable && this.entries.get(key) === currentEntry) this.entries.delete(key);
        if (!retryable && scope.current()) {
          try { this.options.onDenied?.(resource, error); } catch { }
        }
        const fallback = retryable ? cached() : null;
        if (fallback) return fallback;
        throw error;
      }).finally(() => {
        if (currentEntry.flight === flight) delete currentEntry.flight;
      });
      currentEntry.flight = flight;
      currentEntry.flightRevision = scope.revision;
      try { void Promise.resolve(request()).then(resolveRequest, rejectRequest); }
      catch (error) { rejectRequest(error); }
    }
    const flight = currentEntry.flight as Promise<MetadataContinuityResult<T>>;
    if (!snapshot || scope.waitForRefresh || (freshForMs > 0 && unchecked)) return flight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<MetadataContinuityResult<T>>((resolve, reject) => {
      timer = setTimeout(() => {
        try {
          const value = cached();
          if (value) resolve(value); else void flight.then(resolve, reject);
        } catch (error) { reject(error); }
      }, this.options.refreshWaitMs ?? REMOTE_CATALOG_REFRESH_WAIT_MS);
    });
    try { return await Promise.race([flight, fallback]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
}
