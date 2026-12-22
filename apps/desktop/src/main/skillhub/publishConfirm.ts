import { randomUUID } from 'node:crypto';

import {
  acceptedSkillPublishDecision,
  type SkillPublishConfirmDecision,
  type SkillPublishConfirmEvent,
  type SkillPublishConfirmRequest,
} from '../../shared/skillhubPublishConfirm.js';

const CONFIRM_TIMEOUT_MS = 30 * 60_000;

type Broadcast = (event: SkillPublishConfirmEvent) => boolean;

interface Pending {
  send: Broadcast;
  resolve: (decision: SkillPublishConfirmDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SkillPublishConfirmBridge {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly timeoutMs = CONFIRM_TIMEOUT_MS) {}

  request(
    request: Omit<SkillPublishConfirmRequest, 'requestId'>,
    send: Broadcast,
  ): Promise<SkillPublishConfirmDecision> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, { confirmed: false }), this.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, timer, send });
      let delivered = false;
      try {
        delivered = send({ ...request, requestId });
      } finally {
        if (!delivered) this.settle(requestId, { confirmed: false });
      }
    });
  }

  resolve(requestId: string, raw: { confirmed: unknown; audience?: unknown }): boolean {
    if (!this.pending.has(requestId)) return false;
    this.settle(requestId, acceptedSkillPublishDecision(raw));
    return true;
  }

  cancelAll(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, { confirmed: false });
  }

  private settle(requestId: string, decision: SkillPublishConfirmDecision): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(decision);
    pending.send({ kind: 'settled', requestId });
  }
}
