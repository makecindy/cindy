import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import { RemoteHost } from '../RemoteHost.js';
import type { HostConfig } from '../types.js';

class FakeChannel extends EventEmitter {
  stderr = new EventEmitter();
  signals: string[] = [];
  closed = false;

  signal(sig: string): void {
    this.signals.push(sig);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit('close', null, null));
  }

  write(): void {}
  end(): void {}
}

const HOST_CONFIG: HostConfig = {
  id: 'test-host',
  hostname: '10.0.0.1',
  port: 22,
  user: 'deploy',
  authMethod: 'agent',
  source: 'manual',
  managedByCindy: false,
};

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeHostWithFakeExec(): { host: RemoteHost; channels: FakeChannel[] } {
  const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
  const channels: FakeChannel[] = [];
  const fakeClient = {
    exec: (
      _cmd: string,
      _opts: unknown,
      cb: (err: Error | undefined, channel: FakeChannel) => void,
    ) => {
      const ch = new FakeChannel();
      channels.push(ch);
      queueMicrotask(() => cb(undefined, ch));
    },
  };
  (host as unknown as { status: string }).status = 'ready';
  (host as unknown as { client: unknown }).client = fakeClient;
  return { host, channels };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe('RemoteHost.execStream setup admission', () => {
  it('does not dispatch when the admission check fails', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const retired = new Error('lease retired');
    await expect(host.execStream('probe', { beforeDispatch() { throw retired; } })).rejects.toBe(retired);
    expect(channels).toHaveLength(0);
  });

  it('stops the command and rejects when the open callback throws', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const broken = new Error('callback failed');
    await expect(host.execStream('probe', { onOpen() { throw broken; } })).rejects.toBe(broken);
    expect(channels[0]?.signals).toEqual(['TERM']);
    expect(channels[0]?.closed).toBe(true);
  });

  it('rejects on abort before the channel opens and closes a late channel', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const retirement = new AbortController();
    const retired = new Error('lease retired');
    const pending = host.execStream('probe', { signal: retirement.signal });
    expect(channels).toHaveLength(1);
    retirement.abort(retired);
    await expect(pending).rejects.toBe(retired);
    expect(channels[0]?.signals).toEqual(['TERM']);
    expect(channels[0]?.closed).toBe(true);
  });
});

describe('RemoteHost.exec maxOutputBytes', () => {
  it('caps stdout at the byte limit, tears down the command, resolves truncated', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const pending = host.exec('cat big.log', { maxOutputBytes: 10 });
    await flushMicrotasks();
    const ch = channels[0];

    ch.emit('data', Buffer.from('0123456789ABCDEF'));
    const result = await pending;

    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe('0123456789');
    expect(ch.signals).toContain('TERM');
    expect(ch.closed).toBe(true);
  });

  it('stops buffering further chunks after the cap', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const pending = host.exec('yes', { maxOutputBytes: 4 });
    await flushMicrotasks();
    const ch = channels[0];

    ch.emit('data', Buffer.from('aaaa'));
    ch.emit('data', Buffer.from('bbbb'));
    const result = await pending;

    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe('aaaa');
  });

  it('caps stderr independently from stdout', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const pending = host.exec('noisy', { maxOutputBytes: 5 });
    await flushMicrotasks();
    const ch = channels[0];

    ch.emit('data', Buffer.from('out'));
    ch.stderr.emit('data', Buffer.from('0123456789'));
    const result = await pending;

    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe('out');
    expect(result.stderr).toBe('01234');
  });

  it('without maxOutputBytes keeps legacy unbounded behavior (no truncated flag)', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const pending = host.exec('probe --version');
    await flushMicrotasks();
    const ch = channels[0];

    ch.emit('data', Buffer.from('v1.2.3\n'));
    ch.emit('close', 0, null);
    const result = await pending;

    expect(result.truncated).toBeUndefined();
    expect(result.stdout).toBe('v1.2.3\n');
    expect(result.exitCode).toBe(0);
    expect(ch.signals).toEqual([]);
  });

  it('output exactly at the cap is kept intact without teardown', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const pending = host.exec('probe', { maxOutputBytes: 4 });
    await flushMicrotasks();
    const ch = channels[0];

    ch.emit('data', Buffer.from('abcd'));
    ch.emit('close', 0, null);
    const result = await pending;

    expect(result.truncated).toBeUndefined();
    expect(result.stdout).toBe('abcd');
    expect(ch.signals).toEqual([]);
  });
});

