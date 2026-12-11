import {
  effectiveAuthenticationFingerprint,
  type HostConfig,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';

import type { AgentProxyTunnelState } from '../../shared/agentProxyConfig.js';
import type { SshHostAgentProxyPref } from './ssh-host-prefs-store.js';

export type TunnelKeeperState = AgentProxyTunnelState;

interface TunnelKeeperLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
}

export interface TunnelKeeperDeps {
  createTunnelHost: (cfg: HostConfig) => RemoteHost;
  getPref: (hostId: string) => SshHostAgentProxyPref | null;
  isMainHostReady: (hostId: string) => boolean;
  getMainHost: (hostId: string) => RemoteHost | null;
  onState: (hostId: string, state: TunnelKeeperState | null) => void;
  logger: TunnelKeeperLogger;
}

const RETRY_BACKOFF_MS = [3_000, 5_000, 10_000, 20_000, 30_000, 60_000];
const STALE_CLEANUP_AFTER_FAILURES = 2;
const DEFAULT_ENSURE_UP_TIMEOUT_MS = 20_000;

interface Waiter {
  resolve: (v: { remotePort: number }) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface Entry {
  hostId: string;
  key: string;
  localHost: string;
  localPort: number;
  remotePort: number;
  conn: RemoteHost;
  offStatus: () => void;
  desired: boolean;
  paused: boolean;
  cycleRunning: boolean;
  hostKeyRejected: boolean;
  kickPending: boolean;
  retryTimer: NodeJS.Timeout | null;
  backoffIdx: number;
  armFailStreak: number;
  staleCleanupTried: boolean;
  waiters: Waiter[];
  state: TunnelKeeperState;
}

let deps: TunnelKeeperDeps | null = null;
const entries = new Map<string, Entry>();

export function initAgentProxyTunnelKeeper(d: TunnelKeeperDeps): void {
  deps = d;
}

export function isAgentProxyTunnelKeeperInitialized(): boolean {
  return deps != null;
}

function entryKey(
  cfg: HostConfig,
  pref: Extract<SshHostAgentProxyPref, { mode: 'tunnel' }>,
): string {
  return [
    cfg.hostname,
    cfg.port,
    cfg.user,
    effectiveAuthenticationFingerprint(cfg),
    pref.localHost,
    pref.localPort,
    pref.remotePort,
  ].join('|');
}

export function tunnelNeedsRebuild(
  mainHost: RemoteHost,
  pref: SshHostAgentProxyPref | null,
): boolean {
  if (!pref?.enabled || pref.mode !== 'tunnel') return false;
  const entry = entries.get(mainHost.id);
  return entry != null && entry.key !== entryKey(mainHost.config, pref);
}

function setState(entry: Entry, state: TunnelKeeperState): void {
  entry.state = state;
  if (entries.get(entry.hostId) !== entry) return;
  try {
    deps?.onState(entry.hostId, state);
  } catch {
  }
}

function isCurrent(entry: Entry): boolean {
  return entries.get(entry.hostId) === entry;
}

function settleWaiters(entry: Entry, err: Error | null): void {
  const ws = entry.waiters.splice(0);
  for (const w of ws) {
    clearTimeout(w.timer);
    if (err) w.reject(err);
    else w.resolve({ remotePort: entry.remotePort });
  }
}

export function ensureTunnelForHost(
  mainHost: RemoteHost,
  opts?: { allowRebuild?: boolean },
): void {
  if (!deps) return;
  const pref = deps.getPref(mainHost.id);
  if (!pref?.enabled || pref.mode !== 'tunnel') return;
  const key = entryKey(mainHost.config, pref);
  let entry = entries.get(mainHost.id);
  if (entry && entry.key !== key) {
    if (!opts?.allowRebuild) {
      entry.desired = true;
      entry.paused = false;
      kick(entry, true);
      return;
    }
    void stopTunnelForHost(mainHost.id);
    entry = undefined;
  }
  if (!entry) {
    const conn = deps.createTunnelHost(mainHost.config);
    const created: Entry = {
      hostId: mainHost.id,
      key,
      localHost: pref.localHost,
      localPort: pref.localPort,
      remotePort: pref.remotePort,
      conn,
      offStatus: () => {},
      desired: true,
      paused: false,
      cycleRunning: false,
      hostKeyRejected: false,
      kickPending: false,
      retryTimer: null,
      backoffIdx: 0,
      armFailStreak: 0,
      staleCleanupTried: false,
      waiters: [],
      state: { phase: 'connecting', remotePort: pref.remotePort },
    };
    created.offStatus = conn.onStatus((snap, hostKeyRejection) =>
      handleConnStatus(created, snap.status, snap.lastError, hostKeyRejection));
    entries.set(mainHost.id, created);
    entry = created;
  }
  entry.desired = true;
  entry.paused = false;
  kick(entry, true);
}

export function pauseTunnelForHost(hostId: string): void {
  const entry = entries.get(hostId);
  if (!entry) return;
  entry.paused = true;
  clearRetry(entry);
  if (entry.state.phase !== 'active') {
    setState(entry, { phase: 'paused', remotePort: entry.remotePort, lastError: entry.state.lastError });
  }
}

export async function stopTunnelForHost(hostId: string): Promise<void> {
  const entry = entries.get(hostId);
  if (!entry) return;
  entries.delete(hostId);
  entry.desired = false;
  clearRetry(entry);
  entry.offStatus();
  settleWaiters(entry, new Error('agent-proxy tunnel torn down'));
  try {
    deps?.onState(hostId, null);
  } catch {
  }
  try {
    await entry.conn.disconnect();
  } catch {
  }
}

export async function disposeAllTunnels(): Promise<void> {
  await Promise.all(Array.from(entries.keys()).map((id) => stopTunnelForHost(id)));
}

export function getTunnelKeeperState(hostId: string): TunnelKeeperState | null {
  return entries.get(hostId)?.state ?? null;
}

export function ensureTunnelUp(
  mainHost: RemoteHost,
  timeoutMs = DEFAULT_ENSURE_UP_TIMEOUT_MS,
): Promise<{ remotePort: number }> {
  ensureTunnelForHost(mainHost);
  const entry = entries.get(mainHost.id);
  if (!entry) {
    return Promise.reject(new Error('agent-proxy tunnel pref is not enabled (mode=tunnel)'));
  }
  if (entry.state.phase === 'active') {
    return Promise.resolve({ remotePort: entry.remotePort });
  }
  return new Promise<{ remotePort: number }>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = entry.waiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) entry.waiters.splice(idx, 1);
      reject(
        new Error(
          `agent-proxy tunnel not ready within ${timeoutMs}ms (${entry.state.phase}${entry.state.lastError ? `: ${entry.state.lastError}` : ''})`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    entry.waiters.push({ resolve, reject, timer });
  });
}

