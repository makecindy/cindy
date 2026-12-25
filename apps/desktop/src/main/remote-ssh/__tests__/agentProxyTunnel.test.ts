import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HostConfig } from '@cindy/maker-remote-ssh';

import {
  disposeAllTunnels,
  ensureTunnelForHost,
  ensureTunnelUp,
  getTunnelKeeperState,
  initAgentProxyTunnelKeeper,
  pauseTunnelForHost,
  stopTunnelForHost,
  type TunnelKeeperState,
} from '../agent-proxy-tunnel';
import type { SshHostAgentProxyPref } from '../ssh-host-prefs-store';

interface StatusSnap {
  config: { id: string };
  status: string;
  lastError?: string;
  statusChangedAt: number;
}

class FakeTunnelConn {
  status = 'disconnected';
  listeners = new Set<(snap: StatusSnap) => void>();
  armCalls: Array<Record<string, unknown>> = [];
  execCalls: string[] = [];
  armFailuresRemaining = 0;
  cleanupExitCode = 10;
  disconnectCount = 0;
  constructor(public id: string) {}
  getStatus() {
    return this.status;
  }
  onStatus(cb: (snap: StatusSnap) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emitStatus(status: string, lastError?: string) {
    this.status = status;
    for (const cb of [...this.listeners]) {
      cb({ config: { id: this.id }, status, lastError, statusChangedAt: 0 });
    }
  }
  async connect() {
    this.status = 'ready';
  }
  async ensureRemoteForward(spec: Record<string, unknown>) {
    this.armCalls.push(spec);
    if (this.armFailuresRemaining > 0) {
      this.armFailuresRemaining -= 1;
      throw new Error('remote port forwarding failed on test-host (tried 127.0.0.1:45000)');
    }
    return { remotePort: spec.preferredRemotePort as number, close: async () => {} };
  }
  async exec(cmd: string) {
    this.execCalls.push(cmd);
    return { stdout: '', stderr: 'declined', exitCode: this.cleanupExitCode, signal: null };
  }
  async disconnect() {
    this.disconnectCount += 1;
    this.status = 'disconnected';
  }
}

const HOST_CFG: HostConfig = {
  id: 'test-host',
  hostname: '10.0.0.1',
  port: 22,
  user: 'deploy',
  authMethod: 'agent' as const,
  source: 'manual' as const,
  managedByCindy: false,
};

const TUNNEL_PREF: SshHostAgentProxyPref = {
  enabled: true,
  mode: 'tunnel',
  localHost: '127.0.0.1',
  localPort: 7890,
  remotePort: 45000,
};

function makeHarness(opts: { pref?: SshHostAgentProxyPref | null; mainReady?: boolean } = {}) {
  const conns: FakeTunnelConn[] = [];
  const states: Array<TunnelKeeperState | null> = [];
  const harness = {
    pref: opts.pref === undefined ? TUNNEL_PREF : opts.pref,
    mainReady: opts.mainReady ?? true,
    mainExecResult: { stdout: '4242', stderr: '', exitCode: 0, signal: null },
    setupConn: (_conn: FakeTunnelConn) => {},
    conns,
    states,
    mainHost: {
      id: 'test-host',
      config: HOST_CFG,
      getStatus: () => (harness.mainReady ? 'ready' : 'disconnected'),
      exec: async () => harness.mainExecResult,
    },
  };
  initAgentProxyTunnelKeeper({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createTunnelHost: (cfg) => {
      const conn = new FakeTunnelConn(cfg.id);
      harness.setupConn(conn);
      conns.push(conn);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return conn as any;
    },
    getPref: () => harness.pref,
    isMainHostReady: () => harness.mainReady,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getMainHost: () => (harness.mainReady ? (harness.mainHost as any) : null),
    onState: (_hostId, state) => {
      states.push(state);
    },
    logger: { info: () => {}, warn: () => {} },
  });
  return harness;
}

beforeEach(async () => {
  await disposeAllTunnels();
});

afterEach(async () => {
  vi.useRealTimers();
  await disposeAllTunnels();
});

describe('agent-proxy tunnel keeper', () => {
  it('rejects trust failures promptly and retries only on a new ensure', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const trustError = Object.assign(new Error('[SSH_HOST_UNVERIFIED]'), {
      code: 'SSH_HOST_UNVERIFIED',
    });
    h.setupConn = (conn) => {
      vi.spyOn(conn, 'connect').mockRejectedValueOnce(trustError);
    };
    const rejected = vi.fn();
    const first = ensureTunnelUp(h.mainHost as any).catch(rejected);
    const second = ensureTunnelUp(h.mainHost as any).catch(rejected);
    await vi.advanceTimersByTimeAsync(0);
    expect(getTunnelKeeperState('test-host')).toMatchObject({
      phase: 'error',
      lastError: trustError.message,
    });
    expect(rejected.mock.calls).toEqual([[trustError], [trustError]]);
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.conns[0]!.connect).toHaveBeenCalledTimes(1);
    await expect(ensureTunnelUp(h.mainHost as any)).resolves.toEqual({ remotePort: 45000 });
    expect(getTunnelKeeperState('test-host')).toMatchObject({ phase: 'active' });
  });

