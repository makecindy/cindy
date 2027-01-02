import {
  PLUGIN_USAGE_BATCH_MAX_BYTES, PLUGIN_USAGE_BATCH_MAX_ITEMS, PLUGIN_USAGE_MAX_AGE_MS,
} from '@cindy/plugin-protocol';

const SERVICE_INTERVAL_MS = 5000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_ITEMS = 4096;
const MAX_BYTES = 2 * 1024 * 1024;

export type ReceiptTime = { wall: number; monotonic: number };
export type UsageGuard = (() => void) & { remainingMs?: () => number };
export type ReceiptMode = 'install' | 'operation' | 'usage';
export type UsageJob = {
  root?: string;
  mode?: ReceiptMode;
  oldest?: ReceiptTime;
  retry?: boolean;
  at: number;
  run(): void | Promise<void>;
};
export type ReleaseSlot = () => void;

export function receiptTime(wall = Date.now(), now = Date.now()): ReceiptTime {
  return { wall, monotonic: performance.now() - Math.max(0, now - wall) };
}

export function earlierReceipt(a: ReceiptTime, b: ReceiptTime): ReceiptTime {
  if (a.wall <= b.wall && a.monotonic <= b.monotonic) return a;
  if (b.wall <= a.wall && b.monotonic <= a.monotonic) return b;
  return { wall: Math.min(a.wall, b.wall), monotonic: Math.min(a.monotonic, b.monotonic) };
}

export function remainingReceiptMs(time: ReceiptTime, now = Date.now()): number {
  return PLUGIN_USAGE_MAX_AGE_MS - Math.max(now - time.wall, performance.now() - time.monotonic);
}

export function receiptGuard(check: () => void, remaining: () => number): UsageGuard {
  const guard = () => {
    check();
    if (remaining() < 0) throw new Error('Plugin usage receipt expired');
  };
  return Object.assign(guard, { remainingMs: remaining });
}

export function takeReceiptBatch<T>(items: Iterable<T>, payload: (item: T) => object, envelope: object): T[] {
  const rows: T[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(envelope));
  for (const row of items) {
    if (rows.length === PLUGIN_USAGE_BATCH_MAX_ITEMS) break;
    const added = Buffer.byteLength(JSON.stringify(payload(row))) + (rows.length ? 1 : 0);
    if (bytes + added > PLUGIN_USAGE_BATCH_MAX_BYTES) break;
    rows.push(row);
    bytes += added;
  }
  return rows;
}

export function receiptError(error: unknown): { permanent: boolean; retryAt?: number } {
  const { statusCode, retryAt } = (error ?? {}) as { statusCode?: number; retryAt?: number };
  return {
    permanent: statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 413,
    retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
  };
}

export function receiptBackoff(attempt: number, jitter = Math.random): number {
  const delay = Math.min(30_000 * 2 ** Math.min(attempt, 5), 600_000);
  return delay + Math.floor(jitter() * Math.min(30_000, delay / 10));
}

export class PluginUsageSendScheduler {
  private readonly jobs = new Map<object, UsageJob>();
  private readonly serviceReady = new Map<string, number>();
  private readonly installStreak = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Infinity;
  private running?: { mode?: ReceiptMode; done: Promise<void> };
  private items = 0;
  private bytes = 0;

  reserve(bytes: number): ReleaseSlot | undefined {
    if (this.items >= MAX_ITEMS || this.bytes + bytes > MAX_BYTES) {
      for (const [key, job] of this.jobs) {
        if (!job.oldest || remainingReceiptMs(job.oldest) >= 0) continue;
        this.jobs.delete(key);
        void job.run();
      }
      if (this.items >= MAX_ITEMS || this.bytes + bytes > MAX_BYTES) return;
    }
    this.items++;
    this.bytes += bytes;
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      this.items--;
      this.bytes -= bytes;
    };
  }

  scheduleExpiry(key: object, time: ReceiptTime, run: () => void): void {
    const prior = this.jobs.get(key)?.oldest;
    const oldest = prior ? earlierReceipt(prior, time) : time;
    if (oldest === prior) return;
    this.schedule(key, { oldest, at: performance.now() + remainingReceiptMs(oldest) + 1, run });
  }

  schedule(key: object, job: UsageJob): void {
    this.jobs.set(key, job);
    const at = this.due(job);
    if (at >= this.timerAt) return;
    this.arm(at);
  }

  cancel(key: object): void {
    if (!this.jobs.delete(key)) return;
    if (!this.jobs.size) this.arm(Infinity);
  }

  startPost(root: string, mode: ReceiptMode): void {
    this.serviceReady.set(root, performance.now() + SERVICE_INTERVAL_MS);
    const streak = this.installStreak.get(root) ?? 0;
    this.installStreak.set(root, mode === 'install' ? Math.min(2, streak + 1) : 0);
  }

  pause(root: string, delay: number, retryAt?: number): void {
    const now = performance.now();
    this.serviceReady.set(root, Math.max(this.serviceReady.get(root) ?? 0, now + delay, now + (retryAt ?? 0) - Date.now()));
  }

  private due(job: UsageJob): number {
    const sendAt = job.root ? this.running ? Infinity : Math.max(job.at, this.serviceReady.get(job.root) ?? 0) : job.at;
    return sendAt;
  }

  private arm(at: number): void {
    if (at === this.timerAt && this.timer) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    if (Number.isFinite(at)) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.timerAt = Infinity;
        this.drain();
      }, Math.min(MAX_TIMEOUT_MS, Math.max(0, Math.ceil(at - performance.now()))));
      this.timer.unref?.();
    }
  }

  private scheduleNearest(): void {
    let at = Infinity;
    for (const job of this.jobs.values()) at = Math.min(at, this.due(job));
    this.arm(at);
  }

  get activeUsage(): Promise<void> | undefined {
    return this.running?.mode === 'usage' ? this.running.done : undefined;
  }

  async flushUsage(key: object, onlyReady: boolean): Promise<boolean> {
    const job = this.jobs.get(key);
    if (this.running || !job?.root || job.mode !== 'usage') return false;
    const delay = (this.serviceReady.get(job.root) ?? 0) - performance.now();
    if (delay > 0) {
      if (onlyReady || delay > SERVICE_INTERVAL_MS) return false;
      await new Promise<void>(resolve => setTimeout(resolve, Math.ceil(delay)).unref?.());
    } else await this.run(key, job);
    return true;
  }

  private run(key: object, job: UsageJob): Promise<void> {
    this.jobs.delete(key);
    const done = Promise.resolve().then(job.run).catch(() => {}).finally(() => {
      this.running = undefined;
      this.scheduleNearest();
    });
    this.running = { mode: job.mode, done };
    return done;
  }

  private drain(): void {
    const now = performance.now();
    for (const [root, at] of this.serviceReady) {
      if (at + 600_000 < now) {
        this.serviceReady.delete(root);
        this.installStreak.delete(root);
      }
    }
    let send: [object, UsageJob] | undefined;
    for (const [key, job] of this.jobs) {
      if (this.due(job) > now) continue;
      if (!job.root) {
        this.jobs.delete(key);
        void job.run();
        continue;
      }
      const priority = (candidate: UsageJob) => candidate.mode !== 'install' ? 1
        : (this.installStreak.get(candidate.root!) ?? 0) < 2 ? 2 : 0;
      const prior = send?.[1];
      if (!prior || priority(job) > priority(prior) || priority(job) === priority(prior) &&
          (job.at < prior.at || job.at === prior.at && prior.retry && !job.retry)) send = [key, job];
    }
    if (send && !this.running) void this.run(...send);
    this.scheduleNearest();
  }
}