describe('RemoteHost.execStream listener snapshot dispatch', () => {
  it('does not invoke an onDrain listener registered synchronously during a drain callback in the same round', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const stream = await host.execStream('cat');
    const ch = channels[0];

    let firstCalls = 0;
    let secondCalls = 0;
    let unsubscribeFirst: (() => void) | null = null;
    unsubscribeFirst = stream.onDrain(() => {
      firstCalls += 1;
      unsubscribeFirst?.();
      stream.onDrain(() => {
        secondCalls += 1;
      });
    });

    ch.emit('drain');
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(0);

    ch.emit('drain');
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(1);
  });

  it('snapshots stdout, stderr, error, and close listeners during dispatch', async () => {
    const { host, channels } = makeHostWithFakeExec();
    const stream = await host.execStream('cat');
    const ch = channels[0];

    let lateStdoutBytes = 0;
    let lateStdout = 0;
    let lateStderr = 0;
    let lateError = 0;
    let lateClose = 0;

    stream.onStdoutBytes(() => {
      stream.onStdoutBytes(() => { lateStdoutBytes += 1; });
    });
    stream.onStdout(() => {
      stream.onStdout(() => { lateStdout += 1; });
    });
    stream.onStderr(() => {
      stream.onStderr(() => { lateStderr += 1; });
    });
    stream.onError(() => {
      stream.onError(() => { lateError += 1; });
    });
    stream.onClose(() => {
      stream.onClose(() => { lateClose += 1; });
    });

    ch.emit('data', Buffer.from('hello'));
    ch.stderr.emit('data', Buffer.from('warn'));
    ch.emit('error', new Error('boom'));
    ch.emit('close', 0, null);

    expect(lateStdoutBytes).toBe(0);
    expect(lateStdout).toBe(0);
    expect(lateStderr).toBe(0);
    expect(lateError).toBe(0);
    expect(lateClose).toBe(0);
  });
});

