import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Client } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteHost } from '../RemoteHost.js';
import { OpenSshMaster } from '../OpenSshMaster.js';
import type { HostConfig } from '../types.js';
import * as credentials from '../credentials.js';

vi.mock('../OpenSshMaster.js', () => ({
  OpenSshMaster: {
    configSupportsGssapi: vi.fn(),
    hasKnownHostKey: vi.fn(),
    connect: vi.fn(),
  },
}));

const endpoint: HostConfig = {
  id: 'gssapi-test',
  hostname: 'server.example.test',
  user: 'tester',
  port: 22,
  authMethod: 'agent',
  source: 'ssh-config',
  managedByCindy: false,
};

function createHost(config = endpoint) {
  return new RemoteHost(config, {
    enableSystemOpenSsh: true,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function createMaster() {
  const closed = deferred<void>();
  const master = {
    closed: closed.promise,
    close: vi.fn(async () => { closed.resolve(); }),
    exec: vi.fn(async () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      child.stdin.pipe(child.stdout);
      child.stdin.once('finish', () => child.emit('close', 0, null));
      return child;
    }),
    openReverseForward: vi.fn(),
  };
  vi.mocked(OpenSshMaster.configSupportsGssapi).mockResolvedValue(true);
  vi.mocked(OpenSshMaster.hasKnownHostKey).mockResolvedValue(true);
  vi.mocked(OpenSshMaster.connect).mockResolvedValue(master as unknown as OpenSshMaster);
  return master;
}

describe('RemoteHost with system OpenSSH', () => {
  afterEach(() => vi.restoreAllMocks());

  it('connects a GSSAPI alias and exposes the remote command result and auth label', async () => {
    const master = createMaster();
    const host = createHost();
    try {
      await host.connect();
      const result = await host.exec('cat', { input: 'echoed through OpenSSH' });
      expect(result).toMatchObject({ stdout: 'echoed through OpenSSH', exitCode: 0 });
      expect(host.snapshot()).toMatchObject({ status: 'ready', lastAuthLabel: 'OpenSSH' });
      expect(master.exec).toHaveBeenCalledWith('cat', expect.any(Object));
    } finally {
      await host.disconnect();
    }
    expect(master.close).toHaveBeenCalledOnce();
    expect(host.getStatus()).toBe('disconnected');
  });

  it('closes a master that becomes ready after disconnect', async () => {
    const master = createMaster();
    const host = createHost();
    const started = deferred<void>();
    const pending = deferred<OpenSshMaster>();
    vi.mocked(OpenSshMaster.connect).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const connection = host.connect();
    await started.promise;
    await host.disconnect();
    pending.resolve(master as unknown as OpenSshMaster);

    await expect(connection).rejects.toThrow('cancelled');
    expect(master.close).toHaveBeenCalledOnce();
    expect(host.getStatus()).toBe('disconnected');
  });

  // Merge regression: main adds localized authFailure snapshots, while this PR
  // adds a connection path that bypasses ssh2. Existing tests never transition
  // from a failed ssh2 attempt to OpenSSH. Keep these unit inputs at the public
  // connect/snapshot boundary with only the transport and credentials faked.
  it.each(['ready', 'failed'])('clears a previous auth explanation when OpenSSH becomes %s', async outcome => {
    createMaster();
    const host = createHost();
    vi.mocked(OpenSshMaster.configSupportsGssapi).mockResolvedValueOnce(false);
    vi.spyOn(credentials, 'resolveAuth').mockResolvedValue({ label: 'fixture agent', pinnedIdentityFiles: [] });
    vi.spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client) {
      queueMicrotask(() => this.emit('error', new Error('All configured authentication methods failed')));
      return this;
    });
    try {
      await expect(host.connect()).rejects.toThrow();
      expect(host.snapshot().authFailure?.kind).toBe('agent-unpinned');
      if (outcome === 'failed') {
        vi.mocked(OpenSshMaster.connect).mockRejectedValueOnce(new Error('OpenSSH unavailable'));
        await expect(host.connect()).rejects.toThrow('OpenSSH unavailable');
        expect(host.snapshot().lastError).toBe('OpenSSH unavailable');
      } else {
        await host.connect();
        expect(host.snapshot().status).toBe('ready');
        expect(host.snapshot().lastError).toBeUndefined();
      }
      expect(host.snapshot().authFailure).toBeUndefined();
    } finally {
      await host.disconnect();
    }
  });

  // PR #14530 P2 r4810213208: RemoteHost.hasKnownHostKey must recognize a ready
  // OpenSSH session or a system-trusted GSSAPI config without writing Cindy's
  // store, while leaving unknown and manual hosts unverified.
  it.each(['ready-openssh', 'known-in-openssh', 'unknown-in-openssh', 'manual-host'] as const)(
    'reports read-only host-key trust for %s',
    async (mode) => {
      createMaster();
      const host = createHost(mode === 'manual-host' ? { ...endpoint, source: 'manual' } : endpoint);
      vi.mocked(OpenSshMaster.hasKnownHostKey).mockResolvedValue(mode === 'known-in-openssh');
      try {
        if (mode === 'ready-openssh') {
          await host.connect();
          expect(await host.hasKnownHostKey()).toBe(true);
          expect(OpenSshMaster.hasKnownHostKey).not.toHaveBeenCalled();
          return;
        }
        expect(await host.hasKnownHostKey()).toBe(mode === 'known-in-openssh');
        if (mode === 'manual-host') {
          expect(OpenSshMaster.hasKnownHostKey).not.toHaveBeenCalled();
        } else {
          expect(OpenSshMaster.hasKnownHostKey).toHaveBeenCalledExactlyOnceWith(endpoint);
        }
        expect(OpenSshMaster.connect).not.toHaveBeenCalled();
      } finally {
        await host.disconnect();
      }
    },
  );
});
