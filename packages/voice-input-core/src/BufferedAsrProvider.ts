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

  constructor(inner: AsrProvider) {
    this.inner = inner;
  }

  get recover(): (() => Promise<void>) | undefined {
    const innerRecover = this.inner.recover;
    if (typeof innerRecover !== 'function') return undefined;
    return () => innerRecover.call(this.inner);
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
        await this.inner.start();
      } catch (error) {
        if (token === this.runToken) {
          this.startSettled = true;
          this.buffer = [];
        }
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
    if (this.startPromise && !this.startSettled) return;
    await this.inner.stop();
  }

  async dispose(): Promise<void> {
    await this.inner.dispose?.();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.inner.onEvent((event) => {
      if (this.drainingPriorRun) return;
      callback(event);
    });
  }
}