  it('connects the dedicated conn, arms the fixed port and reports active', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(result).toEqual({ remotePort: 45000 });
    expect(h.conns).toHaveLength(1);
    expect(h.conns[0]!.armCalls[0]).toMatchObject({
      localHost: '127.0.0.1',
      localPort: 7890,
      preferredRemotePort: 45000,
      exactRemotePort: true,
    });
    expect(getTunnelKeeperState('test-host')).toMatchObject({ phase: 'active', remotePort: 45000 });
  });

  it('does nothing when the pref is off or env-mode', async () => {
    const h = makeHarness({ pref: null });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any);
    expect(h.conns).toHaveLength(0);
    h.pref = { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:7890' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any);
    expect(h.conns).toHaveLength(0);
  });

  it('pauses (no connect attempts) while the main connection is down, resumes on ensure', async () => {
    const h = makeHarness({ mainReady: false });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any);
    await vi.waitFor(() => {
      expect(getTunnelKeeperState('test-host')?.phase).toBe('paused');
    });
    expect(h.conns[0]!.armCalls).toHaveLength(0);

    h.mainReady = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
  });

  it('retries the busy fixed port, runs stale-listener cleanup after 2 failures, then re-arms', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.setupConn = (conn) => {
      conn.armFailuresRemaining = 2;
      conn.cleanupExitCode = 0;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const upPromise = ensureTunnelUp(h.mainHost as any, 60_000);
    upPromise.catch(() => {});
    await vi.waitFor(() => {
      expect(h.conns[0]!.armCalls.length).toBe(1);
    });
    expect(h.conns[0]!.execCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => {
      expect(h.conns[0]!.execCalls.length).toBeGreaterThanOrEqual(1);
    });
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => {
      expect(h.conns[0]!.armCalls.length).toBe(3);
    });
    await expect(upPromise).resolves.toEqual({ remotePort: 45000 });
    const cleanupScript = h.conns[0]!.execCalls.join('\n');
    expect(cleanupScript).toContain('PORT=45000');
    expect(cleanupScript).toContain('PROTECT=4242');
    expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
  });

  it('declined cleanup keeps waiting with backoff instead of killing anything', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.setupConn = (conn) => {
      conn.armFailuresRemaining = 99;
      conn.cleanupExitCode = 11;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any);
    await vi.waitFor(() => {
      expect(h.conns).toHaveLength(1);
    });
    const conn = h.conns[0]!;
    await vi.waitFor(() => {
      expect(conn.armCalls.length).toBeGreaterThanOrEqual(1);
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => {
      expect(conn.armCalls.length).toBeGreaterThanOrEqual(2);
    });
    await vi.waitFor(() => {
      expect(conn.execCalls.length).toBeGreaterThanOrEqual(1);
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getTunnelKeeperState('test-host')?.phase).toBe('port-busy');
    expect(conn.execCalls).toHaveLength(1);
  });

  it('takes over reconnection with unbounded backoff after the conn reaches failed', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    const conn = h.conns[0]!;
    const connectSpy = vi.spyOn(conn, 'connect');
    conn.emitStatus('failed', 'keepalive timeout');
    expect(getTunnelKeeperState('test-host')).toMatchObject({ phase: 'error', lastError: 'keepalive timeout' });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => {
      expect(connectSpy).toHaveBeenCalled();
    });
    await vi.waitFor(() => {
      expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
    });
  });

  it('keeps a live tunnel serving while the main connection is down (pause ≠ teardown)', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    h.mainReady = false;
    pauseTunnelForHost('test-host');
    expect(h.conns[0]!.disconnectCount).toBe(0);
    expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
  });

  it('stopTunnelForHost tears down the conn and clears state', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    await stopTunnelForHost('test-host');
    expect(h.conns[0]!.disconnectCount).toBe(1);
    expect(getTunnelKeeperState('test-host')).toBeNull();
    expect(h.states[h.states.length - 1]).toBeNull();
  });

  it('keeps serving the old tunnel when the pref changes without rebuild permission', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(1);
    h.pref = { ...TUNNEL_PREF, remotePort: 45001 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(result).toEqual({ remotePort: 45000 });
    expect(h.conns).toHaveLength(1);
    expect(h.conns[0]!.disconnectCount).toBe(0);
  });

  it('rebuilds when the main host connection config changes with the same pref (R3 review P1)', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(1);
    h.mainHost.config = { ...HOST_CFG, hostname: '10.0.0.2' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any, { allowRebuild: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(2);
    await vi.waitFor(() => {
      expect(h.conns[0]!.disconnectCount).toBe(1);
    });
  });

  it('rebuilds when effective SSH agent metadata changes', async () => {
    const h = makeHarness();
    h.mainHost.config = {
      ...HOST_CFG,
      sshAuthentication: {
        identitiesOnly: false,
        identityAgent: '/tmp/agent-a.sock',
        configuredIdentityFiles: [],
        identityFileDirectiveSeen: false,
        identityFileNoneSeen: false,
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    h.mainHost.config = {
      ...h.mainHost.config,
      sshAuthentication: {
        ...h.mainHost.config.sshAuthentication!,
        identityAgent: '/tmp/agent-b.sock',
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any, { allowRebuild: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(2);
  });

  it('late teardown of a replaced entry does not clobber the new active state (R3 review P2)', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    const old = h.conns[0]!;
    let releaseDisconnect: (() => void) | null = null;
    old.disconnect = async () => {
      await new Promise<void>((resolve) => {
        releaseDisconnect = resolve;
      });
      old.disconnectCount += 1;
      old.status = 'disconnected';
    };
    h.pref = { ...TUNNEL_PREF, remotePort: 45001 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any, { allowRebuild: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
    releaseDisconnect!();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.states[h.states.length - 1]).toMatchObject({ phase: 'active', remotePort: 45001 });
    expect(getTunnelKeeperState('test-host')?.phase).toBe('active');
  });

  it('rebuilds the tunnel when the pref target changes and rebuild is allowed (reconcile path)', async () => {
    const h = makeHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(h.conns).toHaveLength(1);
    h.pref = { ...TUNNEL_PREF, remotePort: 45001 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any, { allowRebuild: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await ensureTunnelUp(h.mainHost as any, 5_000);
    expect(result).toEqual({ remotePort: 45001 });
    expect(h.conns).toHaveLength(2);
    await vi.waitFor(() => {
      expect(h.conns[0]!.disconnectCount).toBe(1);
    });
    expect(h.conns[1]!.armCalls[0]).toMatchObject({ preferredRemotePort: 45001 });
  });

  it('late in-flight cycle of a stopped entry does not pollute the reported state', async () => {
    const h = makeHarness();
    let releaseArm: (() => void) | null = null;
    h.setupConn = (conn) => {
      const baseArm = conn.ensureRemoteForward.bind(conn);
      conn.ensureRemoteForward = async (spec: Record<string, unknown>) => {
        await new Promise<void>((resolve) => {
          releaseArm = resolve;
        });
        return baseArm(spec);
      };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ensureTunnelForHost(h.mainHost as any);
    await vi.waitFor(() => {
      expect(releaseArm).not.toBeNull();
    });
    await stopTunnelForHost('test-host');
    expect(h.states[h.states.length - 1]).toBeNull();
    releaseArm!();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.states[h.states.length - 1]).toBeNull();
    expect(getTunnelKeeperState('test-host')).toBeNull();
  });
});
