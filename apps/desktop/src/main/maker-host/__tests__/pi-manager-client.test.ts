import { describe, expect, it, vi, beforeEach } from 'vitest';

const {
  mockProbePiManager,
  mockInstallPiManagerBundle,
  mockEnsurePiManagerDaemon,
  mockTailDaemonLog,
  mockStatSync,
  realShellQuoteRef,
} = vi.hoisted(() => ({
  mockProbePiManager: vi.fn(),
  mockInstallPiManagerBundle: vi.fn(),
  mockEnsurePiManagerDaemon: vi.fn(),
  mockTailDaemonLog: vi.fn(),
  mockStatSync: vi.fn(),
  realShellQuoteRef: { fn: null as null | ((s: string) => string) },
}));

vi.mock('../../remote-ssh/agent-proxy.js', () => ({
  getInstallerProxySetup: () => undefined,
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/fake/test/app',
    getPath: () => '/fake/test/userData',
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

vi.mock('@cindy/maker-remote-ssh', () => ({
  probePiManager: mockProbePiManager,
  installPiManagerBundle: mockInstallPiManagerBundle,
  ensurePiManagerDaemon: mockEnsurePiManagerDaemon,
  tailDaemonLog: mockTailDaemonLog,
  shellQuote: (s: string) => realShellQuoteRef.fn!(s),
  BUNDLED_NODE_INSTALL_SH: 'NODE_INSTALL_START ${NODE_VER}\nNODE_INSTALL_DONE 22.13.0\n',
  BUNDLED_NODE_VERSION: '22.13.0',
  REMOTE_SERVER_SCHEMA_VERSION: 'v1',
}));

import { shellQuote as realShellQuote, killRemotePiManagerSession } from '../pi-remote-transport.js';
realShellQuoteRef.fn = realShellQuote;

vi.mock('@cindy/maker-pi-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-pi-manager')>();
  return {
    ...actual,
    PI_MANAGER_BUNDLE_VERSION: '0.1.0',
    METHODS: {
      PROTOCOL_HELLO: 'protocol/hello',
      PI_ENSURE: 'pi/ensure',
      PI_KILL: 'pi/kill',
      PI_LIST: 'pi/list',
      PI_SHUTDOWN: 'pi/shutdown',
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    statSync: mockStatSync,
    default: { ...actual, statSync: mockStatSync },
  };
});

import type { RemoteHost } from '@cindy/maker-remote-ssh';

function makeHost(id: string): RemoteHost {
  return {
    id,
    exec: vi.fn(async () => ({ exitCode: 0, stdout: 'NO_DAEMON', stderr: '' })),
  } as unknown as RemoteHost;
}

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

function makeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => makeLogger()),
  };
}

const FULL_PROBE = {
  nodeReady: true,
  piManagerInstalled: true,
  piManagerVersion: '0.1.0',
  piManagerProtocolVersion: 1,
  installDir: '/home/u/.xdt-server/v1',
  nodeBinaryPath: '/home/u/.xdt-server/v1/node/bin/node',
  piManagerBinaryPath: '/home/u/.xdt-server/v1/pi-manager/pi-manager.mjs',
  piManagerSockPath: '/home/u/.xdt-server/v1/pi-manager/pi-manager.sock',
};

const PROBE_NO_NODE = { ...FULL_PROBE, nodeReady: false };

const PROBE_NO_MGR = { ...FULL_PROBE, piManagerInstalled: false, piManagerVersion: null, piManagerProtocolVersion: null };
const PROBE_STALE_VERSION = { ...FULL_PROBE, piManagerVersion: '0.0.9' };
const PROBE_INCOMPATIBLE_PROTOCOL = { ...FULL_PROBE, piManagerProtocolVersion: 999 };

import { ensurePiManagerInstalled } from '../pi-manager-client.js';

