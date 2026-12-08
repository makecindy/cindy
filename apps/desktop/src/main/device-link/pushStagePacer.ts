import { DeviceLinkError } from '@cindy/device-link';

export const PUSH_STAGE_RETRY_CODES: ReadonlySet<string> = new Set([
  'BACKPRESSURE',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
]);

export function isTransientPushError(error: unknown): boolean {
  return error instanceof DeviceLinkError && PUSH_STAGE_RETRY_CODES.has(error.code);
}

const STALL_FAST_PROBES = 9;
const STALL_MAX_PROBES = 14;
const STALL_MAX_BACKOFF_MS = 4_000;
const STALL_UNNOTIFIED_POLL_MS = 5_000;

export class PushStagePacer {
  private consecutiveStalls = 0;
  private parkedOnStall = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDelayMs: number | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private nudgedWhileDraining = false;
  private draining = false;
  private disposed = false;

  constructor(
    private readonly baseDelayMs: number,
    private readonly fastRetryMs: number,
    private readonly hasPending: () => boolean,
    private readonly writable: () => boolean,
    private readonly onDrain: () => Promise<void>,
    private readonly canParkOnStall: () => boolean = () => true,
  ) {}

  get isDraining(): boolean {
    return this.draining;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get hasActiveTimer(): boolean {
    return this.timer !== null || this.nudgeTimer !== null;
  }

  canDrainImmediately(): boolean {
    return !this.disposed
      && !this.draining
      && this.consecutiveStalls === 0
      && !this.parkedOnStall
      && !this.hasActiveTimer;
  }

  onEnqueue(): void {
    if (this.disposed || !this.hasPending()) return;
    const canWrite = this.writable();
    if (this.disposed) return;
    this.onEnqueueWithWritable(canWrite);
  }

  onEnqueueWithWritable(canWrite: boolean): void {
    if (this.disposed || !this.hasPending()) return;
    if (canWrite) {
      this.wakeWritable();
      return;
    }
    if (this.parkedOnStall) {
      if (this.canParkOnStall() || this.disposed || !this.hasPending()) return;
      this.parkedOnStall = false;
    }
    if (!this.draining) this.schedule(this.nextDelayMs());
  }

  nudge(): void {
    if (this.disposed || !this.hasPending()) return;
    const canWrite = this.writable();
    if (this.disposed || !this.hasPending()) return;
    if (canWrite) {
      this.wakeWritable();
      return;
    }
    if (!this.parkedOnStall) return;
    if (this.canParkOnStall() || this.disposed || !this.hasPending()) return;
    this.parkedOnStall = false;
    if (!this.draining) this.schedule(this.nextDelayMs());
  }

  onEmpty(): void {
    if (this.disposed || this.hasPending()) return;
    this.clearTimers();
    this.nudgedWhileDraining = false;
    this.consecutiveStalls = 0;
    this.parkedOnStall = false;
  }

  beginDrain(): boolean {
    if (this.disposed || this.draining) return false;
    this.clearTimers();
    this.draining = true;
    return true;
  }

  finishDrain(sentCount: number): void {
    const wasNudged = this.nudgedWhileDraining;
    this.nudgedWhileDraining = false;
    this.draining = false;
    if (this.disposed || !this.hasPending()) {
      this.consecutiveStalls = 0;
      this.parkedOnStall = false;
    } else if (sentCount > 0 || (wasNudged && this.writable())) {
      if (this.disposed) return;
      this.consecutiveStalls = 0;
      this.parkedOnStall = false;
      this.schedule(this.baseDelayMs);
    } else {
      if (this.disposed) return;
      this.consecutiveStalls += 1;
      if (this.consecutiveStalls >= STALL_MAX_PROBES && this.canParkOnStall()) {
        if (this.disposed || !this.hasPending()) return;
        this.parkedOnStall = true;
      } else {
        if (this.disposed) return;
        this.schedule(this.nextDelayMs());
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.nudgedWhileDraining = false;
    this.consecutiveStalls = 0;
    this.parkedOnStall = false;
  }

  private wakeWritable(): void {
    this.parkedOnStall = false;
    this.consecutiveStalls = 0;
    if (this.draining) {
      this.nudgedWhileDraining = true;
      return;
    }
    this.scheduleAtMost(this.baseDelayMs);
  }

  private nextDelayMs(): number {
    if (this.consecutiveStalls === 0) return this.baseDelayMs;
    if (this.consecutiveStalls <= STALL_FAST_PROBES) return this.fastRetryMs;
    if (this.consecutiveStalls >= STALL_MAX_PROBES) return STALL_UNNOTIFIED_POLL_MS;
    const exp = this.consecutiveStalls - STALL_FAST_PROBES;
    return Math.min(STALL_MAX_BACKOFF_MS, this.fastRetryMs * 2 ** exp);
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.nudgeTimer) {
      clearTimeout(this.nudgeTimer);
      this.nudgeTimer = null;
    }
    this.timerDelayMs = null;
  }

  private schedule(delayMs: number): void {
    if (this.disposed || this.timer || this.draining || !this.hasPending() || this.parkedOnStall) return;
    this.timerDelayMs = delayMs;
    this.timer = setTimeout(() => {
      this.clearTimers();
      void this.onDrain();
    }, delayMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private scheduleAtMost(delayMs: number): void {
    if (this.disposed || this.draining || !this.hasPending() || this.parkedOnStall) return;
    if (!this.timer) {
      this.schedule(delayMs);
      return;
    }
    if (this.timerDelayMs !== null && this.timerDelayMs > delayMs && !this.nudgeTimer) {
      this.nudgeTimer = setTimeout(() => {
        this.clearTimers();
        void this.onDrain();
      }, delayMs);
      (this.nudgeTimer as unknown as { unref?: () => void }).unref?.();
    }
  }
}
