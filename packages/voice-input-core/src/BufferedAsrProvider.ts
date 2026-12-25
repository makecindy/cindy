import { AsrRecoveryWindow } from './asrRecoveryWindow';
import type { AsrEvent, AsrProvider, AudioTrace } from './types';

type BufferedChunk = {
  chunk: ArrayBuffer;
  trace?: AudioTrace;
};

export class BufferedAsrProvider implements AsrProvider {
  private readonly inner: AsrProvider;
  private buffer: BufferedChunk[] = [];
  private ready = false;
  private aborted = false;
  private startPromise: Promise<void> | null = null;
  private startSettled = false;
  private runToken = 0;
  private drainingPriorRun = false;

  private startup?: AbortController;
  private recovery?: Promise<void>;
  private readonly recoveryWindow: AsrRecoveryWindow;
  private totalAttempts = 0;
  private interrupted = false;

  constructor(inner: AsrProvider, maxAttempts = Infinity) {
    this.inner = inner;
    this.recoveryWindow = new AsrRecoveryWindow(maxAttempts);
  }

  get activeProviderKind() {
    return this.inner.activeProviderKind;
  }

  get retryCount(): number {
    return this.totalAttempts;
  }

  interrupt(): void {
    this.interrupted = true;
    if (!this.ready) {
      this.aborted = true;
      this.buffer = [];
      this.startup?.abort();
    } else {
      this.inner.interrupt?.();
    }
  }

  get recover(): (() => Promise<void>) | undefined {
    const innerRecover = this.inner.recover;
    if (this.interrupted || this.aborted || typeof innerRecover !== 'function') return undefined;
    if (!this.recovery && !this.recoveryWindow.available) return undefined;
    return () => {
      if (this.recovery) return this.recovery;
      this.recoveryWindow.recordAttempt();
      this.totalAttempts++;
      const recovery = innerRecover.call(this.inner).finally(() => {
        if (this.recovery === recovery) this.recovery = undefined;
      });
      this.recovery = recovery;
      return recovery;
    };
  }

  get rotateSession(): (() => Promise<void>) | undefined {
    const innerRotate = this.inner.rotateSession;
    if (typeof innerRotate !== 'function') return undefined;
    return () => innerRotate.call(this.inner);
  }

  start(): Promise<void> {
    this.runToken += 1;
    const token = this.runToken;
    this.buffer = [];
    this.ready = false;
    this.aborted = false;
    this.interrupted = false;
    this.recoveryWindow.reset();
    this.totalAttempts = 0;
    this.recovery = undefined;
    const startup = new AbortController();
    this.startup = startup;
    const priorStartPromise = this.startPromise && !this.startSettled ? this.startPromise : null;
    this.startSettled = false;
    this.startPromise = (async () => {
      if (priorStartPromise) {
        this.drainingPriorRun = true;
        await priorStartPromise.catch(() => undefined);
        await this.inner.stop().catch(() => undefined);
        if (token !== this.runToken) return;
        this.drainingPriorRun = false;
      }
      try {
        if (startup.signal.aborted) {
          this.startSettled = true;
          return;
        }
        await this.inner.start({ signal: startup.signal });
      } catch (error) {
        if (token === this.runToken) {
          this.startSettled = true;
          this.buffer = [];
        }
        if (startup.signal.aborted) return;
        throw error;
      }
      if (token !== this.runToken) return;
      if (this.aborted) {
        this.buffer = [];
        await this.inner.stop().catch(() => undefined);
        if (token === this.runToken) this.startSettled = true;
        return;
      }
      this.startSettled = true;
      this.ready = true;
      const buffered = this.buffer;
      this.buffer = [];
      for (const entry of buffered) this.inner.appendAudio(entry.chunk, entry.trace);
    })();
    return this.startPromise;
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (this.aborted) return;
    if (this.ready) {
      this.inner.appendAudio(chunk, trace);
      return;
    }
    this.buffer.push({ chunk, trace });
  }

  async flushAudio(): Promise<void> {
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    if (!this.ready || this.aborted) return;
    await this.inner.flushAudio();
  }

  async stop(): Promise<void> {
    this.aborted = true;
    this.buffer = [];
    if (this.startPromise && !this.startSettled) {
      this.startup?.abort();
      return;
    }
    await this.inner.stop();
  }

  async dispose(): Promise<void> {
    this.startup?.abort();
    await this.inner.dispose?.();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.inner.onEvent((event) => {
      if (this.aborted || this.drainingPriorRun) return;
      callback(event);
    });
  }
}
