import type { HostConfig, RemoteHost } from '@cindy/maker-remote-ssh';
import { resolveAgentProxyUrl, buildAgentProxyEnv, buildAgentProxyEnvUppercase, buildAgentProxyMarkerContent, readRemoteMarker, writeRemoteMarker, stopProxyCodexDaemon } from './agentProxyMarkerCore.js';
export { resolveAgentProxyUrl, buildAgentProxyEnv, buildAgentProxyEnvUppercase, buildAgentProxyMarkerContent } from './agentProxyMarkerCore.js';

import type { AgentProxyTunnelState } from '../../shared/agentProxyConfig.js';
import { createLogger } from '../logger.js';
import {
  ensureTunnelForHost,
  ensureTunnelUp,
  initAgentProxyTunnelKeeper,
  isAgentProxyTunnelKeeperInitialized,
  pauseTunnelForHost,
  stopTunnelForHost,
  tunnelNeedsRebuild,
} from './agent-proxy-tunnel.js';
import { invalidateRemoteCodexMcpDaemonEnv } from './codex-remote-mcp.js';
import { getSshHostAgentProxy } from './ssh-host-prefs-store.js';

const log = createLogger('remote-ssh/agent-proxy');

export type { AgentProxyTunnelState };

const tunnelStates = new Map<string, AgentProxyTunnelState>();

export function getAgentProxyTunnelState(hostId: string): AgentProxyTunnelState | null {
  return tunnelStates.get(hostId) ?? null;
}

export function clearAgentProxyTunnelState(hostId: string): void {
  tunnelStates.delete(hostId);
  void stopTunnelForHost(hostId);
}

export async function clearAgentProxyTunnelStateAndWait(hostId: string): Promise<void> {
  tunnelStates.delete(hostId);
  await stopTunnelForHost(hostId);
}

export function handleAgentProxyMainHostDown(hostId: string): void {
  pauseTunnelForHost(hostId);
}

export async function teardownAgentProxyOnUserDisconnect(hostId: string): Promise<void> {
  await stopTunnelForHost(hostId);
}

let broadcaster: ((hostId: string) => void) | null = null;

export function initAgentProxy(deps: {
  broadcast: (hostId: string) => void;
  createTunnelHost: (cfg: HostConfig) => RemoteHost;
  getMainHost: (hostId: string) => RemoteHost | null;
}): void {
  broadcaster = deps.broadcast;
  const { getMainHost } = deps;
  initAgentProxyTunnelKeeper({
    createTunnelHost: deps.createTunnelHost,
    getPref: (hostId) => getSshHostAgentProxy(hostId),
    isMainHostReady: (hostId) => getMainHost(hostId)?.getStatus() === 'ready',
    getMainHost,
    onState: (hostId, state) => {
      if (!state) tunnelStates.delete(hostId);
      else tunnelStates.set(hostId, state);
      emitState(hostId);
    },
    logger: log,
  });
}

function emitState(hostId: string): void {
  try {
    broadcaster?.(hostId);
  } catch { }
}

let liveTurnChecker: ((hostId: string) => boolean) | null = null;

export function setAgentProxyLiveTurnChecker(fn: (hostId: string) => boolean): void {
  liveTurnChecker = fn;
}

const pendingReconcileHosts = new Set<string>();

export function hasPendingAgentProxyReconcile(hostId: string): boolean {
  return pendingReconcileHosts.has(hostId);
}

export async function ensureAgentProxyReady(host: RemoteHost): Promise<string | null> {
  const pref = getSshHostAgentProxy(host.id);
  if (!pref?.enabled) return null;
  if (pref.mode === 'env') return pref.proxyUrl;
  const { remotePort } = await ensureTunnelUp(host);
  return `http://127.0.0.1:${remotePort}`;
}

export async function getRemoteAgentProxyEnv(
  host: RemoteHost,
): Promise<Record<string, string> | null> {
  const proxyUrl = await ensureAgentProxyReady(host);
  if (!proxyUrl) return null;
  return buildAgentProxyEnv(proxyUrl);
}

export function getInstallerProxySetup(host: RemoteHost): (() => Promise<string>) | undefined {
  if (!getSshHostAgentProxy(host.id)?.enabled) return undefined;
  return async () => {
    const url = await ensureAgentProxyReady(host);
    if (!url) return '';
    const setup = buildAgentProxyMarkerContent(url);
    return /^socks5h?:/i.test(url) ? setup + 'CINDY_INSTALL_SOCKS=1\n' : setup;
  };
}

export async function getRemoteAgentProxyEnvUppercase(
  host: RemoteHost,
): Promise<Record<string, string> | null> {
  const proxyUrl = await ensureAgentProxyReady(host);
  if (!proxyUrl) return null;
  return buildAgentProxyEnvUppercase(proxyUrl);
}

