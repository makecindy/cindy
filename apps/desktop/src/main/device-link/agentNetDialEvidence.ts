import type { AgentNetWorkerSocket, PeerDialReport, RelayRoute } from '@cindy/agent-net';

const DIAL_FAILURE_FRESH_MS = 120_000;

export type AgentNetDialRelay = 'down' | RelayRoute['via'];

export interface AgentNetDialEvidence {
  reason: string | null;
  attempt: number | null;
  relay: AgentNetDialRelay | null;
  otherPeerLinked: boolean | null;
}

interface DialFailure {
  reason: string | null;
  attempt: number | null;
  relay: AgentNetDialRelay | null;
  at: number;
}

type DialSocket = Partial<Pick<AgentNetWorkerSocket, 'relayConnected' | 'relayRoute' | 'peerRoutes'>>;

type EvidenceStage = 'report' | 'relay-state' | 'relay-route' | 'peer-routes';

export class AgentNetDialFailures {
  get size(): number { return this.failures.size; }
  private readonly failures = new Map<string, DialFailure>();
  private readonly warnedStages = new Set<EvidenceStage>();

  constructor(private readonly warn: (message: string) => void) {}

  note(deviceId: string, report: PeerDialReport, socket: DialSocket | undefined): void {
    this.forget(deviceId);
    const failure = this.collect('report', () => report.outcome !== 'failed' ? null : {
      reason: report.reason,
      attempt: report.attempt,
      relay: report.relayConnected ? this.relayVia(socket) : 'down' as const,
      at: performance.now(),
    });
    if (!failure) return;
    for (const [id, { at }] of this.failures) if (failure.at - at > DIAL_FAILURE_FRESH_MS) this.failures.delete(id);
    this.failures.set(deviceId, failure);
  }

  forget(deviceId: string): void {
    this.failures.delete(deviceId);
  }

  read(deviceId: string, socket: DialSocket): AgentNetDialEvidence {
    const noted = this.failures.get(deviceId);
    const failure = noted && performance.now() - noted.at <= DIAL_FAILURE_FRESH_MS ? noted : null;
    return {
      reason: failure?.reason ?? null,
      attempt: failure?.attempt ?? null,
      relay: failure ? failure.relay : this.liveRelay(socket),
      otherPeerLinked: this.collect('peer-routes', () => socket.peerRoutes?.()
        .some((route) => route.deviceId !== deviceId && route.path !== 'connecting') ?? null),
    };
  }

  private relayVia(socket: DialSocket | undefined): RelayRoute['via'] | null {
    return this.collect('relay-route', () => socket?.relayRoute?.()?.via ?? null);
  }

  private liveRelay(socket: DialSocket): AgentNetDialRelay | null {
    return this.collect('relay-state', () => socket.relayConnected?.() === false) ? 'down' : this.relayVia(socket);
  }

  private collect<T>(stage: EvidenceStage, read: () => T): T | null {
    try {
      return read();
    } catch {
      if (!this.warnedStages.has(stage)) {
        this.warnedStages.add(stage);
        try { this.warn(`agent-net dial evidence unavailable stage=${stage}`); } catch { }
      }
      return null;
    }
  }
}
