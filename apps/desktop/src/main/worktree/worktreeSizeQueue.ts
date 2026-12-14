import os from 'node:os';

const CACHE_TTL_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const BUSY_RETRY_MS = 10_000;
const BACKGROUND_INTERVAL_MS = 250;
const MAX_LOAD_PER_CPU = 1.2;
const MAX_CACHE_ENTRIES = 4_096;

export type WorktreeSizeMode = 'background' | 'manual' | 'before-removal';

interface Size {
  bytes: number;
  approximate: boolean;
}

export interface WorktreeSizeEstimate extends Size {
  measuredAt: number;
}

export async function measureWorktreeSize(
  mode: WorktreeSizeMode,
  platform: NodeJS.Platform,
  du: () => Promise<Size | null>,
  walk: () => Promise<Size>,
): Promise<Size | null> {
  if (platform === 'win32') return walk();
  const measured = await du();
  return measured ?? (mode === 'background' ? null : walk());
}

interface CachedSize {
  identity: string;
  estimate: WorktreeSizeEstimate | null;
  refreshAfter: number;
}

interface Job {
  key: string;
  directory: string;
  identity: string;
  mode: WorktreeSizeMode;
  promise: Promise<WorktreeSizeEstimate | null>;
  complete(estimate: WorktreeSizeEstimate | null): void;
}

interface Dependencies {
  identify(directory: string): Promise<string | null>;
  measure(directory: string, mode: WorktreeSizeMode): Promise<Size | null>;
  isBusy?(): boolean;
  now?(): number;
}

export function isWorktreeMeasurementBusy(): boolean {
  return os.loadavg()[0] / Math.max(1, os.availableParallelism()) >= MAX_LOAD_PER_CPU;
}

export class WorktreeSizeQueue {
  private readonly cache = new Map<string, CachedSize>();
  private readonly background = new Map<string, Job>();
  private readonly manual = new Map<string, Job>();
  private running: Job | null = null;
  private invalidatedRunning: Job | null = null;
  private timer: NodeJS.Timeout | undefined;
  private nextBackgroundAt = 0;

  constructor(private readonly deps: Dependencies) {}

  async read(key: string, directory: string, mode: WorktreeSizeMode): Promise<WorktreeSizeEstimate | null> {
    const identity = await this.deps.identify(directory);
    const previous = this.cache.get(key);
    if (previous && previous.identity !== identity) this.cache.delete(key);
    if (!identity) return null;

    const cached = previous?.identity === identity ? previous : undefined;
    if (mode === 'manual' && cached) cached.refreshAfter = 0;
    if (mode !== 'manual' && cached && cached.refreshAfter > this.now()) return cached.estimate;

    let queued = this.manual.get(key) ?? this.background.get(key);
    if (queued && queued.identity !== identity) {
      this.manual.delete(key);
      this.background.delete(key);
      queued.complete(null);
      queued = undefined;
    }
    if (!queued && this.running?.key === key && this.running.identity === identity &&
      this.invalidatedRunning !== this.running) {
      queued = this.running;
    }
    if (!queued) {
      let complete!: Job['complete'];
      const promise = new Promise<WorktreeSizeEstimate | null>((resolve) => { complete = resolve; });
      queued = { key, directory, identity, mode, promise, complete };
      const queue = mode === 'background' ? this.background : this.manual;
      queue.set(key, queued);
    } else if (queued !== this.running && mode !== 'background' && queued.mode === 'background') {
      this.background.delete(key);
      queued.mode = mode;
      this.manual.set(key, queued);
    }
    this.pump();
    return mode === 'background' ? cached?.estimate ?? null : queued.promise;
  }

  markStale(key: string): void {
    const cached = this.cache.get(key);
    if (cached) cached.refreshAfter = 0;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.cache.clear();
    else this.cache.delete(key);
    for (const queue of [this.background, this.manual]) {
      for (const [jobKey, job] of queue) {
        if (key !== undefined && key !== jobKey) continue;
        queue.delete(jobKey);
        job.complete(null);
      }
    }
    if (key === undefined || key === this.running?.key) this.invalidatedRunning = this.running;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private pump(): void {
    if (this.running) return;
    const manual = this.manual.values().next().value;
    if (this.timer && !manual) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (manual) {
      this.manual.delete(manual.key);
      void this.run(manual);
      return;
    }
    const next = this.background.values().next().value;
    if (!next) return;
    const busy = (this.deps.isBusy ?? isWorktreeMeasurementBusy)();
    const delay = busy ? BUSY_RETRY_MS : Math.max(0, this.nextBackgroundAt - this.now());
    if (delay > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, delay);
      this.timer.unref();
      return;
    }
    this.background.delete(next.key);
    void this.run(next);
  }

  private staleEstimate(job: Job): WorktreeSizeEstimate | null | undefined {
    const cached = this.cache.get(job.key);
    return cached?.identity === job.identity ? cached.estimate : undefined;
  }

  private async run(job: Job): Promise<void> {
    this.running = job;
    let estimate: WorktreeSizeEstimate | null = null;
    try {
      if (await this.deps.identify(job.directory) !== job.identity) return;
      const value = await this.deps.measure(job.directory, job.mode);
      if (await this.deps.identify(job.directory) !== job.identity || this.invalidatedRunning === job) return;
      const now = this.now();
      estimate = value ? { ...value, measuredAt: now } : null;
      const previous = this.staleEstimate(job);
      this.cache.delete(job.key);
      this.cache.set(job.key, {
        identity: job.identity,
        estimate: estimate ?? previous ?? null,
        refreshAfter: now + (estimate ? CACHE_TTL_MS : RETRY_AFTER_FAILURE_MS),
      });
      if (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    } catch {
      estimate = null;
    } finally {
      job.complete(estimate);
      this.running = null;
      this.invalidatedRunning = null;
      this.nextBackgroundAt = this.now() + BACKGROUND_INTERVAL_MS;
      this.pump();
    }
  }
}
