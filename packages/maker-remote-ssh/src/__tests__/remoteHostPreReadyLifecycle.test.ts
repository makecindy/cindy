import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

class FakeClient extends EventEmitter {
  ended = false;
  destroyed = false;

  connect(): void {}
  forwardIn(): void {}
  unforwardIn(_addr: string, _port: number, cb: () => void): void {
    cb();
  }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    queueMicrotask(() => this.emit('close'));
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
  }
}

const h = vi.hoisted(() => ({
  clients: [] as FakeClient[],
  clientListeners: new Set<() => void>(),
  resolveAuth: vi.fn(async (): Promise<Record<string, unknown>> => ({ label: 'agent' })),
  createClient: vi.fn(),
}));

vi.mock('ssh2', () => ({
  Client: h.createClient.mockImplementation(() => {
    const client = new FakeClient();
    h.clients.push(client);
    for (const listener of [...h.clientListeners]) listener();
    return client;
  }),
}));

vi.mock('../credentials.js', () => ({
  resolveAuth: h.resolveAuth,
  defaultAgentEndpoint: vi.fn(() => ''),
}));

import { RemoteHost, isAuthFailure } from '../RemoteHost.js';
import type { HostConfig } from '../types.js';

const HOST_CONFIG: HostConfig = {
  id: 'pre-ready-host',
  hostname: '203.0.113.42',
  port: 2222,
  user: 'deploy',
  authMethod: 'agent',
  source: 'manual',
  managedByCindy: false,
};

function createSpyLogger() {
  const entries: Array<{ level: 'debug' | 'info' | 'warn' | 'error'; msg: string; ctx?: Record<string, unknown> }> = [];
  const record = (level: 'debug' | 'info' | 'warn' | 'error') => (msg: string, ctx?: Record<string, unknown>) => {
    entries.push({ level, msg, ctx });
  };
  return {
    entries,
    logger: {
      debug: vi.fn(record('debug')),
      info: vi.fn(record('info')),
      warn: vi.fn(record('warn')),
      error: vi.fn(record('error')),
    },
  };
}

function resetError(): Error & { code: string; level: string } {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', level: 'client-socket' });
}

function handshakeLostError(): Error & { level: string } {
  return Object.assign(new Error('Connection lost before handshake'), { level: 'protocol' });
}