describe('ensurePiManagerInstalled (post-retirement: pi-manager only)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStatSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
  });

  it('auto-installs bundled node when missing (round 22: pi independent, no CC/CX dependency)', async () => {
    mockProbePiManager
      .mockResolvedValueOnce(PROBE_NO_NODE)
      .mockResolvedValueOnce(PROBE_NO_MGR);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = {
      id: 'h1',
      exec: vi.fn(async () => ({ exitCode: 0, stdout: 'NODE_INSTALL_DONE 22.13.0\n', stderr: '' })),
    } as unknown as RemoteHost;
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(host.exec).toHaveBeenCalledWith(
      'bash -s',
      expect.objectContaining({ label: 'pi-manager-node-install', input: expect.stringContaining('NODE_INSTALL_START') }),
    );
    expect(mockProbePiManager).toHaveBeenCalledTimes(2);
    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
  });

  it('throws when node auto-install fails (still no python fallback)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_NO_NODE);
    const host = {
      id: 'h1',
      exec: vi.fn(async () => ({ exitCode: 7, stdout: '', stderr: 'download failed' })),
    } as unknown as RemoteHost;
    const logger = makeLogger();

    await expect(ensurePiManagerInstalled(host, logger)).rejects.toThrow(/Node\.js install failed/);
    expect(mockInstallPiManagerBundle).not.toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).not.toHaveBeenCalled();
  });

  it('fast path: skips install when version matches (pi-manager already up to date)', async () => {
    mockProbePiManager.mockResolvedValue(FULL_PROBE);
    const host = makeHost('h2');
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(mockProbePiManager).toHaveBeenCalledWith(host);
    expect(mockInstallPiManagerBundle).not.toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('already installed and up to date'),
      expect.anything(),
    );
  });

  it('installs when pi-manager is not installed (no python daemon fallback)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_NO_MGR);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = makeHost('h3');
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(mockProbePiManager).toHaveBeenCalledWith(host);
    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
  });

  it('version stale + daemon dead → silently upgrades disk bundle (no force kill needed, round 22)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_STALE_VERSION);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = {
      id: 'h4',
      exec: vi.fn(async (cmd: string, opts?: { label?: string }) => {
        if (opts?.label === 'pi-manager-daemon-alive-check') {
          return { exitCode: 0, stdout: 'DEAD\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'NO_DAEMON', stderr: '' };
      }),
    } as unknown as RemoteHost;
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(host.exec).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: 'pi-manager-daemon-force-kill' }),
    );
    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('no live daemon'),
      expect.anything(),
    );
  });

  it('version stale + daemon alive → defers upgrade (does NOT kill alive daemon, round 22)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_STALE_VERSION);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = {
      id: 'h4',
      exec: vi.fn(async (cmd: string, opts?: { label?: string }) => {
        if (opts?.label === 'pi-manager-daemon-alive-check') {
          return { exitCode: 0, stdout: 'ALIVE\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'NO_DAEMON', stderr: '' };
      }),
    } as unknown as RemoteHost;
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(mockInstallPiManagerBundle).not.toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
    expect(host.exec).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: 'pi-manager-daemon-force-kill' }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('deferring bundle upgrade'),
      expect.anything(),
    );
  });

  it('stale pidfile PID reused by another install-root daemon → NOT alive → upgrades (round 42 P2)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_STALE_VERSION);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = {
      id: 'h4',
      exec: vi.fn(async (cmd: string, opts?: { label?: string }) => {
        if (opts?.label === 'pi-manager-daemon-alive-check') {
          return { exitCode: 0, stdout: 'DEAD\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'NO_DAEMON', stderr: '' };
      }),
    } as unknown as RemoteHost;
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('no live daemon'),
      expect.anything(),
    );
  });

  it('protocol incompatible (version matches but protocol drifted) forces reinstall (round 14 GAP-5)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_INCOMPATIBLE_PROTOCOL);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = makeHost('h6');
    const logger = makeLogger();

    await ensurePiManagerInstalled(host, logger);

    expect(host.exec).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: 'pi-manager-daemon-force-kill' }),
    );
    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledWith(host, expect.objectContaining({ protocolVersion: 1 }));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('protocol mismatch'),
      expect.anything(),
    );
  });

  it('deduplicates concurrent ensurePiManagerInstalled for same host (round 12 MEDIUM-3)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_NO_MGR);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = makeHost('h7');
    const logger = makeLogger();

    await Promise.all([
      ensurePiManagerInstalled(host, logger),
      ensurePiManagerInstalled(host, logger),
    ]);

    expect(mockProbePiManager).toHaveBeenCalledTimes(1);
    expect(mockInstallPiManagerBundle).toHaveBeenCalledTimes(1);
    expect(mockEnsurePiManagerDaemon).toHaveBeenCalledTimes(1);
  });

  it('version stale + daemon-alive-check fails → falls through to upgrade (STILL_ALIVE only in protocol-mismatch kill, round 22)', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_STALE_VERSION);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: true });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const host = makeHost('h8');
    host.exec = vi.fn(async () => ({
      exitCode: 1,
      stdout: 'STILL_ALIVE',
      stderr: 'process in D state',
    })) as never;
    const logger = makeLogger();

    await expect(ensurePiManagerInstalled(host, logger)).resolves.toBeUndefined();
    expect(mockInstallPiManagerBundle).toHaveBeenCalled();
  });

  it('throws when installPiManagerBundle returns ready=false', async () => {
    mockProbePiManager.mockResolvedValue(PROBE_NO_MGR);
    mockInstallPiManagerBundle.mockResolvedValue({ ready: false, error: 'upload failed' });
    mockStatSync.mockImplementation((p: string) => {
      if (p.includes('maker-pi-manager') && p.endsWith('.mjs')) {
        return { isFile: () => true, size: 1024 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const host = makeHost('h5');
    const logger = makeLogger();

    await expect(ensurePiManagerInstalled(host, logger)).rejects.toThrow(
      'pi-manager install failed',
    );
    expect(mockEnsurePiManagerDaemon).not.toHaveBeenCalled();
  });
});

import { killRemotePiManagerDaemon } from '../pi-manager-client.js';

describe('killRemotePiManagerDaemon (round 18-U3: identity binding)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProbePiManager.mockResolvedValue(PROBE_STALE_VERSION);
  });

  it('kill script binds identity to socket path (grep -Fq -- --socket) and NO_DAEMON does not kill', async () => {
    let killScript = '';
    const host = {
      id: 'h-kill',
      exec: vi.fn(async (cmd: string) => {
        killScript = cmd;
        return { exitCode: 0, stdout: 'NO_DAEMON\n', stderr: '' };
      }),
    } as unknown as RemoteHost;

    await killRemotePiManagerDaemon(host);
    expect(host.exec).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: 'pi-manager-daemon-force-kill' }),
    );
    expect(killScript).toContain('--socket $MGR_SOCK');
    expect(killScript).toContain('grep -Fq');
    expect(killScript).toContain('NO_DAEMON; exit 0');
    expect(killScript).toContain('kill "$PID" >/dev/null 2>&1 || true');
  });

  it('STILL_ALIVE (exit 1) throws — must not silently continue', async () => {
    const host = {
      id: 'h-kill2',
      exec: vi.fn(async () => ({ exitCode: 1, stdout: 'STILL_ALIVE\n', stderr: '' })),
    } as unknown as RemoteHost;

    await expect(killRemotePiManagerDaemon(host)).rejects.toThrow(/force-kill failed/);
  });
});

