import type { PushOwnerStamp } from '@cindy/device-link';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

export interface SessionActivityItem {
  payload: unknown;
  ownerStamp?: PushOwnerStamp;
  requiresOrcaWorkerActivity?: true;
}

export class SessionActivityPushStage {
  private readonly pending = new Map<string, SessionActivityItem>();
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
    this.pending.delete(key);
    this.pending.set(key, item);
    while (this.pending.size > this.maxKeys) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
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
