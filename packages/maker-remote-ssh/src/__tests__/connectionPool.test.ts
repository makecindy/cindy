import { describe, expect, it, vi } from 'vitest';

import { ConnectionPool } from '../ConnectionPool.js';
import type { HostConfig, ProxyJumpHop } from '../types.js';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function host(id: string, hostname = '192.0.2.1'): HostConfig {
  return {
    id,
    hostname,
    port: 22,
    user: 'developer',
    authMethod: 'agent',
    source: 'ssh-config',
    managedByCindy: false,
  };
}

describe('ConnectionPool.hydrate', () => {
  it('restores an alias as a usable new connection when admission retires during disposal', async () => {
    const refusedDial = new Error('fixture reached dial admission');
    const pool = new ConnectionPool({ logger, captureDialAdmission: () => { throw refusedDial; } });
    const config = host('restored');
    const original = pool.add(config);
    const dispose = original.dispose.bind(original);
    let admitted = true;
    vi.spyOn(original, 'dispose').mockImplementation(async () => { await dispose(); admitted = false; });
    await expect(pool.hydrate([], () => { if (!admitted) throw new Error('retired'); })).rejects.toThrow('retired');
    await pool.hydrate([config]);
    const replacement = pool.get(config.id)!;
    expect(replacement).not.toBe(original);
    await expect(replacement.connect()).rejects.toBe(refusedDial);
    await pool.dispose();
  });

  it('validates duplicate ids before mutating the existing pool', async () => {
    const pool = new ConnectionPool({ logger });
    const existing = pool.add(host('keep'));
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();

    await expect(pool.hydrate([host('duplicate'), host('duplicate')]))
      .rejects.toThrow('duplicate host id');

    expect(pool.get('keep')).toBe(existing);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('disconnects an alias before publishing changed connection fields', async () => {
    const pool = new ConnectionPool({ logger });
    const existing = pool.add(host('lab'));
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();

    await pool.hydrate([host('lab', '192.0.2.99')]);

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(pool.get('lab')?.config.hostname).toBe('192.0.2.99');
  });

  it('disconnects when effective SSH agent authentication metadata changes', async () => {
    const pool = new ConnectionPool({ logger });
    const initial = host('lab');
    initial.sshAuthentication = {
      identitiesOnly: false,
      identityAgent: '/tmp/agent-a.sock',
      configuredIdentityFiles: [],
      identityFileDirectiveSeen: false,
      identityFileNoneSeen: false,
    };
    const existing = pool.add(initial);
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();
    const next = host('lab');
    next.sshAuthentication = {
      ...initial.sshAuthentication,
      identityAgent: '/tmp/agent-b.sock',
    };

    await pool.hydrate([next]);

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('disconnects a key host when its unsupported config state changes', async () => {
    const pool = new ConnectionPool({ logger });
    const initial = host('lab');
    initial.authMethod = 'key';
    initial.identityFile = '/tmp/lab.key';
    initial.sshAuthentication = {
      identitiesOnly: false,
      configuredIdentityFiles: [],
      identityFileDirectiveSeen: false,
      identityFileNoneSeen: false,
    };
    const existing = pool.add(initial);
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();
    const next = host('lab');
    next.authMethod = 'key';
    next.identityFile = '/tmp/lab.key';
    next.sshAuthentication = {
      ...initial.sshAuthentication,
      unsupportedReason: 'Cindy does not evaluate a Match block that may affect this SSH host',
    };

    await pool.hydrate([next]);

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

function hop(overrides: Partial<ProxyJumpHop> = {}): ProxyJumpHop {
  return {
    id: 'bastion',
    hostname: '192.0.2.2',
    port: 22,
    user: 'jump',
    authMethod: 'agent',
    ...overrides,
  };
}

function targetWithHop(overrides: Partial<ProxyJumpHop> = {}): HostConfig {
  return { ...host('lab'), proxyJump: [hop(overrides)] };
}

describe('ConnectionPool ProxyJump change detection', () => {
  it('does not disconnect when the resolved ProxyJump chain is unchanged', async () => {
    const pool = new ConnectionPool({ logger });
    const existing = pool.add(targetWithHop());
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();

    await pool.hydrate([targetWithHop()]);

    expect(disconnect).not.toHaveBeenCalled();
  });

  const changedHopCases: Array<[string, Partial<ProxyJumpHop>]> = [
    ['hostname', { hostname: '192.0.2.99' }],
    ['port', { port: 2222 }],
    ['user', { user: 'other-jump' }],
    ['hostKeyAlias', { hostKeyAlias: 'bastion-pinned' }],
    ['strictHostKeyChecking', { strictHostKeyChecking: true }],
    ['identityFile auth', { authMethod: 'key', identityFile: '/tmp/bastion.key' }],
    ['identityAgent auth', {
      sshAuthentication: {
        identitiesOnly: false,
        identityAgent: '/tmp/agent-b.sock',
        configuredIdentityFiles: [],
        identityFileDirectiveSeen: false,
        identityFileNoneSeen: false,
      },
    }],
    ['unsupportedReason', {
      sshAuthentication: {
        identitiesOnly: false,
        configuredIdentityFiles: [],
        identityFileDirectiveSeen: false,
        identityFileNoneSeen: false,
        unsupportedReason: 'ProxyJump hop "bastion" is unsupported',
      },
    }],
  ];
  it.each(changedHopCases)('disconnects when a ProxyJump hop %s changes', async (_label, overrides) => {
    const pool = new ConnectionPool({ logger });
    const existing = pool.add(targetWithHop());
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();

    await pool.hydrate([targetWithHop(overrides)]);

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(pool.get('lab')?.config.proxyJump?.[0]).toMatchObject(overrides);
    await pool.dispose();
  });

  it('disconnects when a hop is added, removed, or reordered', async () => {
    const pool = new ConnectionPool({ logger });
    const first = { ...host('lab'), proxyJump: [hop({ id: 'a' }), hop({ id: 'b' })] };
    const existing = pool.add(first);
    const disconnect = vi.spyOn(existing, 'disconnect').mockResolvedValue();

    await pool.hydrate([{ ...host('lab'), proxyJump: [hop({ id: 'b' }), hop({ id: 'a' })] }]);
    expect(disconnect).toHaveBeenCalledTimes(1);

    await pool.hydrate([{ ...host('lab'), proxyJump: [hop({ id: 'a' }), hop({ id: 'b' }), hop({ id: 'c' })] }]);
    expect(disconnect).toHaveBeenCalledTimes(2);

    await pool.hydrate([host('lab')]);
    expect(disconnect).toHaveBeenCalledTimes(3);
    await pool.dispose();
  });
});
