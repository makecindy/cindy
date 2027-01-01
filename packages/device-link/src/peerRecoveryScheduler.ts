export type PeerRecoveryPhase = 'idle' | 'queued' | 'running' | 'waiting-retry';

export interface PeerRecoveryResult {
  retry: boolean;
}

export interface PeerRecoveryRound {
  isCurrent(): boolean;
  hasEarlier(): boolean;
  waitForEarlier(): Promise<boolean>;
}

export interface PeerRecoverySchedulerOptions {
  leadAfterCancel?: boolean;
  isPriorityPeer?(deviceId: string): boolean;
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
  generation: number;
  running: boolean;
  round: ActiveRound | null;
  readonly unsettled: Set<ActiveRound>;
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

class ActiveRound implements PeerRecoveryRound {
  private readonly earlier: Set<ActiveRound>;
  private readonly settled = new Set<() => void>();
  private current = true;
  private joined = false;

  constructor(earlier: Iterable<ActiveRound>) {
    this.earlier = new Set(earlier);
  }

  isCurrent = (): boolean => this.current;

  hasEarlier = (): boolean => this.earlier.size > 0;

  waitForEarlier = async (): Promise<boolean> => {
    if (!this.current || !this.hasEarlier()) return this.current;
    await new Promise<void>((resolve) => { this.settled.add(resolve); });
    return this.current && !this.joined;
  };

  isWaiting(): boolean {
    return this.settled.size > 0;
  }

  join(): void {
    this.joined = true;
  }

  cancel(): void {
    this.current = false;
    this.release();
  }

  settleEarlier(round: ActiveRound): void {
    if (this.earlier.delete(round) && this.earlier.size === 0) this.release();
  }

  private release(): void {
    for (const resolve of this.settled) resolve();
    this.settled.clear();
  }
}

export class PeerRecoveryScheduler {
  private readonly runPeer: (deviceId: string, round: PeerRecoveryRound) => Promise<PeerRecoveryResult>;
  private readonly leadAfterCancel: boolean;
  private readonly isPriorityPeer?: PeerRecoverySchedulerOptions['isPriorityPeer'];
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
    run: (deviceId: string, round: PeerRecoveryRound) => Promise<PeerRecoveryResult>,
    options: PeerRecoverySchedulerOptions = {},
  ) {
    this.runPeer = run;
    this.onError = options.onError;
    this.leadAfterCancel = options.leadAfterCancel ?? false;
    this.isPriorityPeer = options.isPriorityPeer;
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
    if (entry.running) {
      entry.rerun = true;
      entry.round?.join();
      this.publishActiveDeviceIds();
      return;
    }
    this.enqueue(deviceId, entry);
  }

  requestMany(deviceIds: Iterable<string>): void {
    const priority = this.isPriorityPeer;
    if (!priority) {
      for (const deviceId of deviceIds) this.request(deviceId);
      return;
    }
    const batch = [...deviceIds];
    const selected = batch.findIndex(priority);
    if (selected > 0) batch.unshift(...batch.splice(selected, 1));
    for (const deviceId of batch) this.request(deviceId);
  }

  cancel(deviceId: string, resetAttempt = true): void {
    const entry = this.entries.get(deviceId);
    if (!entry) return;
    entry.generation += 1;
    entry.rerun = false;
    if (resetAttempt) entry.retryAttempt = 0;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (this.queued.delete(deviceId)) {
      const index = this.queue.indexOf(deviceId);
      if (index >= 0) this.queue.splice(index, 1);
    }
    entry.phase = 'idle';
    entry.round?.cancel();
    if (this.leadAfterCancel) {
      entry.round = null;
      entry.running = false;
    }
    this.publishActiveDeviceIds();
  }

  cancelWaiting(deviceId: string): void {
    if (this.entries.get(deviceId)?.round?.isWaiting()) this.cancel(deviceId, false);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.cancelAll(true);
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
    this.cancelAll(true);
    for (const [deviceId, entry] of this.entries) {
      if (entry.unsettled.size === 0) this.entries.delete(deviceId);
    }
  }

  getSnapshot(deviceId: string): PeerRecoverySnapshot {
    const entry = this.entries.get(deviceId);
    return {
      deviceId,
      phase: entry?.phase ?? 'idle',
      retryAttempt: entry?.retryAttempt ?? 0,
    };
  }

  private cancelAll(resetAttempts: boolean): void {
    this.queue.length = 0;
    this.queued.clear();
    for (const [deviceId] of this.entries) this.cancel(deviceId, resetAttempts);
  }

  private getOrCreateEntry(deviceId: string): PeerRecoveryEntry {
    let entry = this.entries.get(deviceId);
    if (!entry) {
      entry = {
        phase: 'idle',
        generation: 0,
        running: false,
        round: null,
        unsettled: new Set(),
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
    if (this.paused) return;
    for (;;) {
      const eligible = (id: string) => this.active < this.maxConcurrent || Boolean(this.entries.get(id)?.unsettled.size);
      const priority = this.isPriorityPeer;
      const preferred = priority ? this.queue.findIndex(id => eligible(id) && priority(id)) : -1;
      const index = preferred >= 0 ? preferred : this.queue.findIndex(eligible);
      if (index < 0) return;
      const [deviceId] = this.queue.splice(index, 1) as [string];
      this.queued.delete(deviceId);
      const entry = this.entries.get(deviceId);
      if (!entry || entry.phase !== 'queued' || entry.running) continue;
      this.start(deviceId, entry);
    }
  }

  private start(deviceId: string, entry: PeerRecoveryEntry): void {
    const generation = entry.generation;
    entry.phase = 'running';
    entry.running = true;
    entry.rerun = false;
    const round = new ActiveRound(entry.unsettled);
    if (entry.unsettled.size === 0) this.active += 1;
    entry.unsettled.add(round);
    entry.round = round;

    let run: Promise<PeerRecoveryResult>;
    try {
      run = this.runPeer(deviceId, round);
    } catch (error) {
      try {
        this.onError?.(deviceId, error);
      } catch {
      }
      this.finish(deviceId, entry, round, generation, { retry: true });
      return;
    }
    void run.then(
      (result) => this.finish(deviceId, entry, round, generation, result),
      (error: unknown) => {
        try {
          this.onError?.(deviceId, error);
        } catch {
        }
        this.finish(deviceId, entry, round, generation, { retry: true });
      },
    );
  }

  private finish(
    deviceId: string,
    entry: PeerRecoveryEntry,
    round: ActiveRound,
    generation: number,
    result: PeerRecoveryResult,
  ): void {
    if (entry.generation === generation && !entry.rerun) {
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
          if (entry.generation !== generation) return;
          this.enqueue(deviceId, entry);
        }, delay);
        if (this.unrefRetryTimers) {
          (entry.retryTimer as unknown as { unref?: () => void }).unref?.();
        }
      }
    }
    entry.unsettled.delete(round);
    if (entry.unsettled.size === 0) this.active -= 1;
    for (const later of entry.unsettled) later.settleEarlier(round);
    if (entry.round === round) {
      entry.round = null;
      entry.running = false;
      if (entry.rerun) {
        entry.rerun = false;
        this.enqueue(deviceId, entry);
      }
    }
    this.drain();
    this.publishActiveDeviceIds();
  }
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}
