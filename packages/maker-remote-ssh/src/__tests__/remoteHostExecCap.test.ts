import { describe, it, expect } from 'vitest';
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
