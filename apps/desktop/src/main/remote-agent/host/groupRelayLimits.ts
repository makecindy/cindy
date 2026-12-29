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
export type RelayMeter = { member: string; active: boolean; select(active: boolean): void };
type ActiveRun = { relayMeter?: RelayMeter; closing: boolean };

function remember<T>(table: Map<string, T>, key: string, value: T): void {
  table.delete(key);
  if (table.size >= MAX_ENTRIES) table.delete(table.keys().next().value!);
  table.set(key, value);
}

export function createGroupRelayLimits(now: () => number, runs: ReadonlyMap<string, ActiveRun>,
  warn: (message: string, meta: Record<string, unknown>) => void) {
  const health = new Map<string, { until: number; failedMember?: string }>();
  const fallbacks = new Map<string, { until: number }>();
  const pending = new Map<string, number>();
  const openings = new Map<string, number[]>();
  let lastWarning = -Infinity;
  let suppressed = 0;

  function allocated(scope: string, controller: string, request: Allocation, result: { leaseDurationMs?: number } | null | 'fallback') {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest' || request.preferredExecutorDeviceId) return;
    const at = now();
    const route = JSON.stringify([scope, peer.shareId, request.agentKind, request.model]);
    const leaseMs = result && result !== 'fallback' ? Math.min(result.leaseDurationMs ?? MAX_LEASE_MS, MAX_LEASE_MS) : 0;
    remember(fallbacks, JSON.stringify([route, controller, request.sessionId]), { until: at + Math.max(leaseMs, FALLBACK_MS) });
    if (result === 'fallback') return;
    if (result) {
      remember(health, route, { until: at + Math.min(leaseMs, DIRECT_HEALTH_MS) });
      return;
    }
    const recent = health.get(route);
    if (!recent) return;
    if (recent.failedMember && recent.failedMember !== peer.memberId) health.delete(route);
    else recent.failedMember = peer.memberId;
  }

  function reserve(scope: string, controller: string, sessionId: string, kind: string, model: string,
    initialRelay: boolean, mode: 'new' | 'continuation' = 'new') {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') return;
    const route = JSON.stringify([scope, peer.shareId, kind, model]);
    const task = JSON.stringify([route, controller, sessionId]);
    const at = now();
    const grant = fallbacks.get(task);
    const fallback = mode === 'new' && grant !== undefined && grant.until > at;
    const limitNewOpen = mode === 'new' && !fallback && (health.get(route)?.until ?? 0) > at;
    const member = JSON.stringify([scope, peer.shareId, peer.memberId]);
    const recentAt = (time: number) => (openings.get(member) ?? []).filter(start => start > time - GROUP_RELAY_WINDOW_MS);
    let reserved = false;
    if (limitNewOpen && initialRelay) {
      const waiting = pending.get(member) ?? 0;
      let active = waiting;
      for (const run of runs.values()) {
        if (!run.closing && run.relayMeter?.active && run.relayMeter.member === member) active++;
      }
      const recent = recentAt(at);
      const busy = active >= GROUP_RELAY_MEMBER_CONCURRENCY;
      if (busy || recent.length + waiting >= GROUP_RELAY_MEMBER_OPENS) {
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
      pending.set(member, waiting + 1);
      reserved = true;
    }
    function release() {
      if (!reserved) return;
      reserved = false;
      const count = pending.get(member)!;
      if (count === 1) pending.delete(member);
      else pending.set(member, count - 1);
    }
    function commit(): RelayMeter {
      release();
      let usedRelay = false;
      const meter: RelayMeter = {
        member, active: false,
        select(active) {
          meter.active = active;
          if (!active || usedRelay) return;
          usedRelay = true;
          if (fallback && fallbacks.get(task) === grant) fallbacks.delete(task);
          if (!limitNewOpen) return;
          const time = now();
          remember(openings, member, [...recentAt(time), time].slice(-GROUP_RELAY_MEMBER_OPENS));
        },
      };
      meter.select(initialRelay);
      return meter;
    }
    return { commit, release };
  }

  return { allocated, reserve };
}
