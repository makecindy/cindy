import { parseProviderSharePeer, type RemoteAgentRequest } from '@cindy/device-link';

export const GROUP_RELAY_MEMBER_CONCURRENCY = 4;
export const GROUP_RELAY_MEMBER_OPENS = 12;
export const GROUP_RELAY_WINDOW_MS = 30 * 60_000;
const DIRECT_HEALTH_MS = 10 * 60_000;
const FALLBACK_MS = 3 * 60_000;
const MAX_LEASE_MS = 30 * 60_000;
const MAX_ENTRIES = 4096;
const WARN_INTERVAL_MS = 30_000;

type Allocation = Extract<RemoteAgentRequest, { op: 'allocate' }>;
type ActiveRun = { relayMemberKey?: string; closing: boolean };

function remember<T>(table: Map<string, T>, key: string, value: T): void {
  table.delete(key);
  if (table.size >= MAX_ENTRIES) table.delete(table.keys().next().value!);
  table.set(key, value);
}

export function createGroupRelayLimits(now: () => number, runs: ReadonlyMap<string, ActiveRun>,
  warn: (message: string, meta: Record<string, unknown>) => void) {
  const health = new Map<string, { until: number; failedMember?: string }>();
  const fallbackUntil = new Map<string, number>();
  const openings = new Map<string, number[]>();
  let lastWarning = -Infinity;
  let suppressed = 0;

  function allocated(scope: string, controller: string, request: Allocation, result: { leaseDurationMs?: number } | null | 'history') {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') return;
    const at = now();
    const route = JSON.stringify([scope, peer.shareId, request.agentKind, request.model]);
    const leaseMs = result && result !== 'history' ? Math.min(result.leaseDurationMs ?? MAX_LEASE_MS, MAX_LEASE_MS) : 0;
    remember(fallbackUntil, JSON.stringify([route, controller, request.sessionId]), at + Math.max(leaseMs, FALLBACK_MS));
    if (request.preferredExecutorDeviceId || result === 'history') return;
    if (result) {
      remember(health, route, { until: at + Math.min(leaseMs, DIRECT_HEALTH_MS) });
      return;
    }
    const recent = health.get(route);
    if (!recent) return;
    if (recent.failedMember && recent.failedMember !== peer.memberId) health.delete(route);
    else recent.failedMember = peer.memberId;
  }

  function prepare(scope: string, controller: string, sessionId: string, kind: string, model: string) {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') return;
    const route = JSON.stringify([scope, peer.shareId, kind, model]);
    const task = JSON.stringify([route, controller, sessionId]);
    const member = JSON.stringify([scope, peer.shareId, peer.memberId]);
    const check = (commit: boolean) => {
      const at = now();
      if ((fallbackUntil.get(task) ?? 0) > at) {
        if (commit) fallbackUntil.delete(task);
        return;
      }
      if ((health.get(route)?.until ?? 0) <= at) return;
      let active = 0;
      for (const run of runs.values()) {
        if (!run.closing && run.relayMemberKey === member) active++;
      }
      const recent = (openings.get(member) ?? []).filter(time => time > at - GROUP_RELAY_WINDOW_MS);
      const busy = active >= GROUP_RELAY_MEMBER_CONCURRENCY;
      if (busy || recent.length >= GROUP_RELAY_MEMBER_OPENS) {
        if (at < lastWarning || at - lastWarning >= WARN_INTERVAL_MS) {
          lastWarning = at;
          warn('provider group guest relay open limited', {
            reason: busy ? 'concurrency' : 'frequency', activeCount: active, openCount: recent.length, suppressed,
          });
          suppressed = 0;
        } else suppressed++;
        throw new Error(busy
          ? '[REMOTE_AGENT_BUSY] [MEMBER_RELAY_LIMIT] Close an existing shared task before starting another.'
          : '[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE] Too many new shared tasks. Please wait before trying again.');
      }
      if (commit) remember(openings, member, [...recent, at]);
      return member;
    };
    check(false);
    return () => check(true);
  }

  return { allocated, prepare };
}
