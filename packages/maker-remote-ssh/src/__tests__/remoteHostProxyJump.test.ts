import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeChannel extends EventEmitter {
  destroyed = false;
  ended = false;
  closed = false;

  destroy(): void {
    this.destroyed = true;
  }

  end(): void {
    this.ended = true;
  }

  close(): void {
    this.closed = true;
  }
}

interface FakeForwardCall {
  srcIP: string;
  srcPort: number;
  dstHost: string;
  dstPort: number;
  callback: (err: Error | undefined, channel?: FakeChannel) => void;
}

class FakeClient extends EventEmitter {
  ended = false;
  destroyed = false;
  connectConfig: Record<string, unknown> | null = null;
  forwardCalls: FakeForwardCall[] = [];

  connect(config: Record<string, unknown>): void {
    this.connectConfig = config;
  }

  forwardOut(
    srcIP: string,
    srcPort: number,
    dstHost: string,
    dstPort: number,
    callback: (err: Error | undefined, channel?: FakeChannel) => void,
  ): void {
    this.forwardCalls.push({ srcIP, srcPort, dstHost, dstPort, callback });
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
  resolveAuth: vi.fn(async (
    _config: { id: string },
    _readPassphrase?: () => Promise<string | null>,
  ): Promise<{ label: string; pinnedIdentityFiles: string[] }> => ({
    label: 'agent',
    pinnedIdentityFiles: [],
  })),
  createClient: vi.fn(),
}));

vi.mock('ssh2', () => ({
  Client: h.createClient.mockImplementation(() => {
    const client = new FakeClient();
    h.clients.push(client);
    return client;
  }),
}));

vi.mock('../credentials.js', () => ({
  resolveAuth: h.resolveAuth,
  defaultAgentEndpoint: vi.fn(() => ''),
}));

import { RemoteHost } from '../RemoteHost.js';
import { hostKeyFingerprint, type HostKeyStore } from '../hostKeys.js';
import type { HostConfig, ProxyJumpHop } from '../types.js';

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function hop(overrides: Partial<ProxyJumpHop> & Pick<ProxyJumpHop, 'id'>): ProxyJumpHop {
  return {
    hostname: '192.0.2.2',
    port: 22,
    user: 'jump',
    authMethod: 'agent',
    ...overrides,
  };
}

function target(proxyJump?: ProxyJumpHop[]): HostConfig {
  return {
    id: 'target',
    hostname: '203.0.113.10',
    port: 2222,
    user: 'deploy',
    authMethod: 'agent',
    source: 'ssh-config',
    managedByCindy: false,
    ...(proxyJump ? { proxyJump } : {}),
  };
}

async function waitForClient(index: number): Promise<FakeClient> {
  await vi.waitFor(() => expect(h.clients.length).toBeGreaterThan(index));
  return h.clients[index]!;
}

async function invokeHostVerifier(client: FakeClient, key: string): Promise<boolean> {
  const verifier = client.connectConfig?.hostVerifier as
    | ((hostKey: Buffer, verify: (valid: boolean) => void) => void)
    | undefined;
  if (!verifier) throw new Error('hostVerifier missing');
  return await new Promise<boolean>((resolve) => verifier(Buffer.from(key), resolve));
}

function resolveForward(client: FakeClient, channel: FakeChannel, index = 0): FakeChannel {
  const call = client.forwardCalls[index];
  if (!call) throw new Error(`forwardOut call ${index} missing`);
  call.callback(undefined, channel);
  return channel;
}

function isClosed(resource: { ended: boolean; destroyed: boolean }): boolean {
  return resource.ended || resource.destroyed;
}

function isChannelClosed(channel: FakeChannel): boolean {
  return channel.destroyed || channel.closed || channel.ended;
}