function clearRetry(entry: Entry): void {
  if (entry.retryTimer) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
}

function scheduleRetry(entry: Entry): void {
  if (!isCurrent(entry) || !entry.desired || entry.paused || entry.hostKeyRejected) return;
  clearRetry(entry);
  const delay = RETRY_BACKOFF_MS[Math.min(entry.backoffIdx, RETRY_BACKOFF_MS.length - 1)];
  entry.backoffIdx += 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    kick(entry);
  }, delay);
  entry.retryTimer.unref?.();
}

function rejectHostKey(entry: Entry, error: Error): void {
  if (!isCurrent(entry) || !entry.desired || entry.hostKeyRejected) return;
  entry.hostKeyRejected = true;
  entry.kickPending = false;
  clearRetry(entry);
  setState(entry, { phase: 'error', remotePort: entry.remotePort, lastError: error.message });
  settleWaiters(entry, error);
}

function handleConnStatus(entry: Entry, status: string, lastError?: string, hostKeyRejection?: Error): void {
  if (!entry.desired) return;
  if (status === 'ready') {
    clearRetry(entry);
    kick(entry);
    return;
  }
  if (status === 'failed') {
    if (hostKeyRejection) {
      rejectHostKey(entry, hostKeyRejection);
      return;
    }
    setState(entry, { phase: 'error', remotePort: entry.remotePort, lastError });
    scheduleRetry(entry);
    return;
  }
  if (status === 'connecting' || status === 'reconnecting') {
    setState(entry, { phase: 'connecting', remotePort: entry.remotePort });
  }
}

function kick(entry: Entry, recheckTrust = false): void {
  if (!isCurrent(entry) || !entry.desired || entry.paused) return;
  if (entry.hostKeyRejected && !recheckTrust) return;
  if (entry.cycleRunning) {
    entry.kickPending = true;
    return;
  }
  entry.hostKeyRejected = false;
  entry.cycleRunning = true;
  void runCycle(entry)
    .catch(() => {
    })
    .finally(() => {
      entry.cycleRunning = false;
      if (entry.kickPending) {
        entry.kickPending = false;
        kick(entry, true);
      }
    });
}

