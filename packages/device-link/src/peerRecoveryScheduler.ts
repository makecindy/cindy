export type PeerRecoveryPhase = 'idle' | 'queued' | 'running' | 'waiting-retry';

export interface PeerRecoveryResult {
  retry: boolean;
}

export interface PeerRecoveryRound {
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export type PeerRecoveryRun = (
  deviceId: string,
  round: PeerRecoveryRound,
) => Promise<PeerRecoveryResult>;

export interface PeerRecoverySchedulerOptions {
  maxConcurrent?: number;
  unrefRetryTimers?: boolean;
  retryBaseMs?: number;
  retryMaxMs?: number;
  onError?(deviceId: string, error: unknown): void;
}

export interface PeerRecoverySnapshot {
  deviceId: string;
  phase: PeerRecoveryPhase;
  retryAttempt: number;
}

interface PeerRecoveryEntry {
  phase: PeerRecoveryPhase;
  run: AbortController | null;
  rerun: boolean;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_MAX_CONCURRENT = 6;
const DEFAULT_RETRY_BASE_MS = 2_000;
const DEFAULT_RETRY_MAX_MS = 30_000;

export class PeerRecoveryOpenIntentRegistry {
  private readonly generations = new Map<string, number>();
  private nextGeneration = 0;

  request(deviceId: string): number {
    if (!deviceId) return 0;
    const generation = ++this.nextGeneration;
    this.generations.set(deviceId, generation);
    return generation;
  }

  getGeneration(deviceId: string): number | undefined {
    return this.generations.get(deviceId);
  }

  has(deviceId: string): boolean {
    return this.generations.has(deviceId);
  }

  complete(deviceId: string, generation: number): boolean {
    if (this.generations.get(deviceId) !== generation) return false;
    this.generations.delete(deviceId);
    return true;
  }

  cancel(deviceId: string): void {
    this.generations.delete(deviceId);
  }

  clear(): void {
    this.generations.clear();
  }

  deviceIds(): string[] {
    return [...this.generations.keys()];
  }
}

export class PeerRecoveryScheduler {
  private readonly runPeer: PeerRecoveryRun;
  private readonly onError?: PeerRecoverySchedulerOptions['onError'];
  private readonly maxConcurrent: number;
  private readonly unrefRetryTimers: boolean;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly entries = new Map<string, PeerRecoveryEntry>();
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private active = 0;
  private paused = false;
  private activeDeviceIds: ReadonlySet<string> = new Set();
  private readonly listeners = new Set<() => void>();

  getActiveDeviceIds = (): ReadonlySet<string> => this.activeDeviceIds;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publishActiveDeviceIds(): void {
    const next = new Set<string>();
    for (const [deviceId, entry] of this.entries) {
      if (entry.phase !== 'idle' || entry.rerun) next.add(deviceId);
    }
    if (next.size === this.activeDeviceIds.size && [...next].every((id) => this.activeDeviceIds.has(id))) return;
    this.activeDeviceIds = next;
    for (const listener of this.listeners) {
      try { listener(); } catch { }
    }
  }

  constructor(
    run: PeerRecoveryRun,
    options: PeerRecoverySchedulerOptions = {},
  ) {
    this.runPeer = run;
    this.onError = options.onError;
    this.unrefRetryTimers = options.unrefRetryTimers ?? false;
    this.maxConcurrent = normalizePositiveInteger(
      options.maxConcurrent,
      DEFAULT_MAX_CONCURRENT,
    );
    this.retryBaseMs = normalizePositiveInteger(
      options.retryBaseMs,
      DEFAULT_RETRY_BASE_MS,
    );
    this.retryMaxMs = Math.max(
      this.retryBaseMs,
      normalizePositiveInteger(options.retryMaxMs, DEFAULT_RETRY_MAX_MS),
    );
  }

  request(deviceId: string): void {
    if (!deviceId) return;
    const entry = this.getOrCreateEntry(deviceId);
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.run) {
      entry.rerun = true;
      this.publishActiveDeviceIds();
      return;
    }
    this.enqueue(deviceId, entry);
  }

  requestMany(deviceIds: Iterable<string>): void {
    for (const deviceId of deviceIds) this.request(deviceId);
  }