beforeEach(() => {
  h.clients.length = 0;
  h.createClient.mockClear();
  h.resolveAuth.mockReset();
  h.resolveAuth.mockImplementation(async (config) => ({
    label: `auth:${config.id}`,
    pinnedIdentityFiles: [],
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteHost ProxyJump connections', () => {
  it('connects hops in order and passes each forwardOut channel as the next sock', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1', user: 'one' }),
      hop({ id: 'hop2', hostname: '10.0.0.2', user: 'two' }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    expect(first.connectConfig).toMatchObject({ host: '10.0.0.1', port: 22, username: 'one' });
    expect(first.connectConfig).not.toHaveProperty('sock');
    first.emit('ready');

    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    expect(first.forwardCalls[0]).toMatchObject({ dstHost: '10.0.0.2', dstPort: 22 });
    const channel1 = new FakeChannel();
    resolveForward(first, channel1);

    const second = await waitForClient(1);
    expect(second.connectConfig).toMatchObject({
      host: '10.0.0.2',
      port: 22,
      username: 'two',
      sock: channel1,
    });
    second.emit('ready');

    await vi.waitFor(() => expect(second.forwardCalls).toHaveLength(1));
    expect(second.forwardCalls[0]).toMatchObject({ dstHost: '203.0.113.10', dstPort: 2222 });
    const channel2 = new FakeChannel();
    resolveForward(second, channel2);

    const final = await waitForClient(2);
    expect(final.connectConfig).toMatchObject({
      host: '203.0.113.10',
      port: 2222,
      username: 'deploy',
      sock: channel2,
    });
    final.emit('ready');
    await connecting;

    expect(host.getStatus()).toBe('ready');
    expect(h.resolveAuth.mock.calls.map(([config]) => config.id)).toEqual(['hop1', 'hop2', 'target']);
    expect(isClosed(first)).toBe(false);
    expect(isClosed(second)).toBe(false);
    expect(isClosed(final)).toBe(false);
    expect(isChannelClosed(channel1)).toBe(false);
    expect(isChannelClosed(channel2)).toBe(false);

    await host.disconnect();
    expect(isClosed(first)).toBe(true);
    expect(isClosed(second)).toBe(true);
    expect(isClosed(final)).toBe(true);
    expect(isChannelClosed(channel1)).toBe(true);
    expect(isChannelClosed(channel2)).toBe(true);
  });

  it('requests passphrases with each hop and target configuration', async () => {
    const requestedConfigs: string[] = [];
    const authConfigs: string[] = [];
    h.resolveAuth.mockImplementation(async (config, readPassphrase) => {
      authConfigs.push(config.id);
      if (readPassphrase) await readPassphrase();
      return { label: `auth:${config.id}`, pinnedIdentityFiles: [] };
    });
    const requestPassphrase = vi.fn(async (config: { id: string }, _signal: AbortSignal) => {
      requestedConfigs.push(config.id);
      return `passphrase-${config.id}`;
    });
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
    ]), {
      logger: noopLogger,
      captureDialAdmission: () => () => {},
      requestPassphrase,
    });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    resolveForward(first, new FakeChannel());
    const final = await waitForClient(1);
    final.emit('ready');
    await connecting;

    expect(authConfigs).toEqual(['hop1', 'target']);
    expect(requestedConfigs).toEqual(['hop1', 'target']);
    expect(host.snapshot().lastError).toBeUndefined();
    await host.disconnect();
  });

  it('verifies every hop and target host key and keeps verifiedHostKey on the target', async () => {
    const targetKeyId = '203.0.113.10:2222';
    const fingerprints = new Map([
      ['hop1-pin', hostKeyFingerprint(Buffer.from('hop1-key'))],
      ['hop2-pin', hostKeyFingerprint(Buffer.from('hop2-key'))],
      [targetKeyId, hostKeyFingerprint(Buffer.from('target-key'))],
    ]);
    const store: HostKeyStore = {
      reload: vi.fn(),
      get: vi.fn(async (key: string) => fingerprints.get(key) ?? null),
      set: vi.fn(),
    };
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1', hostKeyAlias: 'hop1-pin' }),
      hop({ id: 'hop2', hostname: '10.0.0.2', hostKeyAlias: 'hop2-pin' }),
    ]), { logger: noopLogger, hostKeys: store });

    const connecting = host.connect();
    const first = await waitForClient(0);
    await expect(invokeHostVerifier(first, 'hop1-key')).resolves.toBe(true);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    resolveForward(first, new FakeChannel());

    const second = await waitForClient(1);
    await expect(invokeHostVerifier(second, 'hop2-key')).resolves.toBe(true);
    second.emit('ready');
    await vi.waitFor(() => expect(second.forwardCalls).toHaveLength(1));
    resolveForward(second, new FakeChannel());

    const final = await waitForClient(2);
    await expect(invokeHostVerifier(final, 'target-key')).resolves.toBe(true);
    final.emit('ready');
    await connecting;

    expect(store.set).not.toHaveBeenCalled();
    expect(vi.mocked(store.get).mock.calls.map(([key]) => key)).toEqual([
      'hop1-pin',
      'hop2-pin',
      targetKeyId,
    ]);
    const captured = await host.captureReadyHostKey();
    expect(captured.fingerprint).toBe(fingerprints.get(targetKeyId));
    await host.disconnect();
  });

  it('confirms hop and target host keys in order with the candidate for each hop', async () => {
    const store: HostKeyStore = {
      reload: vi.fn(),
      get: vi.fn(async () => null),
      set: vi.fn(),
    };
    const candidates: Array<{ key: string; expected: string | null; fingerprint: string }> = [];
    const confirmHostKey = vi.fn(async (candidate: { key: string; expected: string | null; fingerprint: string }) => {
      candidates.push(candidate);
      return true;
    });
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1', hostKeyAlias: 'alias-hop1' }),
      hop({ id: 'hop2', hostname: '10.0.0.2', hostKeyAlias: 'alias-hop2' }),
    ]), { logger: noopLogger, hostKeys: store });

    const connecting = host.connect({ confirmHostKey });
    const first = await waitForClient(0);
    await expect(invokeHostVerifier(first, 'hop1-key')).resolves.toBe(true);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    resolveForward(first, new FakeChannel());

    const second = await waitForClient(1);
    await expect(invokeHostVerifier(second, 'hop2-key')).resolves.toBe(true);
    second.emit('ready');
    await vi.waitFor(() => expect(second.forwardCalls).toHaveLength(1));
    resolveForward(second, new FakeChannel());

    const final = await waitForClient(2);
    await expect(invokeHostVerifier(final, 'target-key')).resolves.toBe(true);
    final.emit('ready');
    await connecting;

    expect(confirmHostKey).toHaveBeenCalledTimes(3);
    expect(candidates.map((candidate) => candidate.key)).toEqual([
      'alias-hop1',
      'alias-hop2',
      '203.0.113.10:2222',
    ]);
    expect(candidates.map((candidate) => candidate.fingerprint)).toEqual([
      hostKeyFingerprint(Buffer.from('hop1-key')),
      hostKeyFingerprint(Buffer.from('hop2-key')),
      hostKeyFingerprint(Buffer.from('target-key')),
    ]);
    expect(store.set).not.toHaveBeenCalled();
    await host.disconnect();
  });

  it('fails closed when a hop host key confirmation is declined', async () => {
    const store: HostKeyStore = {
      reload: vi.fn(),
      get: vi.fn(async () => null),
      set: vi.fn(),
    };
    const confirmHostKey = vi.fn(async () => false);
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1', hostKeyAlias: 'alias-hop1' }),
    ]), { logger: noopLogger, hostKeys: store });

    const connecting = host.connect({ confirmHostKey });
    const first = await waitForClient(0);
    await expect(invokeHostVerifier(first, 'hop1-key')).resolves.toBe(false);
    first.emit('error', new Error('Host denied (verification failed)'));
    first.emit('close');
    await expect(connecting).rejects.toMatchObject({ code: 'SSH_HOST_UNVERIFIED' });
    expect(host.snapshot().lastError).toContain('ProxyJump hop #1 "hop1"');
    expect(h.clients).toHaveLength(1);
    expect(isClosed(first)).toBe(true);
    await host.disconnect();
  });

  it('fails closed before dialing any hop when a later hop is unsupported', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
      hop({
        id: 'hop2',
        hostname: '10.0.0.2',
        sshAuthentication: {
          identitiesOnly: false,
          configuredIdentityFiles: [],
          identityFileDirectiveSeen: false,
          identityFileNoneSeen: false,
          unsupportedReason: 'Cindy does not support ProxyCommand because it executes a local command',
        },
      }),
    ]), { logger: noopLogger });

    await expect(host.connect()).rejects.toMatchObject({
      code: 'SSH_CONFIG_AUTH_UNSUPPORTED',
      message: expect.stringContaining('ProxyJump hop #2 "hop2"'),
    });
    expect(h.clients).toHaveLength(0);
    expect(h.resolveAuth).not.toHaveBeenCalled();
    expect(host.getStatus()).toBe('failed');
    await host.disconnect();
  });

  it('cleans up hop clients and channels when a later hop fails to dial', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
      hop({ id: 'hop2', hostname: '10.0.0.2' }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    const channel = new FakeChannel();
    resolveForward(first, channel);

    const second = await waitForClient(1);
    second.emit('error', new Error('connect ECONNREFUSED 10.0.0.2:22'));
    await expect(connecting).rejects.toThrow(/ProxyJump hop #2 "hop2".*10\.0\.0\.2/);
    expect(host.getStatus()).toBe('failed');
    expect(host.snapshot().lastError).toContain('hop2');
    expect(h.clients).toHaveLength(2);
    expect(isClosed(first)).toBe(true);
    expect(isClosed(second)).toBe(true);
    expect(isChannelClosed(channel)).toBe(true);
    await host.disconnect();
  });

  it('reports hop authentication failure against the hop instead of the target identity', async () => {
    const host = new RemoteHost(target([
      hop({
        id: 'bastion',
        hostname: '10.0.0.1',
        user: 'jump',
        sshAuthentication: {
          identitiesOnly: true,
          configuredIdentityFiles: ['/tmp/jump-key'],
          identityFileDirectiveSeen: true,
          identityFileNoneSeen: false,
          allowedAgentFingerprints: ['SHA256:jump'],
        },
      }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('connect');
    first.emit('handshake');
    first.emit('error', new Error('All configured authentication methods failed'));
    first.emit('close');
    await expect(connecting).rejects.toThrow('ProxyJump hop #1 "bastion"');

    const snapshot = host.snapshot();
    expect(snapshot.status).toBe('failed');
    expect(snapshot.lastError).toContain('ProxyJump hop #1 "bastion"');
    expect(snapshot.lastError).toContain('10.0.0.1');
    expect(snapshot.lastError).not.toContain('203.0.113.10');
    expect(snapshot.authFailure).toMatchObject({
      user: 'jump',
      hostname: '10.0.0.1',
      cause: expect.stringContaining('ProxyJump hop #1 "bastion"'),
    });
    expect(isClosed(first)).toBe(true);
    expect(h.clients).toHaveLength(1);
    await host.disconnect();
  });

  it('redacts hop identity paths and agent endpoints from failure messages', async () => {
    h.resolveAuth.mockRejectedValueOnce(new Error(
      'cannot read /private/hop-secret/id_ed25519 via /private/hop-secret/agent.sock',
    ));
    const host = new RemoteHost(target([
      hop({
        id: 'hop1',
        hostname: '10.0.0.1',
        identityFile: '/private/hop-secret/id_ed25519',
        sshAuthentication: {
          identitiesOnly: false,
          identityAgent: '/private/hop-secret/agent.sock',
          configuredIdentityFiles: ['/private/hop-secret/id_ed25519'],
          identityFileDirectiveSeen: true,
          identityFileNoneSeen: false,
        },
      }),
    ]), { logger: noopLogger });

    await expect(host.connect()).rejects.toThrow('ProxyJump hop #1 "hop1"');
    const lastError = host.snapshot().lastError ?? '';
    expect(lastError).toContain('<identity-file>');
    expect(lastError).toContain('<identity-agent>');
    expect(lastError).not.toContain('/private/hop-secret/id_ed25519');
    expect(lastError).not.toContain('/private/hop-secret/agent.sock');
    await host.disconnect();
  });

  it('cancels an in-flight hop connection and cleans up its client and channel', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    const rejection = expect(connecting).rejects.toThrow('SSH connection attempt cancelled');
    await host.disconnect();
    await rejection;
    expect(host.getStatus()).toBe('disconnected');
    expect(isClosed(first)).toBe(true);
    const lateChannel = new FakeChannel();
    resolveForward(first, lateChannel);
    await Promise.resolve();
    expect(isChannelClosed(lateChannel)).toBe(true);
    expect(h.clients).toHaveLength(1);
  });

  it('fails the attempt with hop context when a hop closes while the target is connecting', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    const channel = new FakeChannel();
    resolveForward(first, channel);
    const final = await waitForClient(1);

    first.emit('close');
    await expect(connecting).rejects.toThrow(/ProxyJump hop #1 "hop1".*10\.0\.0\.1/);
    expect(host.getStatus()).toBe('failed');
    expect(host.snapshot().lastError).toContain('hop1');
    expect(isClosed(first)).toBe(true);
    expect(isClosed(final)).toBe(true);
    expect(isChannelClosed(channel)).toBe(true);
    await host.disconnect();
  });

  it.each(['close', 'error'] as const)(
    'tears down the target and reconnects when a hop %s occurs after target ready',
    async (event) => {
      const host = new RemoteHost(target([
        hop({ id: 'hop1', hostname: '10.0.0.1' }),
      ]), { logger: noopLogger });

      const connecting = host.connect();
      const first = await waitForClient(0);
      first.emit('ready');
      await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
      const channel = new FakeChannel();
      resolveForward(first, channel);
      const final = await waitForClient(1);
      final.emit('ready');
      await connecting;
      expect(host.getStatus()).toBe('ready');

      if (event === 'close') first.emit('close');
      else first.emit('error', new Error('Keepalive timeout'));

      expect(host.getStatus()).toBe('reconnecting');
      expect(host.snapshot().lastError).toContain('ProxyJump hop #1 "hop1"');
      expect(isClosed(first)).toBe(true);
      expect(isClosed(final)).toBe(true);
      expect(isChannelClosed(channel)).toBe(true);
      await host.disconnect();
    },
  );

  it('cleans up jump connections when the target closes after ready', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
    ]), { logger: noopLogger });

    const connecting = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    const channel = new FakeChannel();
    resolveForward(first, channel);
    const final = await waitForClient(1);
    final.emit('ready');
    await connecting;

    final.emit('close');
    expect(host.getStatus()).toBe('reconnecting');
    expect(isClosed(first)).toBe(true);
    expect(isClosed(final)).toBe(true);
    expect(isChannelClosed(channel)).toBe(true);
    await host.disconnect();
  });

  it('uses fresh jump connections for reconnect attempts after a hop loss', async () => {
    const host = new RemoteHost(target([
      hop({ id: 'hop1', hostname: '10.0.0.1' }),
    ]), { logger: noopLogger });

    const firstConnect = host.connect();
    const first = await waitForClient(0);
    first.emit('ready');
    await vi.waitFor(() => expect(first.forwardCalls).toHaveLength(1));
    const channel = new FakeChannel();
    resolveForward(first, channel);
    const final = await waitForClient(1);
    final.emit('ready');
    await firstConnect;
    expect(host.getStatus()).toBe('ready');

    vi.useFakeTimers();
    try {
      first.emit('close');
      expect(host.getStatus()).toBe('reconnecting');
      expect(isClosed(first)).toBe(true);
      expect(isClosed(final)).toBe(true);
      expect(isChannelClosed(channel)).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      for (let index = 0; index < 20 && h.clients.length < 3; index += 1) {
        await Promise.resolve();
      }
      expect(h.clients.length).toBeGreaterThanOrEqual(3);
      const freshHop = h.clients[2]!;
      expect(freshHop.connectConfig).toMatchObject({ host: '10.0.0.1' });
      expect(freshHop.connectConfig).not.toHaveProperty('sock');
    } finally {
      vi.useRealTimers();
      await host.disconnect();
    }
  });
});
