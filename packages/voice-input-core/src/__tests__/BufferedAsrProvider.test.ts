import { describe, expect, it, vi } from 'vitest';
import { BufferedAsrProvider } from '../BufferedAsrProvider';
import type { AsrEvent, AsrProvider } from '../types';

class GatedInnerProvider implements AsrProvider {
  appended: ArrayBuffer[] = [];
  startCalls = 0;
  stopCalls = 0;
  flushCalls = 0;
  disposeCalls = 0;
  recover?: () => Promise<void>;
  private callback: (event: AsrEvent) => void = () => {};
  private releases: Array<() => void> = [];
  private fails: Array<(error: Error) => void> = [];

  async start(): Promise<void> {
    this.startCalls += 1;
    await new Promise<void>((resolve, reject) => {
      this.releases.push(resolve);
      this.fails.push(reject);
    });
    this.callback({ type: 'connected', at: Date.now() });
  }

  resolveStart(): void {
    this.fails = [];
    this.releases.splice(0).forEach((release) => release());
  }

  failStart(error: Error): void {
    this.releases = [];
    this.fails.splice(0).forEach((fail) => fail(error));
  }

  slowStop = false;
  private stopReleases: Array<() => void> = [];

  async stop(): Promise<void> {
    this.stopCalls += 1;
    if (this.slowStop) {
      await new Promise<void>((resolve) => {
        this.stopReleases.push(resolve);
      });
    }
    this.callback({ type: 'disconnected', at: Date.now() });
  }

  resolveStops(): void {
    this.stopReleases.splice(0).forEach((release) => release());
  }

  appendAudio(chunk: ArrayBuffer): void {
    this.appended.push(chunk);
  }

  async flushAudio(): Promise<void> {
    this.flushCalls += 1;
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }
}

const buf = (byte: number): ArrayBuffer => new Uint8Array([byte]).buffer;

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('BufferedAsrProvider', () => {
  it('buffers audio during the handshake and replays it in order once start resolves', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);

    const startPromise = provider.start();
    const a = buf(1);
    const b = buf(2);
    provider.appendAudio(a);
    provider.appendAudio(b);
    expect(inner.appended).toEqual([]);

    inner.resolveStart();
    await startPromise;
    expect(inner.appended).toEqual([a, b]);

    const c = buf(3);
    provider.appendAudio(c);
    expect(inner.appended).toEqual([a, b, c]);
  });

  it('flushAudio waits for the in-flight handshake so buffered audio is replayed before the flush', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);

    const startPromise = provider.start();
    const a = buf(9);
    provider.appendAudio(a);

    let flushed = false;
    const flushPromise = provider.flushAudio().then(() => {
      flushed = true;
    });
    await settle();
    expect(flushed).toBe(false);
    expect(inner.flushCalls).toBe(0);

    inner.resolveStart();
    await startPromise;
    await flushPromise;
    expect(inner.appended).toEqual([a]);
    expect(inner.flushCalls).toBe(1);
  });

  it('stop during the handshake returns immediately, discards the buffer, and tears the inner provider down when the handshake settles', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);

    const startPromise = provider.start();
    provider.appendAudio(buf(1));

    await provider.stop();
    expect(inner.stopCalls).toBe(0);

    inner.resolveStart();
    await startPromise;
    expect(inner.appended).toEqual([]);
    expect(inner.stopCalls).toBe(1);

    provider.appendAudio(buf(2));
    await provider.flushAudio();
    expect(inner.appended).toEqual([]);
    expect(inner.flushCalls).toBe(0);
  });

  it('propagates start failure, drops the buffer, and keeps flushAudio a no-op', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);

    const startPromise = provider.start();
    provider.appendAudio(buf(1));
    inner.failStart(new Error('connect failed'));

    await expect(startPromise).rejects.toThrow('connect failed');
    await provider.flushAudio();
    expect(inner.appended).toEqual([]);
    expect(inner.flushCalls).toBe(0);

    await provider.stop();
    expect(inner.stopCalls).toBe(1);
  });

  it('closes an abandoned in-flight handshake before starting the next run', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);

    const firstStart = provider.start();
    provider.appendAudio(buf(1));
    await provider.stop();

    const secondStart = provider.start();
    const a = buf(2);
    provider.appendAudio(a);
    expect(inner.startCalls).toBe(1);

    inner.resolveStart();
    await firstStart;
    await settle();
    expect(inner.stopCalls).toBe(1);
    expect(inner.startCalls).toBe(2);

    inner.resolveStart();
    await secondStart;
    expect(inner.stopCalls).toBe(1);
    expect(inner.appended).toEqual([a]);
  });

  it('gates a retry on the abandoned teardown completing instead of racing it', async () => {
    const inner = new GatedInnerProvider();
    inner.slowStop = true;
    const provider = new BufferedAsrProvider(inner);

    const firstStart = provider.start();
    await provider.stop();
    inner.resolveStart();
    await settle();
    expect(inner.stopCalls).toBe(1);

    const secondStart = provider.start();
    await settle();
    expect(inner.startCalls).toBe(1);

    inner.resolveStops();
    await firstStart;
    await settle();
    inner.resolveStops();
    await settle();
    expect(inner.startCalls).toBe(2);

    inner.resolveStart();
    await secondStart;
  });

  it('mutes teardown events from a drained prior handshake so they cannot kill the new run', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);
    const events: AsrEvent[] = [];
    provider.onEvent((event) => events.push(event));

    const firstStart = provider.start();
    await provider.stop();
    const secondStart = provider.start();

    inner.resolveStart();
    await firstStart;
    await settle();
    expect(events).toEqual([]);

    inner.resolveStart();
    await secondStart;
    expect(events.map((event) => event.type)).toEqual(['connected']);
  });

  it('exposes recover only while the inner provider does', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);
    expect(typeof provider.recover).toBe('undefined');

    let recovered = 0;
    inner.recover = async () => {
      recovered += 1;
    };
    expect(typeof provider.recover).toBe('function');
    await provider.recover?.();
    expect(recovered).toBe(1);
  });

  it('renews the shared cap 60 seconds after the last attempt and counts retries across windows', async () => {
    vi.useFakeTimers();
    try {
      const inner = new GatedInnerProvider();
      inner.recover = vi.fn(async () => undefined);
      const provider = new BufferedAsrProvider(inner, 3);
      const start = provider.start();
      inner.resolveStart();
      await start;
      for (let attempt = 1; attempt <= 3; attempt++) {
        await vi.advanceTimersByTimeAsync(10_000);
        await provider.recover!();
      }
      await vi.advanceTimersByTimeAsync(59_999);
      expect(provider.recover).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(provider.recover).toBeTypeOf('function');
      for (let attempt = 1; attempt <= 3; attempt++) {
        const pending = provider.recover!();
        expect(provider.recover!()).toBe(pending);
        await pending;
      }
      expect(provider.recover).toBeUndefined();
      expect(inner.recover).toHaveBeenCalledTimes(6);
      expect(provider.retryCount).toBe(6);
      await provider.stop();
      const restart = provider.start();
      inner.resolveStart();
      await restart;
      expect(provider.retryCount).toBe(0);
      expect(provider.recover).toBeTypeOf('function');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards events and dispose to the inner provider', async () => {
    const inner = new GatedInnerProvider();
    const provider = new BufferedAsrProvider(inner);
    const events: AsrEvent[] = [];
    provider.onEvent((event) => events.push(event));

    const startPromise = provider.start();
    inner.resolveStart();
    await startPromise;
    expect(events.map((event) => event.type)).toEqual(['connected']);

    await provider.dispose();
    expect(inner.disposeCalls).toBe(1);
  });
});