it.each([
  ['SESSION_NOT_FOUND', 'daemon diagnostic'],
  ['SESSION_NOT_FOUND', ''],
  ['RPC_TIMEOUT', 'daemon diagnostic'],
])('handles pi/kill %s with daemon tail %j', async (code, tail) => {
  mockTailDaemonLog.mockResolvedValueOnce(tail);
  mockProbePiManager.mockResolvedValueOnce(FULL_PROBE);
  let receive!: (chunk: Buffer) => void;
  const methods: string[] = [];
  const host = makeHost('remote');
  host.execStream = vi.fn().mockResolvedValue({
    onStdoutBytes(callback: typeof receive) { receive = callback; },
    onStderr: vi.fn(), onClose: vi.fn(), onError: vi.fn(), kill: vi.fn(),
    write(chunk: Buffer) {
      const { id, method } = JSON.parse(chunk.toString());
      methods.push(method);
      const reply = method === 'protocol/hello'
        ? { result: { protocolVersion: 1 } }
        : { error: { code, message: 'kill failed', data: { sessionId: 'original' } } };
      receive(Buffer.from(JSON.stringify({ type: 'response', id, ...reply }) + '\n'));
    },
  });
  const cleanup = killRemotePiManagerSession(host, 'original', makeLogger());
  if (code === 'SESSION_NOT_FOUND') {
    await expect(cleanup).resolves.toBeUndefined();
  } else {
    await expect(cleanup).rejects.toMatchObject({
      code, data: { sessionId: 'original' }, message: 'RPC_TIMEOUT: kill failed\ndaemon log tail: daemon diagnostic',
    });
  }
  expect(methods).toEqual(['protocol/hello', 'pi/kill']);
});
