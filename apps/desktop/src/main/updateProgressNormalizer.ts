import type { ProgressEvent } from './downloader/index';

const IPC_THROTTLE_MS = 200;

export interface ProgressNormalizerOptions {
  onIpc: (progress: number) => void;
}

export class ProgressNormalizer {
  private lastEmittedProgress = 0;
  private lastEmitAt = 0;
  private readonly onIpc: (progress: number) => void;

  constructor(opts: ProgressNormalizerOptions) {
    this.onIpc = opts.onIpc;
  }

  handle(e: ProgressEvent): void {
    let raw: number;
    if (e.percent !== null && Number.isFinite(e.percent)) {
      raw = e.percent;
    } else {
      const mb = e.loaded / (1024 * 1024);
      raw = Math.min(95, Math.log10(mb + 1) * 30);
    }

    const clamped = Math.max(0, Math.min(100, Math.round(raw)));

    const next = Math.max(this.lastEmittedProgress, clamped);

    const now = Date.now();
    const goingUp = next > this.lastEmittedProgress;
    const reached100 = next === 100 && this.lastEmittedProgress < 100;
    if (!goingUp && !reached100) return;
    if (reached100 || now - this.lastEmitAt >= IPC_THROTTLE_MS) {
      this.lastEmittedProgress = next;
      this.lastEmitAt = now;
      this.onIpc(next);
    } else {
      this.lastEmittedProgress = next;
    }
  }

  flush(): void {
    this.lastEmitAt = Date.now();
    this.onIpc(this.lastEmittedProgress);
  }

  reset(): void {
    this.lastEmittedProgress = 0;
    this.lastEmitAt = 0;
  }

  getCurrent(): number {
    return this.lastEmittedProgress;
  }
}