export type ReceiptRow<T> = { item: T; time: ReceiptTime; release(): void };

export class FrozenUsagePacket<T extends { eventId: string }> {
  private failures = 0;
  private at = performance.now();
  private controller?: AbortController;

  constructor(
    private rows: ReceiptRow<T>[],
    private readonly scheduler: PluginUsageSendScheduler,
    private readonly root: string,
    private readonly mode: ReceiptMode,
    private readonly check: () => void,
    private readonly send: (items: T[], signal: AbortSignal, guard: UsageGuard) => Promise<ReadonlySet<string>>,
    private readonly done: () => void,
    private readonly jitter = Math.random,
    private readonly retryReady?: (signal: AbortSignal, guard: UsageGuard) => Promise<boolean>,
  ) {}

  start(inSendSlot = false): void | Promise<void> {
    this.rows = this.rows.filter(row => {
      if (remainingReceiptMs(row.time) >= 0) return true;
      row.release();
      return false;
    });
    this.scheduler.cancel(this);
    this.scheduler.cancel(this.expiry);
    if (!this.rows.length) { this.done(); return; }
    const oldest = this.rows.reduce((time, row) => earlierReceipt(time, row.time), this.rows[0]!.time);
    this.scheduler.scheduleExpiry(this.expiry, oldest, () => this.start());
    if (!this.controller) {
      if (inSendSlot) return this.attempt(oldest);
      this.scheduler.schedule(this, { root: this.root, mode: this.mode, retry: this.failures > 0, at: this.at, run: () => this.attempt(oldest) });
    }
  }

  private readonly expiry = {};

  clear(matches: (row: ReceiptRow<T>) => boolean): void {
    const removed = this.rows.filter(matches);
    if (!removed.length) return;
    for (const row of removed) row.release();
    this.rows = this.rows.filter(row => !matches(row));
    this.controller?.abort();
    if (!this.rows.length) {
      this.scheduler.cancel(this);
      this.scheduler.cancel(this.expiry);
      this.done();
    } else if (!this.controller) this.start();
  }

  private async attempt(oldest: ReceiptTime): Promise<void> {
    if (!this.rows.length) return;
    const controller = new AbortController();
    this.controller = controller;
    const attempted = this.rows;
    const guard = receiptGuard(() => {
      controller.signal.throwIfAborted();
      this.check();
    }, () => remainingReceiptMs(oldest));
    try {
      this.check();
    } catch {
      this.clear(() => true);
      this.controller = undefined;
      return;
    }
    try {
      if (remainingReceiptMs(oldest) < 0) return;
      guard();
      if (this.failures && this.retryReady) {
        const ready = await this.retryReady(controller.signal, guard);
        guard();
        if (!ready) {
          this.at = performance.now() + receiptBackoff(this.failures++, this.jitter);
          return;
        }
      }
      this.scheduler.startPost(this.root, this.mode);
      const terminal = await this.send(attempted.map(row => row.item), controller.signal, guard);
      guard();
      this.rows = this.rows.filter(row => {
        if (!terminal.has(row.item.eventId)) return true;
        row.release();
        return false;
      });
      if (this.rows.length) this.at = performance.now() + receiptBackoff(this.failures++, this.jitter);
    } catch (error) {
      const { permanent, retryAt } = receiptError(error);
      if (permanent || controller.signal.aborted && !this.rows.length) {
        for (const row of this.rows) row.release();
        this.rows = [];
      } else {
        const delay = receiptBackoff(this.failures++, this.jitter);
        this.at = performance.now() + delay;
        if (retryAt !== undefined || (error as { statusCode?: number } | null)?.statusCode === 429) {
          this.scheduler.pause(this.root, delay, retryAt);
        }
      }
    } finally {
      this.controller = undefined;
      this.scheduler.cancel(this.expiry);
      this.start();
    }
  }
}
