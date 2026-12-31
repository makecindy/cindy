import type { PushOwnerStamp } from '@cindy/device-link';
import { PushStagePacer, isTransientPushError } from './pushStagePacer';

export interface SessionPatch {
  sessionId: string;
  patch: Record<string, unknown>;
}

const SESSION_PATCH_STAGE_DELAY_MS = 250;
const SESSION_PATCH_STAGE_DEFAULT_MAX_KEYS = 2_048;

function isTerminalSessionPatch(item: SessionPatch): boolean {
  return item.patch.status === 'deleted' || item.patch.status === 'archived';
}

export class SessionPatchStage {
  private readonly pending = new Map<string, SessionPatch>();
  private readonly pacer: PushStagePacer;

  constructor(
    readonly ownerStamp: PushOwnerStamp | undefined,
    private readonly writable: () => boolean,
    private readonly send: (payload: SessionPatch, isCurrent: () => boolean) => Promise<void>,
    private readonly failed: (error: unknown) => void,
    canParkOnStall: () => boolean = () => true,
    private readonly maxKeys = SESSION_PATCH_STAGE_DEFAULT_MAX_KEYS,
  ) {
    this.pacer = new PushStagePacer(
      SESSION_PATCH_STAGE_DELAY_MS,
      SESSION_PATCH_STAGE_DELAY_MS,
      () => this.pending.size > 0,
      writable,
      () => this.drain(),
      canParkOnStall,
    );
  }

  enqueue(payload: SessionPatch): void {
    if (this.pacer.isDisposed) return;
    const previous = this.pending.get(payload.sessionId);
    if (!previous && this.pending.size >= this.maxKeys) {
      let evictKey: string | undefined;
      for (const [key, candidate] of this.pending) {
        if (!isTerminalSessionPatch(candidate)) {
          evictKey = key;
          break;
        }
      }
      if (evictKey === undefined) evictKey = this.pending.keys().next().value;
      if (evictKey !== undefined) this.pending.delete(evictKey);
    }
    this.pending.set(payload.sessionId, {
      sessionId: payload.sessionId,
      patch: { ...previous?.patch, ...payload.patch },
    });
    this.pacer.onEnqueue();
  }

  nudge(): void {
    this.pacer.nudge();
  }

  get size(): number { return this.pending.size; }

  get hasActiveTimer(): boolean { return this.pacer.hasActiveTimer; }

  take(sessionId: string): SessionPatch | undefined {
    const item = this.pending.get(sessionId);
    if (this.pending.delete(sessionId) && this.pending.size === 0) {
      this.pacer.onEmpty();
    }
    return item;
  }

  dispose(): void {
    this.pacer.dispose();
    this.pending.clear();
  }

  private async drain(): Promise<void> {
    if (!this.pacer.beginDrain()) return;
    let sentCount = 0;
    try {
      for (let count = 0; count < 8 && this.pending.size > 0; count++) {
        if (this.pacer.isDisposed || !this.writable()) break;
        const [key, item] = this.pending.entries().next().value!;
        const isCurrent = () => !this.pacer.isDisposed && this.pending.get(key) === item;
        try {
          await this.send(item, isCurrent);
        } catch (error) {
          if (isTransientPushError(error)) break;
          this.failed(error);
        }
        if (isCurrent()) {
          this.pending.delete(key);
          sentCount += 1;
        } else {
          const latest = this.pending.get(key);
          this.pending.delete(key);
          if (latest && !this.pacer.isDisposed) this.pending.set(key, latest);
        }
      }
    } finally {
      this.pacer.finishDrain(sentCount);
    }
  }
}
