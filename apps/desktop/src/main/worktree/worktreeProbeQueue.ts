import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import os from 'node:os';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

const backgroundScope = new AsyncLocalStorage<boolean>();

export function isWorktreeProbe(): boolean {
  return backgroundScope.getStore() === true;
}

const MAX_LOAD_PER_CPU = 1.2;
const BUSY_RETRY_MS = 10_000;
const PROBE_INTERVAL_MS = 250;
const MAX_CACHE_ENTRIES = 4_096;

export class WorktreeProbeQueue {
  private readonly pending: Array<() => Promise<void>> = [];
  private running = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly isBusy = () =>
    os.loadavg()[0] / Math.max(1, os.availableParallelism()) >= MAX_LOAD_PER_CPU) {}

  enqueue<T>(probe: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.pending.push(AsyncResource.bind(async () => {
        try { resolve(await backgroundScope.run(true, probe)); }
        catch (error) { reject(error); }
      }));
      this.pump();
    });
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

interface Entry<T> {
  identity: string;
  value: T | null;
  expiresAt: number;
  pending?: Promise<T | null>;
}

export class WorktreeProbeCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly queue: WorktreeProbeQueue,
    private readonly ttlMs: number | ((value: T) => number),
    private readonly retryMs: number,
    private readonly now = Date.now,
  ) {}

  read(key: string, identity: string, probe: () => Promise<T | null>,
    { refresh = false, wait = false, cacheOnly = false, onPending }: {
      refresh?: boolean; wait?: boolean; cacheOnly?: boolean; onPending?: () => void;
    } = {},
  ): T | null | Promise<T | null> {
    let entry = this.entries.get(key);
    if (entry?.identity !== identity) {
      if (cacheOnly) return null;
      entry = { identity, value: null, expiresAt: 0 };
      this.entries.set(key, entry);
    }
    const current = entry;
    if (refresh) current.expiresAt = 0;
    if (!cacheOnly && !current.pending && current.expiresAt <= this.now()) {
      current.pending = this.queue.enqueue(async () => {
        if (this.entries.get(key) !== current) return null;
        const value = await probe().catch(() => null);
        if (this.entries.get(key) !== current) return null;
        if (value !== null) current.value = value;
        const ttl = value === null ? this.retryMs
          : typeof this.ttlMs === 'number' ? this.ttlMs : this.ttlMs(value);
        current.expiresAt = this.now() + ttl;
        return value;
      }).finally(() => {
        current.pending = undefined;
        if (this.entries.size <= MAX_CACHE_ENTRIES) return;
        for (const [oldKey, oldEntry] of this.entries) {
          if (!oldEntry.pending) this.entries.delete(oldKey);
          if (this.entries.size <= MAX_CACHE_ENTRIES) break;
        }
      });
    }
    if (current.pending) onPending?.();
    return wait ? current.pending ?? current.value : current.value;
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