function waitForClient(index: number): Promise<FakeClient> {
  const existing = h.clients[index];
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve) => {
    const onClient = () => {
      const created = h.clients[index];
      if (!created) return;
      h.clientListeners.delete(onClient);
      resolve(created);
    };
    h.clientListeners.add(onClient);
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  h.clients.length = 0;
  h.clientListeners.clear();
  h.createClient.mockClear();
  h.resolveAuth.mockImplementation(async () => ({ label: 'agent' }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteHost pre-ready vs post-ready lifecycle isolation', () => {
  it('initial connect pre-ready double error + close logs no post-ready error, keeps first error, and schedules no reconnect', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const connecting = host.connect();
      const rejection = expect(connecting).rejects.toThrow('read ECONNRESET');
      const client = await waitForClient(0);
      client.emit('connect');
      client.emit('error', resetError());
      client.emit('error', handshakeLostError());
      client.emit('close');
      await rejection;

      expect(host.snapshot()).toMatchObject({
        status: 'failed',
        lastError: 'read ECONNRESET',
      });
      expect(client.destroyed || client.ended).toBe(true);
      expect(entries.filter((e) => e.msg === 'ssh connect failed')).toHaveLength(1);
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(1);
      expect(host.getStatus()).toBe('failed');
      expect(host.retryAfterNetworkChange()).toBe(false);
    } finally {
      await host.disconnect();
    }
  });

  it('preserves dial timeout classification when Connection lost before handshake and close follow', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const connecting = host.connect();
      const rejection = expect(connecting).rejects.toMatchObject({
        code: 'SSH_HANDSHAKE_TIMEOUT',
        message: expect.stringContaining('203.0.113.42:2222'),
      });
      const client = await waitForClient(0);
      client.emit('connect');
      client.emit('error', Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' }));
      client.emit('error', handshakeLostError());
      client.emit('close');
      await rejection;

      expect(host.snapshot().status).toBe('failed');
      expect(host.snapshot().lastError).toContain('203.0.113.42:2222');
      expect(entries.filter((e) => e.msg === 'ssh connect failed')).toHaveLength(1);
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(1);
    } finally {
      await host.disconnect();
    }
  });

  it('preserves auth failure hint when a follow-up error and close arrive before ready', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const connecting = host.connect();
      const caught = connecting.then(
        () => { throw new Error('expected connect to fail'); },
        (err: Error) => err,
      );
      const client = await waitForClient(0);
      client.emit('connect');
      client.emit('handshake');
      client.emit('error', new Error('All configured authentication methods failed'));
      client.emit('error', handshakeLostError());
      client.emit('close');
      const err = await caught;

      expect(isAuthFailure(err.message)).toBe(true);
      expect(host.snapshot().status).toBe('failed');
      expect(host.snapshot().lastError).toBe(err.message);
      expect(host.snapshot().authFailure).toBeDefined();
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(1);
    } finally {
      await host.disconnect();
    }
  });

  it('background reconnect after ready schedules strictly 1..5 backoff attempts on pre-ready double error + close and arms network recovery', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const initial = host.connect();
      const firstClient = await waitForClient(0);
      firstClient.emit('ready');
      await initial;
      expect(host.getStatus()).toBe('ready');

      firstClient.emit('close');
      expect(host.getStatus()).toBe('reconnecting');

      const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        const delay = expectedDelays[i]!;
        const countBefore = h.clients.length;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(h.clients).toHaveLength(countBefore);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(h.clients).toHaveLength(countBefore + 1);
        const attemptClient = h.clients[countBefore]!;

        attemptClient.emit('connect');
        attemptClient.emit('error', resetError());
        attemptClient.emit('error', handshakeLostError());
        attemptClient.emit('close');
        await flushMicrotasks();
      }

      const scheduled = entries
        .filter((e) => e.msg === 'ssh scheduling reconnect')
        .map((e) => ({ attempt: e.ctx?.attempt, delayMs: e.ctx?.delayMs }));
      expect(scheduled).toEqual([
        { attempt: 1, delayMs: 1_000 },
        { attempt: 2, delayMs: 2_000 },
        { attempt: 3, delayMs: 4_000 },
        { attempt: 4, delayMs: 8_000 },
        { attempt: 5, delayMs: 16_000 },
      ]);
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh connect failed')).toHaveLength(5);
      expect(entries.filter((e) => e.msg === 'ssh reconnect exhausted')).toHaveLength(1);
      expect(host.snapshot()).toMatchObject({
        status: 'failed',
        lastError: 'read ECONNRESET',
      });

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(h.clients).toHaveLength(6);

      expect(host.retryAfterNetworkChange()).toBe(true);
      expect(host.getStatus()).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      const recoveredClient = await waitForClient(6);
      recoveredClient.emit('ready');
      await flushMicrotasks();
      expect(host.getStatus()).toBe('ready');
    } finally {
      await host.disconnect();
    }
  });

  it('post-ready error and close still run post-ready handlers and ignore duplicate late events on the closed client', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const initial = host.connect();
      const client = await waitForClient(0);
      client.emit('ready');
      await initial;

      client.emit('error', new Error('Keepalive timeout'));
      client.emit('close');

      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(1);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(1);
      expect(host.snapshot()).toMatchObject({
        status: 'reconnecting',
        lastError: 'Keepalive timeout',
      });

      client.emit('error', new Error('late socket error after close'));
      client.emit('close');

      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(1);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(1);
      expect(host.snapshot().lastError).toBe('Keepalive timeout');
    } finally {
      await host.disconnect();
    }
  });

  it('late error and close after pre-ready abort do not enter post-ready or schedule reconnect', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    const ac = new AbortController();
    try {
      const connecting = host.connect({ signal: ac.signal });
      const rejection = expect(connecting).rejects.toThrow('SSH connection attempt cancelled');
      const client = await waitForClient(0);
      client.emit('connect');

      ac.abort();
      await rejection;
      expect(host.getStatus()).toBe('disconnected');

      client.emit('error', resetError());
      client.emit('error', handshakeLostError());
      client.emit('close');
      await flushMicrotasks();

      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);
      expect(host.snapshot()).toMatchObject({
        status: 'disconnected',
        lastError: undefined,
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(1);
    } finally {
      await host.disconnect();
    }
  });

  it('stale scheduled reconnect failure does not clobber a newer explicit connect after disconnect', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    let fresh: Promise<void> | undefined;
    try {
      const initial = host.connect();
      const firstClient = await waitForClient(0);
      firstClient.emit('ready');
      await initial;

      firstClient.emit('close');
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForClient(1);

      await host.disconnect();
      fresh = host.connect();
      const freshClient = await waitForClient(2);
      await flushMicrotasks();
      expect(host.getStatus()).toBe('connecting');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(3);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(1);

      freshClient.emit('ready');
      await fresh;
      expect(host.getStatus()).toBe('ready');
    } finally {
      await host.disconnect();
      await fresh?.catch(() => undefined);
    }
  });

  it('pre-ready close without error clears stale authFailure and schedules no reconnect', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const first = host.connect();
      const firstCatch = first.catch((err: Error) => err);
      const client0 = await waitForClient(0);
      client0.emit('handshake');
      client0.emit('error', new Error('All configured authentication methods failed'));
      client0.emit('close');
      await firstCatch;
      expect(host.snapshot().authFailure).toBeDefined();

      const second = host.connect();
      const secondRejection = expect(second).rejects.toThrow('connection closed before ready');
      const client1 = await waitForClient(1);
      client1.emit('close');
      client1.emit('error', handshakeLostError());
      client1.emit('close');
      await secondRejection;

      expect(host.snapshot()).toMatchObject({
        status: 'failed',
        lastError: 'connection closed before ready',
        authFailure: undefined,
      });
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(2);
    } finally {
      await host.disconnect();
    }
  });

  it('stops background reconnect immediately on deterministic auth failure without arming network recovery', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    try {
      const initial = host.connect();
      const firstClient = await waitForClient(0);
      firstClient.emit('ready');
      await initial;

      const readyAt = host.snapshot().statusChangedAt;
      firstClient.emit('close');
      const waiting = expect(host.waitForReconnect(readyAt, new AbortController().signal)).rejects.toThrow();
      const joining = expect(host.connect()).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1_000);
      const retryClient = await waitForClient(1);

      retryClient.emit('connect');
      retryClient.emit('handshake');
      retryClient.emit('error', new Error('All configured authentication methods failed'));
      retryClient.emit('error', handshakeLostError());
      retryClient.emit('close');
      await flushMicrotasks();
      await Promise.all([waiting, joining]);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(2);
      expect(host.getStatus()).toBe('failed');
      expect(isAuthFailure(host.snapshot().lastError!)).toBe(true);
      expect(entries.filter((e) => e.msg === 'ssh post-ready error')).toHaveLength(0);
      expect(entries.filter((e) => e.msg === 'ssh skipping reconnect (auth failure is deterministic)')).toHaveLength(1);
      expect(host.retryAfterNetworkChange()).toBe(false);
    } finally {
      await host.disconnect();
    }
  });

  it('synchronous disconnect inside onStatus(reconnecting) does not leave a pending reconnect timer', async () => {
    vi.useFakeTimers();
    const { logger, entries } = createSpyLogger();
    const host = new RemoteHost(HOST_CONFIG, { logger });
    const off = host.onStatus((snap) => {
      if (snap.status === 'reconnecting') void host.disconnect();
    });
    try {
      const initial = host.connect();
      const firstClient = await waitForClient(0);
      firstClient.emit('ready');
      await initial;

      firstClient.emit('close');
      await flushMicrotasks();
      expect(host.getStatus()).toBe('disconnected');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.clients).toHaveLength(1);
      expect(entries.filter((e) => e.msg === 'ssh scheduling reconnect')).toHaveLength(0);
    } finally {
      off();
      await host.disconnect();
    }
  });
});
