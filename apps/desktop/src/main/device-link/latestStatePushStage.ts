import type { PushOwnerStamp } from '@cindy/device-link';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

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

export class LatestStatePushStage {
  private readonly pending = new Map<string, LatestStatePush>();
  private readonly pacer: PushStagePacer;

  constructor(
    readonly ownerStamp: PushOwnerStamp | undefined,
    private readonly writable: () => boolean,
    private readonly send: (item: LatestStatePush, isCurrent: () => boolean) => Promise<void>,
    private readonly failed: (item: LatestStatePush, error: unknown) => void,
    canParkOnStall: () => boolean = () => true,
  ) {
    this.pacer = new PushStagePacer(
      LATEST_STATE_PUSH_DELAY_MS,
      LATEST_STATE_PUSH_DELAY_MS,
      () => this.pending.size > 0,
      writable,
      () => this.drain(),
      canParkOnStall,
    );
  }

  enqueue(key: string, item: LatestStatePush): void {
    if (this.pacer.isDisposed) return;
    this.pending.delete(key);
    this.pending.set(key, item);
    this.pacer.onEnqueue();
  }

  nudge(): void {
    this.pacer.nudge();
  }

  get size(): number {
    return this.pending.size;
  }

  get hasActiveTimer(): boolean {
    return this.pacer.hasActiveTimer;
  }

  dispose(): void {
    this.pacer.dispose();
    this.pending.clear();
  }

  private async drain(): Promise<void> {
    if (!this.pacer.beginDrain()) return;
    let sentCount = 0;
    try {
      for (let count = 0; count < LATEST_STATE_PUSH_DRAIN_BATCH && this.pending.size > 0; count++) {
        if (this.pacer.isDisposed || !this.writable()) break;
        const [key, item] = this.pending.entries().next().value!;
        const isCurrent = () => !this.pacer.isDisposed && this.pending.get(key) === item;
        try {
          await this.send(item, isCurrent);
        } catch (error) {
          if (isTransientPushError(error)) break;
          this.failed(item, error);
        }
        if (isCurrent()) {
          this.pending.delete(key);
          sentCount += 1;
        }
      }
    } finally {
      this.pacer.finishDrain(sentCount);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