async function runCycle(entry: Entry): Promise<void> {
  if (!deps) return;
  if (!deps.isMainHostReady(entry.hostId)) {
    entry.paused = true;
    if (entry.state.phase !== 'active') {
      setState(entry, { phase: 'paused', remotePort: entry.remotePort });
    }
    return;
  }
  if (entry.conn.getStatus() !== 'ready') {
    setState(entry, { phase: 'connecting', remotePort: entry.remotePort });
    try {
      await entry.conn.connect({ allowFirstTrust: false });
    } catch (err) {
      if (entry.hostKeyRejected) return;
      const code = (err as { code?: unknown } | null)?.code;
      if (err instanceof Error && (code === 'SSH_HOST_UNVERIFIED' || code === 'SSH_HOST_KEY_MISMATCH')) {
        rejectHostKey(entry, err);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setState(entry, { phase: 'error', remotePort: entry.remotePort, lastError: msg });
      scheduleRetry(entry);
      return;
    }
    if (!isCurrent(entry) || !entry.desired || entry.paused) return;
  }
  try {
    await entry.conn.ensureRemoteForward({
      localHost: entry.localHost,
      localPort: entry.localPort,
      preferredRemotePort: entry.remotePort,
      exactRemotePort: true,
    });
  } catch (err) {
    if (!isCurrent(entry) || !entry.desired || entry.hostKeyRejected) return;
    const msg = err instanceof Error ? err.message : String(err);
    entry.armFailStreak += 1;
    deps.logger.warn('agent-proxy tunnel arm failed', {
      hostId: entry.hostId,
      remotePort: entry.remotePort,
      streak: entry.armFailStreak,
      error: msg,
    });
    setState(entry, { phase: 'port-busy', remotePort: entry.remotePort, lastError: msg });
    if (entry.armFailStreak >= STALE_CLEANUP_AFTER_FAILURES && !entry.staleCleanupTried) {
      entry.staleCleanupTried = true;
      const cleaned = await tryCleanupStaleListener(entry).catch(() => false);
      if (cleaned) {
        setState(entry, { phase: 'connecting', remotePort: entry.remotePort });
        entry.backoffIdx = 0;
        kick(entry);
        return;
      }
    }
    scheduleRetry(entry);
    return;
  }
  if (!isCurrent(entry) || !entry.desired || entry.hostKeyRejected) return;
  entry.backoffIdx = 0;
  entry.armFailStreak = 0;
  entry.staleCleanupTried = false;
  setState(entry, { phase: 'active', remotePort: entry.remotePort });
  settleWaiters(entry, null);
  deps.logger.info('agent-proxy tunnel armed', {
    hostId: entry.hostId,
    remotePort: entry.remotePort,
    localTarget: `${entry.localHost}:${entry.localPort}`,
  });
}

async function lookupSessionSshdPid(host: RemoteHost): Promise<string | null> {
  const script = `
P=$$
i=0
while [ $i -lt 8 ]; do
  PP=$(awk '{print $4}' "/proc/$P/stat" 2>/dev/null) || exit 1
  [ -z "$PP" ] && exit 1
  C=$(ps -o comm= -p "$PP" 2>/dev/null | tr -d ' ')
  case "$C" in sshd|sshd-session) printf '%s' "$PP"; exit 0;; esac
  [ "$PP" = "1" ] && exit 1
  P=$PP
  i=$((i+1))
done
exit 1
`;
  try {
    const result = await host.exec(`bash -c ${shellQuote(script)}`, {
      timeoutMs: 10_000,
      label: 'agent-proxy-lookup-sshd-pid',
    });
    const pid = result.stdout.trim();
    return result.exitCode === 0 && /^[0-9]+$/.test(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function tryCleanupStaleListener(entry: Entry): Promise<boolean> {
  if (!deps) return false;
  const mainHost = deps.getMainHost(entry.hostId);
  if (!mainHost || mainHost.getStatus() !== 'ready') return false;
  const protectPid = await lookupSessionSshdPid(mainHost);
  if (!protectPid) {
    deps.logger.warn('agent-proxy stale-listener cleanup skipped: cannot resolve control-connection sshd pid', {
      hostId: entry.hostId,
      remotePort: entry.remotePort,
    });
    return false;
  }
  if (!/^[0-9]+$/.test(protectPid) || !Number.isInteger(entry.remotePort)) return false;
  const script = `
PORT=${entry.remotePort}
PROTECT=${protectPid}
HOLDER=$(ss -H -tlnp "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n1 | cut -d= -f2)
if [ -z "$HOLDER" ]; then echo "no-holder" >&2; exit 10; fi
if [ "$HOLDER" = "$PROTECT" ]; then echo "holder-is-control-connection" >&2; exit 11; fi
C=$(ps -o comm= -p "$HOLDER" 2>/dev/null | tr -d ' ')
case "$C" in sshd|sshd-session) ;; *) echo "holder-not-sshd:$C" >&2; exit 12;; esac
P=$$
i=0
while [ $i -lt 8 ]; do
  PP=$(awk '{print $4}' "/proc/$P/stat" 2>/dev/null) || break
  [ -z "$PP" ] && break
  if [ "$PP" = "$HOLDER" ]; then echo "holder-is-self-chain" >&2; exit 13; fi
  [ "$PP" = "1" ] && break
  P=$PP
  i=$((i+1))
done
kill "$HOLDER" 2>/dev/null || { echo "kill-failed" >&2; exit 14; }
exit 0
`;
  try {
    const result = await entry.conn.exec(`bash -c ${shellQuote(script)}`, {
      timeoutMs: 10_000,
      label: 'agent-proxy-cleanup-stale-listener',
    });
    if (result.exitCode === 0) {
      deps.logger.info('agent-proxy stale listener killed, retrying fixed-port bind', {
        hostId: entry.hostId,
        remotePort: entry.remotePort,
      });
      return true;
    }
    deps.logger.warn('agent-proxy stale-listener cleanup declined', {
      hostId: entry.hostId,
      remotePort: entry.remotePort,
      exitCode: result.exitCode,
      reason: result.stderr.trim().slice(0, 120),
    });
    return false;
  } catch (err) {
    deps.logger.warn('agent-proxy stale-listener cleanup failed', {
      hostId: entry.hostId,
      remotePort: entry.remotePort,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
