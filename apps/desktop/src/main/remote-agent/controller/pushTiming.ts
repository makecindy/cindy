import type { InvokeRequestTiming } from '@cindy/device-link';

export class PushTiming {
  private attempts = 0;
  private gateWaitMs = 0;
  private retryWaitMs = 0;
  private lastEnd?: number;
  private longest?: { invokeMs: number; samples: number; request?: InvokeRequestTiming };

  beginAttempt() {
    const queuedAt = performance.now();
    if (this.lastEnd !== undefined) this.retryWaitMs += queuedAt - this.lastEnd;
    let invokedAt: number | undefined;
    let samples = 0;
    let request: InvokeRequestTiming | undefined;
    return {
      enter: () => {
        this.attempts++;
        invokedAt = performance.now();
        return {
          onRequestTiming: (timing: InvokeRequestTiming) => {
            samples++;
            request = timing;
          },
        };
      },
      finish: () => {
        const end = performance.now();
        this.lastEnd = end;
        this.gateWaitMs += (invokedAt ?? end) - queuedAt;
        if (invokedAt === undefined) return;
        const invokeMs = end - invokedAt;
        if (!this.longest || this.longest.invokeMs < invokeMs) {
          this.longest = { invokeMs, samples, request: samples === 1 ? request : undefined };
        }
      },
    };
  }

  snapshot(queuedFrames: number) {
    if (this.lastEnd === undefined) return undefined;
    const request = this.longest?.request;
    return {
      queuedFrames, attempts: this.attempts, gateWaitMs: Math.round(this.gateWaitMs),
      retryWaitMs: Math.round(this.retryWaitMs), maxInvokeMs: this.longest ? Math.round(this.longest.invokeMs) : null,
      requestSamples: this.longest?.samples ?? 0, requestOutcome: request?.outcome ?? 'unknown',
      admissionMs: request?.admissionMs ?? null, requestMs: request?.elapsedMs ?? null,
      firstWriteWaitMs: request?.firstWriteWaitMs ?? null,
      afterFirstWriteMs: request?.afterFirstWriteMs ?? null, firstWriteToAckMs: request?.firstWriteToAckMs ?? null,
      lastWritePath: request?.lastWritePath ?? 'unknown', writes: request?.writes ?? null,
    };
  }
}
