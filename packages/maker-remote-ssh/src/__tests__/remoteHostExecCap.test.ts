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
});
