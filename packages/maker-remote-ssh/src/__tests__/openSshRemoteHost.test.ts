import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { RemoteHost } from '../RemoteHost.js';
import { OpenSshMaster } from '../OpenSshMaster.js';
import type { HostConfig } from '../types.js';

vi.mock('../OpenSshMaster.js', () => ({
  OpenSshMaster: {
    configSupportsGssapi: vi.fn(),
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
  vi.mocked(OpenSshMaster.connect).mockResolvedValue(master as unknown as OpenSshMaster);
  return master;
}

describe('RemoteHost with system OpenSSH', () => {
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
});
