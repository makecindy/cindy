import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import os from 'node:os';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

const backgroundScope = new AsyncLocalStorage<true | AbortSignal>();

export function isWorktreeProbe(): boolean {
  return backgroundScope.getStore() !== undefined;
}

export function currentWorktreeProbeSignal(): AbortSignal | undefined {
  const scope = backgroundScope.getStore();
  return scope === true ? undefined : scope;
}

const MAX_LOAD_PER_CPU = 1.2;
const BUSY_RETRY_MS = 10_000;
const PROBE_INTERVAL_MS = 250;
const MAX_QUEUED_PROBES = 16;
const MAX_CACHE_ENTRIES = 4_096;
const VIEW_TIMEOUT_RETRY_MS = 5 * 60_000;
const MAX_INTERRUPTION_DOUBLINGS = 6;
const MAX_TIMEOUT_DOUBLINGS = 4;

export class WorktreeProbeQueue {
  private readonly pending: Array<() => Promise<void>> = [];
  private readonly idleWaiters = new Set<() => void>();
  private running = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly isBusy = () =>
    os.loadavg()[0] / Math.max(1, os.availableParallelism()) >= MAX_LOAD_PER_CPU) {}

  enqueue<T>(probe: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted || this.pending.length >= MAX_QUEUED_PROBES) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const run = AsyncResource.bind(async () => {
        signal?.removeEventListener('abort', cancel);
        try { resolve(await backgroundScope.run(signal ?? true, probe)); }
        catch (error) { reject(error); }
      });
      const cancel = () => {
        const index = this.pending.indexOf(run);
        if (index !== -1) this.pending.splice(index, 1);
        resolve(null);
        this.notifyIdle();
      };
      this.pending.push(run);
      signal?.addEventListener('abort', cancel, { once: true });
      this.pump();
    });
  }

  whenIdle(): Promise<void> {
    if (!this.running && !this.pending.length) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.add(resolve));
  }

  private notifyIdle(): void {
    if (this.running || this.pending.length) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private pump(): void {
    if (this.running || this.timer || !this.pending.length) return;
    if (this.isBusy()) {
      this.schedule(BUSY_RETRY_MS);
      return;
    }
    const next = this.pending.shift()!;
    this.running = true;
    void next().finally(() => {
      this.running = false;
      this.notifyIdle();
      this.schedule(PROBE_INTERVAL_MS);
    });
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, delay);
    this.timer.unref();
  }
}

export const worktreeProbeQueue = new WorktreeProbeQueue();

export class WorktreeProbeSubscribers {
  private readonly controller = new AbortController();
  private readonly listeners = new Map<AbortSignal, { remove: () => void; admit?: () => Promise<boolean> }>();
  private permanent = false;

  get signal(): AbortSignal { return this.controller.signal; }

  add(signal?: AbortSignal, admit?: () => Promise<boolean>): void {
    if (!signal) {
      this.permanent = true;
      return;
    }
    if (signal.aborted || this.listeners.has(signal)) return;
    const remove = () => {
      this.listeners.delete(signal);
      if (!this.permanent && !this.listeners.size) this.controller.abort(signal.reason);
    };
    this.listeners.set(signal, { remove, admit });
    signal.addEventListener('abort', remove, { once: true });
  }

  async hasAdmission(): Promise<boolean> {
    if (this.permanent) return true;
    for (const [signal, listener] of this.listeners) {
      if (!signal.aborted && (!listener.admit || await listener.admit().catch(() => false)) && !signal.aborted) return true;
    }
    return this.permanent;
  }

  detach(): void {
    for (const [signal, { remove }] of this.listeners) signal.removeEventListener('abort', remove);
    this.listeners.clear();
  }
}

