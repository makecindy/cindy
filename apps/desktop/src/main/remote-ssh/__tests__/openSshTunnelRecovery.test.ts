import { RemoteHost, type HostConfig } from '@cindy/maker-remote-ssh';
import { expect, it, vi } from 'vitest';
import { OpenSshMaster, type OpenSshReverseForward } from '../../../../../../packages/maker-remote-ssh/src/OpenSshMaster.js';
import {
  disposeAllTunnels, ensureTunnelUp, getTunnelKeeperState, initAgentProxyTunnelKeeper,
} from '../agent-proxy-tunnel.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Test value: real RemoteHost forwarding lifecycle through the desktop keeper.
// PR #14530 P2: a relay could disappear while the keeper still reported active.
// Existing keeper tests fake RemoteHost, and cannot observe a relay closed event.
// Minimal input: two forwards on one ready master, one relay exits during a delayed rebind.
// Unit tier: fake OpenSSH process boundary and timers; no sockets, remote host or credentials.
it('invalidates a lost relay until its single-forward recovery finishes, keeping another forward armed', async () => {
  vi.useFakeTimers();
  const masterClosed = deferred<void>();
  const relayClosed = deferred<void>();
  const replacement = deferred<OpenSshReverseForward>();
  const makeForward = (remotePort: number): OpenSshReverseForward => {
    const closed = deferred<void>();
    return { remotePort, closed: closed.promise, close: async () => closed.resolve() };
  };
  const first: OpenSshReverseForward = {
    remotePort: 45000, closed: relayClosed.promise, close: async () => relayClosed.resolve(),
  };
  const master = {
    closed: masterClosed.promise,
    close: vi.fn(async () => masterClosed.resolve()),
    openReverseForward: vi.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(makeForward(45001))
      .mockReturnValueOnce(replacement.promise),
  };
  vi.spyOn(OpenSshMaster, 'configSupportsGssapi').mockResolvedValue(true);
  vi.spyOn(OpenSshMaster, 'connect').mockResolvedValue(master as unknown as OpenSshMaster);
  const config: HostConfig = {
    id: 'gssapi-recovery', hostname: 'server.example.test', port: 22, user: 'tester',
    authMethod: 'agent', source: 'ssh-config', managedByCindy: false,
  };
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const mainHost = new RemoteHost(config, { logger });
  let tunnelHost!: RemoteHost;
  initAgentProxyTunnelKeeper({
    createTunnelHost: cfg => (tunnelHost = new RemoteHost(cfg, { logger, enableSystemOpenSsh: true })),
    getPref: () => ({ enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 45000 }),
    isMainHostReady: () => true,
    getMainHost: () => mainHost,
    onState() {}, logger,
  });
  try {
    await expect(ensureTunnelUp(mainHost)).resolves.toEqual({ remotePort: 45000 });
    await vi.advanceTimersByTimeAsync(0);
    await tunnelHost.ensureRemoteForward({ localHost: '127.0.0.1', localPort: 7891, preferredRemotePort: 45001 });
    relayClosed.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(getTunnelKeeperState(config.id)?.phase).toBe('connecting');
    const ready = vi.fn();
    const waiting = ensureTunnelUp(mainHost).then(ready);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    expect(master.openReverseForward).toHaveBeenCalledTimes(3);
    expect(tunnelHost.listRemoteForwards()).toEqual([
      { localHost: '127.0.0.1', localPort: 7890, remotePort: 45000, armed: false },
      { localHost: '127.0.0.1', localPort: 7891, remotePort: 45001, armed: true },
    ]);
    replacement.resolve(makeForward(45000));
    await waiting;
    expect(ready).toHaveBeenCalledWith({ remotePort: 45000 });
    expect(getTunnelKeeperState(config.id)?.phase).toBe('active');
    expect(tunnelHost.getStatus()).toBe('ready');
    expect(OpenSshMaster.connect).toHaveBeenCalledOnce();
  } finally {
    await disposeAllTunnels();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
