import { DeviceLinkError, type PushOwnerStamp } from '@cindy/device-link';

export function latestStatePushKey(channel: string, payload: unknown): string | null {
  switch (channel) {
    case 'maker:schedule:event': {
      const type = isRecord(payload) ? payload.type : undefined;
      if (type === 'runtime-state') return `${channel}#runtime-state`;
      if (type === 'silenced' || type === 'notified') {
        const scheduleId = isRecord(payload) && typeof payload.scheduleId === 'string'
          ? payload.scheduleId.trim()
          : '';
        return scheduleId ? `${channel}#notice#${scheduleId}` : `${channel}#notice`;
      }
      return null;
    }
    case 'usage:claude-subscription-changed':
    case 'usage:codex-account-changed':
    case 'usage:claude-account-changed':
    case 'usage:xai-subscription-changed':
    case 'usage:xai-rate-limit-changed':
      return channel;
    case 'usage:codex-provider-account-changed':
    case 'usage:subscription-provider-account-changed':
    case 'usage:xai-provider-rate-limit-changed': {
      const providerId = isRecord(payload) ? payload.providerId : undefined;
      return typeof providerId === 'string' && providerId ? `${channel}#${providerId}` : null;
    }
    default:
      return null;
  }
}

export interface LatestStatePush {
  channel: string;
  payload: unknown;
}

export const LATEST_STATE_PUSH_DELAY_MS = 250;
const LATEST_STATE_PUSH_DRAIN_BATCH = 8;
const STALL_FAST_PROBES = 9;
const STALL_MAX_PROBES = 14;
const STALL_UNNOTIFIED_POLL_MS = 5_000;
const RETRY_CODES = new Set(['BACKPRESSURE', 'NOT_CONNECTED', 'LINK_NOT_OPEN']);

export class LatestStatePushStage {
  private readonly pending = new Map<string, LatestStatePush>();
  private consecutiveStalls = 0;
  private parkedOnStall = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDelayMs: number | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  private nudgedWhileDraining = false;
  private draining = false;
  private disposed = false;

  constructor(
    readonly ownerStamp: PushOwnerStamp | undefined,
    private readonly writable: () => boolean,
    private readonly send: (item: LatestStatePush, isCurrent: () => boolean) => Promise<void>,
    private readonly failed: (item: LatestStatePush, error: unknown) => void,
    private readonly canParkOnStall: () => boolean = () => true,
  ) {}

  enqueue(key: string, item: LatestStatePush): void {
    if (this.disposed) return;
    this.pending.delete(key);
    this.pending.set(key, item);
    if (this.writable()) {
      this.parkedOnStall = false;
      this.consecutiveStalls = 0;
      if (this.draining) {
        this.nudgedWhileDraining = true;
        return;
      }
      this.scheduleAtMost(LATEST_STATE_PUSH_DELAY_MS);
      return;
    }
    if (this.parkedOnStall) {
      if (this.canParkOnStall()) return;
      this.parkedOnStall = false;
    }
    this.schedule(this.nextDelayMs());
  }

  nudge(): void {
    if (this.disposed || this.pending.size === 0) return;
    if (!this.writable()) return;
    this.parkedOnStall = false;
    this.consecutiveStalls = 0;
    if (this.draining) {
      this.nudgedWhileDraining = true;
      return;
    }
    this.scheduleAtMost(LATEST_STATE_PUSH_DELAY_MS);
  }

  get size(): number {
    return this.pending.size;
  }

  get hasActiveTimer(): boolean {
    return this.timer !== null || this.nudgeTimer !== null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.nudgedWhileDraining = false;
    this.pending.clear();
    this.consecutiveStalls = 0;
    this.parkedOnStall = false;
  }

  private nextDelayMs(): number {
    if (this.consecutiveStalls <= STALL_FAST_PROBES) return LATEST_STATE_PUSH_DELAY_MS;
    if (this.consecutiveStalls >= STALL_MAX_PROBES) return STALL_UNNOTIFIED_POLL_MS;
    const exp = this.consecutiveStalls - STALL_FAST_PROBES;
    return Math.min(4_000, LATEST_STATE_PUSH_DELAY_MS * 2 ** exp);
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
    if (this.disposed || this.timer || this.draining || this.pending.size === 0 || this.parkedOnStall) return;
    this.timerDelayMs = delayMs;
    this.timer = setTimeout(() => {
      this.clearTimers();
      void this.drain();
    }, delayMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private scheduleAtMost(delayMs: number): void {
    if (this.disposed || this.draining || this.pending.size === 0 || this.parkedOnStall) return;
    if (!this.timer) {
      this.schedule(delayMs);
      return;
    }
    if (this.timerDelayMs !== null && this.timerDelayMs > delayMs && !this.nudgeTimer) {
      this.nudgeTimer = setTimeout(() => {
        this.clearTimers();
        void this.drain();
      }, delayMs);
      (this.nudgeTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  private async drain(): Promise<void> {
    if (this.disposed || this.draining) return;
    this.draining = true;
    let sentCount = 0;
    try {
      for (let count = 0; count < LATEST_STATE_PUSH_DRAIN_BATCH && this.pending.size > 0; count++) {
        if (this.disposed || !this.writable()) break;
        const [key, item] = this.pending.entries().next().value!;
        const isCurrent = () => !this.disposed && this.pending.get(key) === item;
        try {
          await this.send(item, isCurrent);
        } catch (error) {
          if (error instanceof DeviceLinkError && RETRY_CODES.has(error.code)) break;
          this.failed(item, error);
        }
        if (isCurrent()) {
          this.pending.delete(key);
          sentCount += 1;
        }
      }
    } finally {
      const wasNudged = this.nudgedWhileDraining;
      this.nudgedWhileDraining = false;
      this.draining = false;
      if (this.disposed || this.pending.size === 0) {
        this.consecutiveStalls = 0;
        this.parkedOnStall = false;
      } else if (sentCount > 0 || (wasNudged && this.writable())) {
        this.consecutiveStalls = 0;
        this.parkedOnStall = false;
        this.schedule(LATEST_STATE_PUSH_DELAY_MS);
      } else {
        this.consecutiveStalls += 1;
        if (this.consecutiveStalls >= STALL_MAX_PROBES && this.canParkOnStall()) {
          this.parkedOnStall = true;
        } else {
          this.schedule(this.nextDelayMs());
        }
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