describe('RemoteHost.exec deadline', () => {
  afterEach(() => vi.useRealTimers());

  function readyHost() {
    vi.useFakeTimers();
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    type Callback = (error?: Error, channel?: FakeChannel) => void;
    const callbacks: Callback[] = [];
    const client = {
      exec: vi.fn((_cmd: string, _opts: unknown, cb: Callback) => { callbacks.push(cb); }),
      end: vi.fn(),
    };
    Object.assign(host, { status: 'ready', client });
    return { host, callbacks, client };
  }

  it.each([undefined, 50])('times out before a channel opens without a signal (timeoutMs=%s)', async timeoutMs => {
    const h = readyHost();
    const label = 'probe without signal';
    const budget = timeoutMs ?? 60_000;
    const failure = vi.fn();
    const pending = h.host.exec('probe', { timeoutMs, label }).catch(failure);
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(failure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toHaveBeenCalledExactlyOnceWith(new Error(`${label} timed out after ${budget}ms`));
    await pending;
    const next = h.host.exec('next');
    const channel = new FakeChannel();
    h.callbacks[1]!(undefined, channel);
    channel.emit('close', 0, null);
    await expect(next).resolves.toMatchObject({ exitCode: 0 });
    expect(h.client.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('terminates a channel that opened near the end of the original budget', async () => {
    const h = readyHost();
    const channel = new FakeChannel();
    const close = vi.spyOn(channel, 'close');
    const failure = vi.fn();
    const pending = h.host.exec('slow', { timeoutMs: 50, label: 'slow command' }).catch(failure);
    await vi.advanceTimersByTimeAsync(45);
    h.callbacks[0]!(undefined, channel);
    await vi.advanceTimersByTimeAsync(4);
    expect(failure).not.toHaveBeenCalled();
    expect(channel.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toHaveBeenCalledExactlyOnceWith(new Error('slow command timed out after 50ms'));
    await pending;
    expect(channel.signals).toEqual(['TERM']);
    expect(close).toHaveBeenCalledOnce();
    expect(channel.eventNames()).toEqual([]);
    expect(channel.stderr.eventNames()).toEqual([]);
    expect(h.client.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a channel arriving after the deadline without calling input hooks or writing', async () => {
    const h = readyHost();
    const channel = new FakeChannel();
    const close = vi.spyOn(channel, 'close');
    const write = vi.spyOn(channel, 'write');
    const end = vi.spyOn(channel, 'end');
    const beforeInput = vi.fn();
    const failure = vi.fn();
    const pending = h.host.exec('late', { timeoutMs: 50, input: 'payload', beforeInput }).catch(failure);
    await vi.advanceTimersByTimeAsync(51);
    expect(failure).toHaveBeenCalledExactlyOnceWith(new Error('exec timed out after 50ms'));
    h.callbacks[0]!(undefined, channel);
    await pending;
    expect(channel.signals).toEqual(['TERM']);
    expect(close).toHaveBeenCalledOnce();
    expect(beforeInput).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(channel.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['abort', 'admission', 'dispatch', 'close'] as const)('cleans up when %s settles first', async outcome => {
    const h = readyHost();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const error = new Error(outcome);
    const channel = new FakeChannel();
    const close = vi.spyOn(channel, 'close');
    const fulfilled = vi.fn();
    const rejected = vi.fn();
    if (outcome === 'dispatch') h.client.exec.mockImplementationOnce((_cmd, _opts, callback) => {
      h.callbacks.push(callback);
      callback(error);
    });
    const pending = h.host.exec('early', {
      signal: controller.signal, timeoutMs: 50,
      beforeDispatch() { if (outcome === 'admission') throw error; },
    }).then(fulfilled, rejected);

    if (outcome === 'abort') controller.abort(error);
    if (outcome === 'close') {
      h.callbacks[0]!(undefined, channel);
      channel.emit('close', 0, null);
    }
    await pending;
    if (outcome === 'admission') expect(h.client.exec).not.toHaveBeenCalled();
    const late = new FakeChannel();
    h.callbacks[0]?.(undefined, late);
    await vi.advanceTimersByTimeAsync(51);
    if (outcome === 'close') {
      expect(fulfilled).toHaveBeenCalledExactlyOnceWith({ stdout: '', stderr: '', exitCode: 0, signal: null });
      expect(rejected).not.toHaveBeenCalled();
    } else {
      expect(rejected).toHaveBeenCalledExactlyOnceWith(error);
      expect(fulfilled).not.toHaveBeenCalled();
    }
    expect(removed).toHaveBeenCalledExactlyOnceWith('abort', expect.any(Function));
    expect(channel.eventNames()).toEqual([]);
    expect(channel.stderr.eventNames()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(late.closed).toBe(outcome !== 'admission');
    expect(h.client.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  class DeferredCloseChannel extends EventEmitter {
    stderr = new EventEmitter();
    signals: string[] = [];
    closed = false;

    signal(sig: string): void {
      this.signals.push(sig);
    }

    close(): void {
      this.closed = true;
    }

    write(): void {
      return;
    }

    end(): void {
      return;
    }
  }

  it('absorbs post-abort and post-timeout channel errors without uncaught exceptions and settles once with original reason', async () => {
    const h = readyHost();
    const controller = new AbortController();
    const abortReason = new Error('caller cancelled');
    const abortCh = new DeferredCloseChannel();
    const abortSettled = vi.fn();
    const abortPending = h.host.exec('abort-cmd', { signal: controller.signal, timeoutMs: 50 }).catch(abortSettled);
    h.callbacks[0]!(undefined, abortCh as unknown as FakeChannel);
    controller.abort(abortReason);
    expect(() => abortCh.emit('error', new Error('stdin EPIPE after abort'))).not.toThrow();
    await abortPending;
    expect(abortSettled).toHaveBeenCalledExactlyOnceWith(abortReason);
    expect(abortCh.closed).toBe(true);
    expect(abortCh.stderr.eventNames()).toEqual([]);
    abortCh.emit('close', null, null);
    expect(abortCh.eventNames()).toEqual([]);

    const timeoutCh = new DeferredCloseChannel();
    const timeoutSettled = vi.fn();
    const timeoutPending = h.host.exec('timeout-cmd', { timeoutMs: 50, label: 'slow-op' }).catch(timeoutSettled);
    h.callbacks[1]!(undefined, timeoutCh as unknown as FakeChannel);
    await vi.advanceTimersByTimeAsync(50);
    expect(() => timeoutCh.emit('error', new Error('channel error after timeout'))).not.toThrow();
    await timeoutPending;
    expect(timeoutSettled).toHaveBeenCalledExactlyOnceWith(new Error('slow-op timed out after 50ms'));
    expect(timeoutCh.closed).toBe(true);
    expect(timeoutCh.stderr.eventNames()).toEqual([]);
    timeoutCh.emit('close', null, null);
    expect(timeoutCh.eventNames()).toEqual([]);
  });

  it('absorbs immediate error on a late-opening channel after deadline or abort and closes the channel', async () => {
    const h = readyHost();
    const failure = vi.fn();
    const pending = h.host.exec('late-err', { timeoutMs: 50, label: 'late-op' }).catch(failure);
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    const lateCh = new DeferredCloseChannel();
    const origClose = lateCh.close.bind(lateCh);
    lateCh.close = () => {
      origClose();
      lateCh.emit('error', new Error('sync error during late close'));
    };
    expect(() => h.callbacks[0]!(undefined, lateCh as unknown as FakeChannel)).not.toThrow();
    expect(() => lateCh.emit('error', new Error('async error right after late close'))).not.toThrow();
    expect(lateCh.signals).toEqual(['TERM']);
    expect(lateCh.closed).toBe(true);
    expect(failure).toHaveBeenCalledExactlyOnceWith(new Error('late-op timed out after 50ms'));

    lateCh.emit('close', null, null);
    expect(lateCh.eventNames()).toEqual([]);
    expect(lateCh.stderr.eventNames()).toEqual([]);
  });

  it('handles repeated errors after close initiation and keeps listener counts bounded across repeated exec calls', async () => {
    const h = readyHost();
    const ch = new DeferredCloseChannel();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const pending = h.host.exec('multi-err', { signal: controller.signal, timeoutMs: 50 }).catch((e) => e);
    h.callbacks[0]!(undefined, ch as unknown as FakeChannel);
    controller.abort(reason);

    expect(ch.closed).toBe(true);
    expect(() => ch.emit('error', new Error('first teardown error'))).not.toThrow();
    expect(() => ch.emit('error', new Error('second teardown error'))).not.toThrow();
    expect(await pending).toBe(reason);

    ch.emit('close', null, null);
    expect(ch.eventNames()).toEqual([]);
    expect(ch.stderr.eventNames()).toEqual([]);

    const sharedSignalController = new AbortController();
    for (let i = 0; i < 8; i += 1) {
      const iterCh = new DeferredCloseChannel();
      const iterPending = h.host
        .exec(`iter-${i}`, { signal: sharedSignalController.signal, timeoutMs: 50 })
        .catch((e) => e);
      h.callbacks[h.callbacks.length - 1]!(undefined, iterCh as unknown as FakeChannel);
      if (i % 2 === 0) {
        await vi.advanceTimersByTimeAsync(50);
        expect(() => iterCh.emit('error', new Error(`teardown-${i}`))).not.toThrow();
        expect(() => iterCh.emit('error', new Error(`teardown-repeat-${i}`))).not.toThrow();
        iterCh.emit('close', null, null);
      } else {
        iterCh.emit('close', 0, null);
      }
      await iterPending;
      expect(iterCh.eventNames()).toEqual([]);
      expect(iterCh.stderr.eventNames()).toEqual([]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates normal in-flight channel errors to the caller without swallowing while still absorbing a follow-up error', async () => {
    const h = readyHost();
    const ch = new DeferredCloseChannel();
    const primary = new Error('ssh stream broken');
    const pending = h.host.exec('normal-err', { timeoutMs: 50 });
    h.callbacks[0]!(undefined, ch as unknown as FakeChannel);

    ch.emit('error', primary);
    await expect(pending).rejects.toBe(primary);

    expect(() => ch.emit('error', new Error('secondary error before close'))).not.toThrow();
    ch.emit('close', null, null);
    expect(ch.eventNames()).toEqual([]);
    expect(ch.stderr.eventNames()).toEqual([]);
  });
});
