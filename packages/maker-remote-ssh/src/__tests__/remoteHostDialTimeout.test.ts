import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

class FakeClient extends EventEmitter {
  connect(): void {}
  forwardIn(): void {}
  unforwardIn(_addr: string, _port: number, cb: () => void): void {
    cb();
  }
  end(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

const h = vi.hoisted(() => ({
  client: null as FakeClient | null,
  resolveAuth: vi.fn(async (): Promise<Record<string, unknown>> => ({ label: 'agent' })),
  createClient: vi.fn(),
}));

vi.mock('ssh2', () => ({
  Client: h.createClient.mockImplementation(() => {
    h.client = new FakeClient();
    return h.client;
  }),
}));
vi.mock('../credentials.js', () => ({
  resolveAuth: h.resolveAuth,
  defaultAgentEndpoint: vi.fn(() => ''),
}));

import { RemoteHost } from '../RemoteHost.js';
import type { HostConfig } from '../types.js';

const HOST_CONFIG: HostConfig = {
  id: 'dial-timeout-host',
  hostname: '203.0.113.10',
  port: 2222,
  user: 'deploy',
  authMethod: 'agent',
  source: 'manual',
  managedByCindy: false,
};

const noopLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

async function flush(): Promise<void> {
  // real-wait: let credential resolution hand control to client.connect before the dial events fire
  await new Promise((r) => setTimeout(r, 10));
}

function handshakeTimeoutError(): Error & { level: string } {
  return Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' });
}

beforeEach(() => {
  h.client = null;
  h.createClient.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteHost dial timeout staging', () => {
  it('reports a TCP connect timeout with the target address when no socket ever opened', async () => {
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    const connecting = host.connect();
    const rejection = expect(connecting).rejects.toMatchObject({
      code: 'SSH_CONNECT_TIMEOUT',
      message: expect.stringContaining('203.0.113.10:2222'),
    });
    await flush();
    h.client!.emit('error', handshakeTimeoutError());
    await rejection;
    expect(host.getStatus()).toBe('failed');
  });

  it('reports a handshake timeout once TCP is established', async () => {
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    const connecting = host.connect();
    const rejection = expect(connecting).rejects.toMatchObject({
      code: 'SSH_HANDSHAKE_TIMEOUT',
      message: expect.stringContaining('203.0.113.10:2222'),
    });
    await flush();
    const client = h.client!;
    client.emit('connect');
    await flush();
    client.emit('error', handshakeTimeoutError());
    await rejection;
    expect(host.snapshot().lastError).toContain('203.0.113.10:2222');
  });

  it('reports an authentication timeout once the handshake completed', async () => {
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    const connecting = host.connect();
    const rejection = expect(connecting).rejects.toMatchObject({
      code: 'SSH_AUTH_TIMEOUT',
      message: expect.stringContaining('203.0.113.10:2222'),
    });
    await flush();
    const client = h.client!;
    client.emit('connect');
    client.emit('handshake');
    await flush();
    client.emit('error', handshakeTimeoutError());
    await rejection;
    expect(host.snapshot().lastError).toContain('203.0.113.10:2222');
  });

  it('keeps non-timeout dial failures classified as connect failures', async () => {
    const host = new RemoteHost(HOST_CONFIG, { logger: noopLogger });
    const connecting = host.connect();
    const rejection = expect(connecting).rejects.toThrow('ECONNREFUSED');
    await flush();
    h.client!.emit('error', Object.assign(new Error('connect ECONNREFUSED 203.0.113.10:2222'), { level: 'client-socket' }));
    await rejection;
  });
});
