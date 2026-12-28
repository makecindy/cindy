import type { PeerRecoveryPhase, Topic } from '@cindy/device-link';

const LEAST_ADVANCED_FIRST = [
  'not_held',
  'superseded',
  'no_activity',
  'peer_unresponsive',
  'peer_reconnecting',
  'peer_retry_wait',
  'peer_recovering',
  'peer_link_opening',
  'round_inconclusive',
  'link_recovery',
  'before_handoff',
  'handed_off',
  'write_reported',
] as const;

export type SubscriptionWaitPhase = (typeof LEAST_ADVANCED_FIRST)[number];

export interface SubscriptionWait {
  phase: SubscriptionWaitPhase;
  retryCount: number;
}

export interface SubscriptionPeerState {
  linkOpening: boolean;
  reconnecting: boolean;
  unresponsive: boolean;
  recovery: PeerRecoveryPhase;
}

export interface SubscriptionAttempt {
  handedOff(): void;
  writeReported(): void;
}

export interface SubscriptionRound {
  attempt(): SubscriptionAttempt;
  end(): void;
}

export type SubscriptionRoundStanding = 'confirmable' | 'inconclusive' | 'superseded';

interface TopicRestarts {
  count: number;
}

interface ActiveRound {
  restarts: ReadonlyMap<Topic, TopicRestarts>;
  attempt: { phase: SubscriptionWaitPhase } | null;
  standing(): SubscriptionRoundStanding;
}

export class SubscriptionWaits {
  private readonly active = new Map<string, Set<ActiveRound>>();
  private readonly restarts = new Map<string, Map<Topic, TopicRestarts>>();

  begin(deviceId: string, topics: readonly Topic[], standing: () => SubscriptionRoundStanding): SubscriptionRound {
    const known = this.restarts.get(deviceId) ?? new Map<Topic, TopicRestarts>();
    this.restarts.set(deviceId, known);
    const own = new Map<Topic, TopicRestarts>();
    for (const topic of new Set(topics)) {
      const previous = known.get(topic);
      const restarts = previous ?? { count: 0 };
      if (previous) previous.count += 1;
      else known.set(topic, restarts);
      own.set(topic, restarts);
    }
    const round: ActiveRound = { restarts: own, attempt: null, standing };
    const rounds = this.active.get(deviceId) ?? new Set<ActiveRound>();
    this.active.set(deviceId, rounds);
    rounds.add(round);
    return {
      attempt: () => {
        if (round.attempt) for (const restarts of own.values()) restarts.count += 1;
        const attempt: { phase: SubscriptionWaitPhase } = { phase: 'before_handoff' };
        round.attempt = attempt;
        return {
          handedOff: () => { if (attempt.phase === 'before_handoff') attempt.phase = 'handed_off'; },
          writeReported: () => { attempt.phase = 'write_reported'; },
        };
      },
      end: () => {
        rounds.delete(round);
        if (rounds.size === 0 && this.active.get(deviceId) === rounds) this.active.delete(deviceId);
      },
    };
  }

  forget(deviceId: string, topics: readonly Topic[]): void {
    const known = this.restarts.get(deviceId);
    if (!known) return;
    for (const topic of topics) known.delete(topic);
    if (known.size === 0) this.restarts.delete(deviceId);
  }

  clear(): void {
    this.active.clear();
    this.restarts.clear();
  }

  track(deviceId: string, topics: readonly Topic[]): (missing: readonly Topic[]) => number {
    const known = this.restarts.get(deviceId);
    const baseline = new Map(topics.map((topic) => {
      const restarts = known?.get(topic);
      return [topic, { restarts, count: restarts?.count ?? 0 }] as const;
    }));
    return (missing) => Math.max(0, ...missing.map((topic) => {
      const restarts = this.restarts.get(deviceId)?.get(topic);
      if (!restarts) return 0;
      const before = baseline.get(topic);
      return before?.restarts === restarts ? restarts.count - before.count : restarts.count;
    }));
  }

  phase(
    deviceId: string,
    missing: readonly Topic[],
    isHeld: (topic: Topic) => boolean,
    readPeer: () => SubscriptionPeerState,
  ): SubscriptionWaitPhase | null {
    if (missing.length === 0) return null;
    const newestFirst = [...(this.active.get(deviceId) ?? [])].reverse();
    const phases = new Set(missing.map((topic): SubscriptionWaitPhase => {
      if (!isHeld(topic)) return 'not_held';
      const covering = newestFirst.filter((round) => round.restarts.has(topic));
      const confirmable = covering.find((round) => round.standing() === 'confirmable');
      if (confirmable) return confirmable.attempt?.phase ?? 'link_recovery';
      if (covering.some((round) => round.standing() === 'inconclusive')) return 'round_inconclusive';
      return peerPhase(readPeer()) ?? (covering.length > 0 ? 'superseded' : 'no_activity');
    }));
    return LEAST_ADVANCED_FIRST.find((phase) => phases.has(phase)) ?? null;
  }
}

function peerPhase(peer: SubscriptionPeerState): SubscriptionWaitPhase | null {
  if (peer.linkOpening) return 'peer_link_opening';
  if (peer.reconnecting) return 'peer_reconnecting';
  if (peer.unresponsive) return 'peer_unresponsive';
  if (peer.recovery === 'waiting-retry') return 'peer_retry_wait';
  return peer.recovery === 'idle' ? null : 'peer_recovering';
}