export async function killRemoteCodexDaemon(
  host: Pick<RemoteHost, 'id' | 'exec'>,
  current?: () => void,
): Promise<{ ok: true } | { ok: false; reason: 'pkill_failed'; detail?: string }> {
  await invalidateRemoteCodexMcpDaemonEnv(host.id, current);
  try {
    current?.();
    const result = await stopProxyCodexDaemon(host);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().slice(0, 200);
      log.warn('failed to kill remote codex daemon', { hostId: host.id, exitCode: result.exitCode, stderr: detail });
      return { ok: false, reason: 'pkill_failed', detail };
    }
    return { ok: true };
  } catch (err) {
    current?.();
    const detail = String((err as Error).message ?? err);
    log.warn('failed to kill remote codex daemon (exec error)', { hostId: host.id, error: detail });
    return { ok: false, reason: 'pkill_failed', detail };
  } finally {
    await invalidateRemoteCodexMcpDaemonEnv(host.id, current);
  }
}

export interface ReconcileCodexAgentProxyResult {
  markerChanged: boolean;
  daemonRestarted: boolean;
  deferredForLiveTurn?: boolean;
}

export async function reconcileCodexAgentProxyEnv(
  host: RemoteHost,
): Promise<ReconcileCodexAgentProxyResult> {
  const prev = reconcileChains.get(host.id) ?? Promise.resolve();
  const run = prev.then(() => reconcileCodexAgentProxyEnvSerialized(host));
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  reconcileChains.set(host.id, tracked);
  void tracked.then(() => {
    if (reconcileChains.get(host.id) === tracked) reconcileChains.delete(host.id);
  });
  return run;
}

const reconcileChains = new Map<string, Promise<void>>();

async function reconcileCodexAgentProxyEnvSerialized(
  host: RemoteHost,
): Promise<ReconcileCodexAgentProxyResult> {
  try {
    return await doReconcileCodexAgentProxyEnv(host);
  } catch (err) {
    pendingReconcileHosts.add(host.id);
    throw err;
  }
}

async function doReconcileCodexAgentProxyEnv(
  host: RemoteHost,
): Promise<ReconcileCodexAgentProxyResult> {
  const pref = getSshHostAgentProxy(host.id);
  const desired = pref?.enabled ? buildAgentProxyMarkerContent(resolveAgentProxyUrl(pref)) : null;
  const keeperReady = isAgentProxyTunnelKeeperInitialized();
  const wantsTunnel = pref?.enabled === true && pref.mode === 'tunnel';

  const current = await readRemoteMarker(host);
  const markerDrift = current !== (desired ? desired.trim() : null);
  const tunnelDrift = wantsTunnel && keeperReady && tunnelNeedsRebuild(host, pref);

  if (!markerDrift && !tunnelDrift) {
    if (keeperReady) {
      if (wantsTunnel) {
        await ensureTunnelUp(host);
      } else {
        void stopTunnelForHost(host.id);
      }
    }
    pendingReconcileHosts.delete(host.id);
    return { markerChanged: false, daemonRestarted: false };
  }

  if (liveTurnChecker?.(host.id)) {
    pendingReconcileHosts.add(host.id);
    log.warn('agent-proxy drift deferred: live turn in progress on host', {
      hostId: host.id,
      enabled: pref != null,
      markerDrift,
      tunnelDrift,
    });
    return { markerChanged: false, daemonRestarted: false, deferredForLiveTurn: true };
  }

  if (markerDrift) {
    log.info('codex agent-proxy env marker drifted, rewriting + restarting daemon', {
      hostId: host.id,
      enabled: pref != null,
    });
    await writeRemoteMarker(host, desired);
    const kill = await killRemoteCodexDaemon(host);
    if (!kill.ok) {
      try {
        await writeRemoteMarker(host, current);
      } catch (rollbackErr) {
        log.warn('agent-proxy marker rollback after pkill failure failed', {
          hostId: host.id,
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        });
      }
      pendingReconcileHosts.add(host.id);
      return { markerChanged: true, daemonRestarted: false };
    }
  }

  if (keeperReady) {
    if (wantsTunnel) {
      ensureTunnelForHost(host, { allowRebuild: true });
      await ensureTunnelUp(host);
    } else {
      await stopTunnelForHost(host.id);
    }
  }
  pendingReconcileHosts.delete(host.id);
  return { markerChanged: markerDrift, daemonRestarted: markerDrift };
}

export async function applyAgentProxyForHost(host: RemoteHost): Promise<void> {
  const pref = getSshHostAgentProxy(host.id);
  try {
    const reconciled = await reconcileCodexAgentProxyEnv(host);
    if (reconciled.deferredForLiveTurn) {
      const existing = tunnelStates.get(host.id);
      if (existing?.phase === 'active') {
        tunnelStates.set(host.id, { phase: 'paused', remotePort: existing.remotePort });
        emitState(host.id);
      }
      return;
    }
    if (reconciled.markerChanged && !reconciled.daemonRestarted) {
      throw new Error(
        'codex daemon survived pkill after agent-proxy change; it still runs with the previous env (retry or restart the host)',
      );
    }
    if (!pref) {
      tunnelStates.delete(host.id);
      emitState(host.id);
    } else if (pref.mode === 'env') {
      tunnelStates.set(host.id, { phase: 'active' });
      emitState(host.id);
    }
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    log.warn('apply agent-proxy failed (will retry on next session)', { hostId: host.id, error: msg });
    tunnelStates.set(host.id, { phase: 'error', lastError: msg });
    emitState(host.id);
  }
}

export { disposeAllTunnels } from './agent-proxy-tunnel.js';
