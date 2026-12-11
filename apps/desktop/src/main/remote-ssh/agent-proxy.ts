import type { HostConfig, RemoteHost } from '@cindy/maker-remote-ssh';
import { REMOTE_AGENT_PROXY_ENV_PATH, REMOTE_INSTALL_ROOT } from '@cindy/maker-remote-ssh';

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
import { getSshHostAgentProxy, type SshHostAgentProxyPref } from './ssh-host-prefs-store.js';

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

export function resolveAgentProxyUrl(pref: SshHostAgentProxyPref): string {
  return pref.mode === 'env' ? pref.proxyUrl : `http://127.0.0.1:${pref.remotePort}`;
}

export function buildAgentProxyEnv(proxyUrl: string): Record<string, string> {
  const noProxy = 'localhost,127.0.0.1,::1';
  return {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: noProxy,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    no_proxy: noProxy,
  };
}

export function buildAgentProxyEnvUppercase(proxyUrl: string): Record<string, string> {
  const { HTTPS_PROXY, HTTP_PROXY, NO_PROXY } = buildAgentProxyEnv(proxyUrl);
  return { HTTPS_PROXY, HTTP_PROXY, NO_PROXY };
}

export function buildAgentProxyMarkerContent(proxyUrl: string): string {
  const lines = ['# Written by Cindy — agent proxy tunnel env. Sourced by the codex daemon wrapper.'];
  for (const [key, value] of Object.entries(buildAgentProxyEnv(proxyUrl))) {
    lines.push(`export ${key}='${value}'`);
  }
  lines.push('');
  return lines.join('\n');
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

async function readRemoteMarker(host: RemoteHost): Promise<string | null> {
  const result = await host.exec(
    `bash -c 'cat "${REMOTE_AGENT_PROXY_ENV_PATH}" 2>/dev/null || true'`,
    { timeoutMs: 10_000, label: 'read-agent-proxy-marker' },
  );
  const content = result.stdout.trim();
  return content ? content : null;
}

async function writeRemoteMarker(host: RemoteHost, content: string | null): Promise<void> {
  if (content == null) {
    const result = await host.exec(`bash -c 'rm -f "${REMOTE_AGENT_PROXY_ENV_PATH}"'`, {
      timeoutMs: 10_000,
      label: 'delete-agent-proxy-marker',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `delete agent-proxy marker failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`,
      );
    }
    return;
  }
  const result = await host.exec(
    `bash -c 'mkdir -p "${REMOTE_INSTALL_ROOT}" && cat > "${REMOTE_AGENT_PROXY_ENV_PATH}"'`,
    { timeoutMs: 10_000, label: 'write-agent-proxy-marker', input: content },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `write agent-proxy marker failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`,
    );
  }
}

export async function killRemoteCodexDaemon(
  host: RemoteHost,
): Promise<{ ok: true } | { ok: false; reason: 'pkill_failed'; detail?: string }> {
  const killScript = `
USER_NAME=$(id -un 2>/dev/null)
if [ -z "$USER_NAME" ]; then echo "id -un returned empty" >&2; exit 2; fi
PAT='\\.xdt-server.*codex-home.*[c]odex app-server'
pkill -u "$USER_NAME" -f "$PAT"
rc=$?
case "$rc" in
  0) ;;
  1) exit 0 ;;
  *) echo "pkill rc=$rc" >&2; exit "$rc" ;;
esac
i=0
while [ $i -lt 5 ]; do
  pgrep -u "$USER_NAME" -f "$PAT" >/dev/null 2>&1 || exit 0
  i=$((i+1)); sleep 1
done
pkill -9 -u "$USER_NAME" -f "$PAT" 2>/dev/null || true
i=0
while [ $i -lt 2 ]; do
  pgrep -u "$USER_NAME" -f "$PAT" >/dev/null 2>&1 || exit 0
  i=$((i+1)); sleep 1
done
echo "daemon still alive after TERM(5s)+KILL(2s)" >&2
exit 3
`;
  await invalidateRemoteCodexMcpDaemonEnv(host.id);
  try {
    const result = await host.exec(`bash -c ${shellQuote(killScript)}`, {
      timeoutMs: 15_000,
      label: 'kill-codex-daemon',
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().slice(0, 200);
      log.warn('failed to kill remote codex daemon', { hostId: host.id, exitCode: result.exitCode, stderr: detail });
      return { ok: false, reason: 'pkill_failed', detail };
    }
    return { ok: true };
  } catch (err) {
    const detail = String((err as Error).message ?? err);
    log.warn('failed to kill remote codex daemon (exec error)', { hostId: host.id, error: detail });
    return { ok: false, reason: 'pkill_failed', detail };
  } finally {
    await invalidateRemoteCodexMcpDaemonEnv(host.id);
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

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