export function waitForWorktreeProbe<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const cancel = () => resolve(null);
    signal.addEventListener('abort', cancel, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

interface Pending<T> {
  subscribers: WorktreeProbeSubscribers;
  promise: Promise<T | null>;
  hasStarted: () => boolean;
}

interface Entry<T> {
  identity: string;
  value: T | null;
  expiresAt: number;
  failureUntil: number;
  interruptions?: number;
  pending?: Pending<T>;
}

export class WorktreeProbeCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly queue: WorktreeProbeQueue,
    private readonly ttlMs: number | ((value: T) => number),
    private readonly retryMs: number,
    private readonly now = Date.now,
    private readonly interruptedRetryMs = 0,
  ) {}

  needsProbe(key: string, identity: string, refresh = false, retryInterrupted = false): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.identity !== identity) return true;
    const pending = entry.pending;
    const signal = pending?.subscribers.signal;
    if (pending?.hasStarted() && signal?.aborted && (signal.reason?.name === 'TimeoutError' || this.interruptedRetryMs > 0)) return false;
    return (entry.failureUntil <= this.now() || (retryInterrupted && Boolean(entry.interruptions)))
      && (refresh || entry.expiresAt <= this.now());
  }

  wouldSchedule(key: string, identity: string, refresh = false, retryInterrupted = false): boolean {
    const entry = this.entries.get(key);
    return this.needsProbe(key, identity, refresh, retryInterrupted) && (entry?.identity !== identity || !entry.pending);
  }

  read(key: string, identity: string, probe: (signal: AbortSignal, hasAdmission: () => Promise<boolean>, markAttemptStarted: () => void) => Promise<T | null | undefined>,
    { refresh = false, wait = false, cacheOnly = false, onPending, signal, freshOnly = false, admit, retryInterrupted = false }: {
      refresh?: boolean; wait?: boolean; cacheOnly?: boolean; onPending?: () => void; signal?: AbortSignal; freshOnly?: boolean; admit?: () => Promise<boolean>; retryInterrupted?: boolean;
    } = {},
  ): T | null | Promise<T | null> {
    let entry = this.entries.get(key);
    if (entry?.identity !== identity) {
      if (cacheOnly) return null;
      entry = { identity, value: null, expiresAt: 0, failureUntil: 0 };
      this.entries.set(key, entry);
    }
    const current = entry;
    if (!cacheOnly && !signal?.aborted && this.wouldSchedule(key, identity, refresh, retryInterrupted)) {
      if (refresh) current.expiresAt = 0;
      const subscribers = new WorktreeProbeSubscribers();
      subscribers.add(signal, admit);
      const shared = subscribers.signal;
      let attemptStarted = false;
      const promise = this.queue.enqueue(async () => {
        if (this.entries.get(key) !== current) return null;
        const value = await probe(shared, () => subscribers.hasAdmission(), () => { attemptStarted = true; }).catch(() => null);
        if (shared.aborted || this.entries.get(key) !== current || value === undefined) return null;
        current.interruptions = 0;
        if (value !== null) {
          current.value = value;
          current.expiresAt = this.now() + (typeof this.ttlMs === 'number' ? this.ttlMs : this.ttlMs(value));
        } else {
          current.failureUntil = this.now() + this.retryMs;
        }
        return value;
      }, shared).finally(() => {
        subscribers.detach();
        if (current.pending?.promise !== promise) return;
        const interruptions = current.interruptions ?? 0;
        if (attemptStarted && shared.reason?.name === 'TimeoutError') {
          current.failureUntil = this.now() + VIEW_TIMEOUT_RETRY_MS
            * (this.interruptedRetryMs ? 2 ** Math.min(interruptions, MAX_TIMEOUT_DOUBLINGS) : 1);
          current.interruptions = interruptions + 1;
        } else if (attemptStarted && shared.aborted && this.interruptedRetryMs) {
          current.failureUntil = this.now() + this.interruptedRetryMs * 2 ** Math.min(interruptions, MAX_INTERRUPTION_DOUBLINGS);
          current.interruptions = interruptions + 1;
        }
        current.pending = undefined;
        if (this.entries.size <= MAX_CACHE_ENTRIES) return;
        for (const [oldKey, oldEntry] of this.entries) {
          if (!oldEntry.pending) this.entries.delete(oldKey);
          if (this.entries.size <= MAX_CACHE_ENTRIES) break;
        }
      });
      current.pending = { subscribers, promise, hasStarted: () => attemptStarted };
    }
    const pending = current.pending;
    if (pending) {
      const accepting = !pending.subscribers.signal.aborted;
      if (accepting && !cacheOnly) pending.subscribers.add(signal, admit);
      if (wait) return waitForWorktreeProbe(pending.promise, signal);
      if (accepting) onPending?.();
    }
    return freshOnly && current.expiresAt <= this.now() ? null : current.value;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  lastValue(key: string): T | null {
    return this.entries.get(key)?.value ?? null;
  }

  peek(key: string, identity: string): T | null {
    const entry = this.entries.get(key);
    return entry?.identity === identity ? entry.value : null;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }
}

const macTaskPolicy = path.join('/usr', 'sbin', 'taskpolicy');
const macNice = path.join('/usr', 'bin', 'nice');
let hasTaskPolicy: boolean | undefined;

export function backgroundWorktreeCommand(command: string): { command: string; prefix: string[] } {
  if (process.platform !== 'darwin') return { command, prefix: [] };
  if (hasTaskPolicy === undefined) {
    try {
      accessSync(macTaskPolicy, constants.X_OK);
      hasTaskPolicy = true;
    } catch {
      hasTaskPolicy = false;
    }
  }
  return hasTaskPolicy
    ? { command: macTaskPolicy, prefix: ['-b', command] }
    : { command: macNice, prefix: ['-n', '10', command] };
}
