import type { RemoteHost } from '@cindy/maker-remote-ssh';
import type { AgentProxyTunnelState, SshHostAgentProxyPref } from '../../../desktop/src/shared/agentProxyConfig.js';
import {
  buildAgentProxyEnvUppercase, buildAgentProxyMarkerContent, readRemoteMarker, resolveAgentProxyUrl,
  stopProxyCodexDaemon, writeRemoteMarker,
} from '../../../desktop/src/main/remote-ssh/agentProxyMarkerCore.js';
import { managedSshTransport } from './managed-transport.js';

export function createOwnedProxy(ports: {
  pref(id: string): SshHostAgentProxyPref | undefined | null;
  live(id: string): boolean;
  capture(host: RemoteHost): Promise<() => void>;
  changed(host: RemoteHost): void;
  retirement: AbortSignal;
}) {
  const tunnels = new Map<string, {
    host: RemoteHost; key: string; stop: AbortController;
    handle: Awaited<ReturnType<RemoteHost['ensureRemoteForward']>>;
  }>();
  const states = new Map<string, AgentProxyTunnelState>();
  const queued = new Map<string, Promise<void>>();
  const resumable = new Map<string, { host: RemoteHost; key: string }>();
  const deferred = new Map<string, RemoteHost>();
  function serialize<T>(id: string, work: () => Promise<T>) {
    const next = (queued.get(id) ?? Promise.resolve()).then(work);
    const done = next.then(() => {}, () => {});
    queued.set(id, done);
    void done.then(() => { if (queued.get(id) === done) queued.delete(id); });
    return next;
  }
  async function clear(id: string) {
    resumable.delete(id);
    deferred.delete(id);
    const tunnel = tunnels.get(id);
    tunnels.delete(id);
    states.delete(id);
    if (tunnel) {
      tunnel.stop.abort();
      await tunnel.handle.close();
    }
  }
  async function suspend(id: string) {
    const tunnel = tunnels.get(id);
    await clear(id);
    if (tunnel) resumable.set(id, { host: tunnel.host, key: tunnel.key });
  }
  async function ready(host: RemoteHost, check: () => void) {
    check();
    const pref = ports.pref(host.id);
    const url = pref?.enabled ? resolveAgentProxyUrl(pref) : null;
    const key = JSON.stringify(pref);
    const old = tunnels.get(host.id);
    if (old && (old.host !== host || old.key !== key)) await clear(host.id);
    check();
    if (pref?.enabled && pref.mode === 'tunnel' && !tunnels.has(host.id)) {
      const stop = new AbortController();
      const current = await ports.capture(host);
      const assertForward = () => {
        stop.signal.throwIfAborted();
        current();
        if (JSON.stringify(ports.pref(host.id)) !== key) throw new Error('SSH proxy configuration changed');
      };
      check();
      states.set(host.id, { phase: 'connecting', remotePort: pref.remotePort });
      ports.changed(host);
      try {
        const handle = await host.ensureRemoteForward({
          localHost: pref.localHost, localPort: pref.localPort, preferredRemotePort: pref.remotePort, exactRemotePort: true,
          admission: { assertCurrent: assertForward, signal: AbortSignal.any([ports.retirement, stop.signal]) },
        });
        try { check(); assertForward(); }
        catch (error) { stop.abort(); await handle.close(); throw error; }
        resumable.delete(host.id);
        tunnels.set(host.id, { host, key, stop, handle });
      } catch (error) {
        stop.abort();
        states.delete(host.id);
        check();
        states.set(host.id, { phase: 'error' });
        ports.changed(host);
        throw error;
      }
    }
    check();
    const previousPhase = states.get(host.id)?.phase;
    if (url) states.set(host.id, pref?.mode === 'tunnel' ? { phase: 'active', remotePort: pref.remotePort } : { phase: 'active' });
    else states.delete(host.id);
    if (previousPhase !== states.get(host.id)?.phase) ports.changed(host);
    return url;
  }
  const proxy = {
    state: (id: string) => states.get(id) ?? null,
    invalidate: (id: string) => serialize(id, () => clear(id)),
    suspend: (id: string) => serialize(id, () => suspend(id)),
    async retryDeferred(): Promise<void> {
      const retries = [];
      for (const [id, host] of deferred) {
        if (host.getStatus() !== 'ready' || ports.live(id)) continue;
        deferred.delete(id);
        retries.push(ports.capture(host).then(check => proxy.reconcile(host, check, ports.retirement)).catch(() => {
          if (!ports.retirement.aborted && !deferred.has(id)) deferred.set(id, host);
        }));
      }
      await Promise.allSettled(retries);
    },
    async close() {
      await Promise.allSettled([...queued.values()]);
      await Promise.allSettled([...tunnels.keys()].map(clear));
      states.clear();
      resumable.clear();
      deferred.clear();
    },
    env: (host: RemoteHost, check: () => void) => serialize(host.id, async () => {
      const url = await ready(host, check);
      return url ? buildAgentProxyEnvUppercase(url) : null;
    }),
    installer: (host: RemoteHost, check: () => void) => async () => serialize(host.id, async () => {
      const url = await ready(host, check);
      return url ? buildAgentProxyMarkerContent(url) + (/^socks5h?:/i.test(url) ? 'CINDY_INSTALL_SOCKS=1\n' : '') : '';
    }),
    reconcile: (host: RemoteHost, check: () => void, signal?: AbortSignal) => serialize(host.id, async () => {
      const io = managedSshTransport(host, check, signal);
      const pref = ports.pref(host.id);
      const desired = pref?.enabled ? buildAgentProxyMarkerContent(resolveAgentProxyUrl(pref)) : null;
      const original = await readRemoteMarker(io);
      check();
      const markerChanged = original !== (desired?.trim() ?? null);
      const previous = tunnels.get(host.id);
      const wantsTunnel = pref?.enabled && pref.mode === 'tunnel';
      const key = JSON.stringify(pref);
      const resume = resumable.get(host.id);
      const resuming = !previous && resume?.host === host && resume.key === key;
      const deferForLiveTurn = () => {
        deferred.set(host.id, host);
        if (states.get(host.id)?.phase === 'active') {
          states.set(host.id, { ...states.get(host.id), phase: 'paused' });
          ports.changed(host);
        }
        return { markerChanged: false, daemonRestarted: false, deferredForLiveTurn: true };
      };
      if ((markerChanged || (wantsTunnel && !previous && !resuming) || (previous && previous.key !== key)) && ports.live(host.id)) {
        return deferForLiveTurn();
      }
      deferred.delete(host.id);
      if (markerChanged) {
        await writeRemoteMarker(io, desired);
        check();
        if (ports.live(host.id)) {
          await writeRemoteMarker(io, original);
          return deferForLiveTurn();
        }
        const stopped = await stopProxyCodexDaemon(io).catch(async error => {
          await writeRemoteMarker(io, original).catch(() => {});
          throw error;
        });
        if (stopped.exitCode !== 0) {
          await writeRemoteMarker(io, original);
          return { markerChanged, daemonRestarted: false };
        }
      }
      await ready(host, check);
      return { markerChanged, daemonRestarted: markerChanged };
    }),
  };
  return proxy;
}
