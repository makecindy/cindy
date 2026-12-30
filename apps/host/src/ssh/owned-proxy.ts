import type { RemoteHost } from '@cindy/maker-remote-ssh';
import type { AgentProxyTunnelState, SshHostAgentProxyPref } from '../../../desktop/src/shared/agentProxyConfig.js';
import {
  buildAgentProxyEnvUppercase, buildAgentProxyMarkerContent, readRemoteMarker, resolveAgentProxyUrl,
  stopProxyCodexDaemon, writeRemoteMarker,
} from '../../../desktop/src/main/remote-ssh/agentProxyMarkerCore.js';
import { managedSshTransport } from './managed-transport.js';

type ProxyPref = SshHostAgentProxyPref | undefined | null;
export type CodexDaemonRestart = { ok: true; deferred?: true } | { ok: false; reason: 'pkill_failed' };

export function createOwnedProxy(ports: {
  pref(id: string): ProxyPref;
  live(id: string): boolean;
  capture(host: RemoteHost): Promise<() => void>;
  changed(host: RemoteHost): void;
  retirement: AbortSignal;
}) {
  const tunnels = new Map<string, {
    host: RemoteHost; key: string; url: string; stop: AbortController;
    handle: Awaited<ReturnType<RemoteHost['ensureRemoteForward']>>;
  }>();
  const states = new Map<string, AgentProxyTunnelState>();
  const queued = new Map<string, Promise<void>>();
  const resumable = new Map<string, { host: RemoteHost; key: string }>();
  const pending = new Map<string, { host: RemoteHost; restart: boolean }>();
  const liveTurnStarted = new Error('SSH proxy change deferred for a live turn');
  const restarts = new Map<string, { host: RemoteHost; run: Promise<CodexDaemonRestart> }>();
  function serialize<T>(id: string, work: () => Promise<T>) {
    const next = (queued.get(id) ?? Promise.resolve()).then(work);
    const done = next.then(() => {}, () => {});
    queued.set(id, done);
    void done.then(() => { if (queued.get(id) === done) queued.delete(id); });
    return next;
  }
  async function clearForward(id: string, preserveResume = false) {
    if (!preserveResume) resumable.delete(id);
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
    await clearForward(id, true);
    if (tunnel) resumable.set(id, { host: tunnel.host, key: tunnel.key });
  }
  function pendingFor(host: RemoteHost) {
    const existing = pending.get(host.id);
    if (existing?.host === host) return existing;
    const entry = { host, restart: false };
    pending.set(host.id, entry);
    return entry;
  }
  function deferForLiveTurn(host: RemoteHost) {
    pendingFor(host);
    const state = states.get(host.id);
    if (state?.phase === 'active') {
      states.set(host.id, { ...state, phase: 'paused' });
      ports.changed(host);
    }
    return { markerChanged: false, daemonRestarted: false, deferredForLiveTurn: true };
  }
  function forwardPlan(host: RemoteHost, pref: ProxyPref) {
    const key = JSON.stringify(pref);
    const old = tunnels.get(host.id);
    const resume = resumable.get(host.id);
    const replace = old && (old.host !== host || old.key !== key);
    const wantsTunnel = pref?.enabled && pref.mode === 'tunnel';
    const resuming = !old && resume?.host === host && resume.key === key;
    return { key, old, replace, changes: replace || (wantsTunnel && !old && !resuming) };
  }
  async function ready(host: RemoteHost, check: () => void, pref: ProxyPref) {
    check();
    const url = pref?.enabled ? resolveAgentProxyUrl(pref) : null;
    const { key, old, replace, changes } = forwardPlan(host, pref);
    const checkPref = () => {
      if (JSON.stringify(ports.pref(host.id)) !== key) throw new Error('SSH proxy configuration changed');
    };
    checkPref();
    if (changes && ports.live(host.id)) {
      deferForLiveTurn(host);
      return { url: old?.host === host ? old.url : null, deferred: true };
    }
    if (replace) await clearForward(host.id);
    check();
    checkPref();
    if (pref?.enabled && pref.mode === 'tunnel' && url && !tunnels.has(host.id)) {
      const stop = new AbortController();
      const current = await ports.capture(host);
      const assertForward = () => {
        stop.signal.throwIfAborted();
        current();
        checkPref();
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
        tunnels.set(host.id, { host, key, url, stop, handle });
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
    checkPref();
    const previousPhase = states.get(host.id)?.phase;
    if (url) states.set(host.id, pref?.mode === 'tunnel' ? { phase: 'active', remotePort: pref.remotePort } : { phase: 'active' });
    else states.delete(host.id);
    if (previousPhase !== states.get(host.id)?.phase) ports.changed(host);
    return { url, deferred: false };
  }
  async function reconcile(host: RemoteHost, check: () => void, signal?: AbortSignal) {
    const io = managedSshTransport(host, check, signal);
    const pref = ports.pref(host.id);
    const desired = pref?.enabled ? buildAgentProxyMarkerContent(resolveAgentProxyUrl(pref)) : null;
    const original = await readRemoteMarker(io);
    check();
    const markerChanged = original !== (desired?.trim() ?? null);
    const existing = pending.get(host.id);
    const needsRestart = markerChanged || (existing?.host === host && existing.restart);
    const { changes, key } = forwardPlan(host, pref);
    if ((needsRestart || changes) && ports.live(host.id)) return deferForLiveTurn(host);
    const entry = needsRestart || changes ? pendingFor(host) : existing;
    if (needsRestart && entry) {
      const wasUnconfirmed = entry.restart;
      const restore = async () => {
        if (!markerChanged) return;
        await writeRemoteMarker(io, original);
        entry.restart = wasUnconfirmed;
      };
      entry.restart = true;
      const beforeStop = () => {
        check();
        if (ports.live(host.id)) throw liveTurnStarted;
        if (JSON.stringify(ports.pref(host.id)) !== key) throw new Error('SSH proxy configuration changed');
      };
      let stopped;
      try {
        if (markerChanged) await writeRemoteMarker(io, desired);
        beforeStop();
        stopped = await stopProxyCodexDaemon(managedSshTransport(host, check, signal, beforeStop));
      } catch (error) {
        await restore().catch(() => {});
        if (error === liveTurnStarted) {
          check();
          return deferForLiveTurn(host);
        }
        throw error;
      }
      if (stopped.exitCode !== 0) {
        await restore();
        return { markerChanged: true, daemonRestarted: false };
      }
      entry.restart = false;
    }
    const { deferred } = await ready(host, check, pref);
    check();
    if (deferred) return { markerChanged, daemonRestarted: needsRestart, deferredForLiveTurn: true };
    if (entry?.host === host) pending.delete(host.id);
    return { markerChanged, daemonRestarted: needsRestart };
  }
  function restartCodex(host: RemoteHost, check: () => void, signal?: AbortSignal): Promise<CodexDaemonRestart> {
    const queuedRestart = restarts.get(host.id);
    if (queuedRestart?.host === host) return queuedRestart.run;
    const run = serialize(host.id, async (): Promise<CodexDaemonRestart> => {
      if (restarts.get(host.id)?.run === run) restarts.delete(host.id);
      pendingFor(host).restart = true;
      if (ports.live(host.id)) return { ok: true, deferred: true };
      const result = await reconcile(host, check, signal);
      if ('deferredForLiveTurn' in result && result.deferredForLiveTurn) return { ok: true, deferred: true };
      return result.daemonRestarted ? { ok: true } : { ok: false, reason: 'pkill_failed' };
    });
    restarts.set(host.id, { host, run });
    return run;
  }
  return {
    state: (id: string) => states.get(id) ?? null,
    restartCodex,
    invalidate: (id: string, reason?: 'failed' | 'disconnected') => serialize(id, async () => {
      pending.delete(id);
      await clearForward(id, reason === 'failed');
    }),
    suspend: (id: string) => serialize(id, () => suspend(id)),
    async retryDeferred(): Promise<void> {
      await Promise.allSettled([...pending].map(([id, entry]) => serialize(id, async () => {
        if (pending.get(id) !== entry || entry.host.getStatus() !== 'ready' || ports.live(id)) return;
        const check = await ports.capture(entry.host);
        await reconcile(entry.host, check, ports.retirement);
      })));
    },
    async close() {
      restarts.clear();
      await Promise.allSettled([...queued.values()]);
      await Promise.allSettled([...tunnels.keys()].map(id => clearForward(id)));
      states.clear();
      resumable.clear();
      pending.clear();
    },
    env: (host: RemoteHost, check: () => void) => serialize(host.id, async () => {
      const { url } = await ready(host, check, ports.pref(host.id));
      return url ? buildAgentProxyEnvUppercase(url) : null;
    }),
    installer: (host: RemoteHost, check: () => void) => async () => serialize(host.id, async () => {
      const { url } = await ready(host, check, ports.pref(host.id));
      return url ? buildAgentProxyMarkerContent(url) + (/^socks5h?:/i.test(url) ? 'CINDY_INSTALL_SOCKS=1\n' : '') : '';
    }),
    reconcile: (host: RemoteHost, check: () => void, signal?: AbortSignal) =>
      serialize(host.id, () => reconcile(host, check, signal)),
  };
}
