import type { PushOwnerStamp } from '@cindy/device-link';
import { DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT, isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

const MAX_VISIBILITY_RETRIES = 2;

function isVisibilityReadFailure(error: unknown): boolean {
  return isDbTransportOutcomeUnknown(error) || (typeof error === 'object' && error !== null && 'code' in error
    && (error.code === DB_RPC_CANCELLED || error.code === DB_TRANSPORT_NOT_SENT));
}

export interface SessionActivityItem {
  payload: unknown;
  ownerStamp?: PushOwnerStamp;
  requiresOrcaWorkerActivity?: true;
}

export class SessionActivityPushStage {
  private readonly pending = new Map<string, SessionActivityItem>();
  private readonly visibilityRetries = new WeakMap<SessionActivityItem, number>();
  // Updates keep a session's send position, so capacity eviction must go by
  // last-update order instead of map order, or a fresh state could be dropped.
  private readonly enqueuedAt = new WeakMap<SessionActivityItem, number>();
  private enqueueSeq = 0;
  private readonly pacer: PushStagePacer;

  constructor(
    private readonly maxKeys: number,
    retryDelayMs: number,
    private readonly writable: () => boolean,
    private readonly canDeliver: (key: string, item: SessionActivityItem) => boolean,
    private readonly send: (key: string, item: SessionActivityItem, isCurrent: () => boolean) => void | Promise<void>,
    private readonly failed: (item: SessionActivityItem, error: unknown) => void,
    canParkOnStall: () => boolean = () => true,
  ) {
    this.pacer = new PushStagePacer(
      retryDelayMs,
      retryDelayMs,
      () => this.pending.size > 0,
      writable,
      () => this.drain(),
      canParkOnStall,
    );
  }

  enqueue(key: string, item: SessionActivityItem): void {
    if (this.pacer.isDisposed) return;
    this.pending.set(key, item);
    this.enqueuedAt.set(item, ++this.enqueueSeq);
    while (this.pending.size > this.maxKeys) {
      const stalest = this.stalestKey();
      if (stalest === undefined) break;
      this.pending.delete(stalest);
    }
    if (this.pacer.canDrainImmediately()) {
      const canWrite = this.writable();
      if (this.pacer.isDisposed) return;
      if (canWrite) {
        void this.drain();
        return;
      }
      this.pacer.onEnqueueWithWritable(false);
      return;
    }
    this.pacer.onEnqueue();
  }

  nudge(): void {
    this.pacer.nudge();
  }

  delete(key: string): boolean {
    const removed = this.pending.delete(key);
    if (removed && this.pending.size === 0) this.pacer.onEmpty();
    return removed;
  }

  hasItem(predicate: (item: SessionActivityItem) => boolean): boolean {
    for (const item of this.pending.values()) {
      if (predicate(item)) return true;
    }
    return false;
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

  private stalestKey(): string | undefined {
    let stalest: string | undefined;
    let stalestSeq = Infinity;
    for (const [key, item] of this.pending) {
      const seq = this.enqueuedAt.get(item) ?? 0;
      if (seq < stalestSeq) {
        stalest = key;
        stalestSeq = seq;
      }
    }
    return stalest;
  }

  private moveToBack(key: string): void {
    const latest = this.pending.get(key);
    if (!latest) return;
    this.pending.delete(key);
    this.pending.set(key, latest);
  }

  private async drain(): Promise<void> {
    if (!this.pacer.beginDrain()) return;
    let sentCount = 0;
    try {
      while (this.pending.size > 0) {
        if (this.pacer.isDisposed || !this.writable()) break;
        const next = this.pending.entries().next().value as [string, SessionActivityItem] | undefined;
        if (!next) break;
        const [key, item] = next;
        if (!this.canDeliver(key, item)) {
          this.pending.delete(key);
          continue;
        }
        const isCurrent = () => !this.pacer.isDisposed && this.pending.get(key) === item;
        try {
          const pending = this.send(key, item, isCurrent);
          if (pending) await pending;
        } catch (error) {
          if (isTransientPushError(error)) break;
          if (isVisibilityReadFailure(error)) {
            const retries = this.visibilityRetries.get(item) ?? 0;
            if (!isCurrent() || retries < MAX_VISIBILITY_RETRIES) {
              if (isCurrent()) this.visibilityRetries.set(item, retries + 1);
              this.moveToBack(key);
              break;
            }
          }
          this.failed(item, error);
        }
        if (isCurrent()) {
          this.pending.delete(key);
          sentCount += 1;
        } else {
          this.moveToBack(key);
        }
      }
    } finally {
      this.pacer.finishDrain(sentCount);
    }
  }
}