  cancel(deviceId: string, resetAttempt = true): void {
    const entry = this.entries.get(deviceId);
    if (!entry) return;
    const retired = this.retire(entry, resetAttempt);
    if (this.queued.delete(deviceId)) {
      const index = this.queue.indexOf(deviceId);
      if (index >= 0) this.queue.splice(index, 1);
    }
    retired?.abort();
    this.drain();
    this.publishActiveDeviceIds();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    const retired = this.retireAll();
    for (const run of retired) run.abort();
    this.publishActiveDeviceIds();
  }

  resume(): void {
    if (!this.paused) {
      this.drain();
      return;
    }
    this.paused = false;
    this.drain();
  }

  clear(): void {
    const retired = this.retireAll();
    this.entries.clear();
    for (const run of retired) run.abort();
    this.publishActiveDeviceIds();
  }

  getSnapshot(deviceId: string): PeerRecoverySnapshot {
    const entry = this.entries.get(deviceId);
    return {
      deviceId,
      phase: entry?.phase ?? 'idle',
      retryAttempt: entry?.retryAttempt ?? 0,
    };
  }

  private retireAll(): AbortController[] {
    this.queue.length = 0;
    this.queued.clear();
    return [...this.entries.values()].flatMap((entry) => this.retire(entry, true) ?? []);
  }

  private retire(entry: PeerRecoveryEntry, resetAttempt: boolean): AbortController | null {
    const run = entry.run;
    if (run) {
      entry.run = null;
      this.active -= 1;
    }
    entry.rerun = false;
    entry.phase = 'idle';
    if (resetAttempt) entry.retryAttempt = 0;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    return run;
  }

  private getOrCreateEntry(deviceId: string): PeerRecoveryEntry {
    let entry = this.entries.get(deviceId);
    if (!entry) {
      entry = {
        phase: 'idle',
        run: null,
        rerun: false,
        retryAttempt: 0,
        retryTimer: null,
      };
      this.entries.set(deviceId, entry);
    }
    return entry;
  }

  private enqueue(deviceId: string, entry: PeerRecoveryEntry): void {
    if (this.queued.has(deviceId)) return;
    entry.phase = 'queued';
    this.queued.add(deviceId);
    this.queue.push(deviceId);
    this.publishActiveDeviceIds();
    this.drain();
  }

  private drain(): void {
    while (!this.paused && this.active < this.maxConcurrent && this.queue.length > 0) {
      const deviceId = this.queue.shift()!;
      this.queued.delete(deviceId);
      const entry = this.entries.get(deviceId);
      if (!entry || entry.phase !== 'queued' || entry.run) continue;
      this.start(deviceId, entry);
    }
  }

  private start(deviceId: string, entry: PeerRecoveryEntry): void {
    const token = new AbortController();
    entry.phase = 'running';
    entry.run = token;
    entry.rerun = false;
    this.active += 1;

    let run: Promise<PeerRecoveryResult>;
    try {
      run = this.runPeer(deviceId, {
        signal: token.signal,
        isCurrent: () => entry.run === token,
      });
    } catch (error) {
      try {
        this.onError?.(deviceId, error);
      } catch {
      }
      this.finish(deviceId, entry, token, { retry: true });
      return;
    }
    void run.then(
      (result) => this.finish(deviceId, entry, token, result),
      (error: unknown) => {
        try {
          this.onError?.(deviceId, error);
        } catch {
        }
        this.finish(deviceId, entry, token, { retry: true });
      },
    );
  }

  private finish(
    deviceId: string,
    entry: PeerRecoveryEntry,
    token: AbortController,
    result: PeerRecoveryResult,
  ): void {
    if (entry.run !== token) return;
    if (!entry.rerun) {
      if (!result.retry) {
        entry.retryAttempt = 0;
        entry.phase = 'idle';
      } else {
        const delay = Math.min(
          this.retryBaseMs * 2 ** entry.retryAttempt,
          this.retryMaxMs,
        );
        entry.retryAttempt += 1;
        entry.phase = 'waiting-retry';
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = null;
          this.enqueue(deviceId, entry);
        }, delay);
        if (this.unrefRetryTimers) {
          (entry.retryTimer as unknown as { unref?: () => void }).unref?.();
        }
      }
    }
    entry.run = null;
    this.active -= 1;
    if (entry.rerun) {
      entry.rerun = false;
      this.enqueue(deviceId, entry);
    }
    this.drain();
    this.publishActiveDeviceIds();
  }
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}
