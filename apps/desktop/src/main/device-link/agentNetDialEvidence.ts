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

function relayVia(socket: DialSocket | undefined): RelayRoute['via'] | null {
  try {
    return socket?.relayRoute?.()?.via ?? null;
  } catch {
    return null;
  }
}

export class AgentNetDialFailures {
  private readonly failures = new Map<string, DialFailure>();

  note(deviceId: string, report: PeerDialReport, socket: DialSocket | undefined): void {
    if (report.outcome !== 'failed') {
      this.forget(deviceId);
      return;
    }
    this.failures.set(deviceId, {
      reason: report.reason,
      attempt: report.attempt,
      relay: report.relayConnected ? relayVia(socket) : 'down',
      at: performance.now(),
    });
  }

  forget(deviceId: string): void {
    this.failures.delete(deviceId);
  }

  read(deviceId: string, socket: DialSocket): AgentNetDialEvidence {
    const noted = this.failures.get(deviceId);
    const failure = noted && performance.now() - noted.at <= DIAL_FAILURE_FRESH_MS ? noted : null;
    const liveRelay = socket.relayConnected?.() === false ? 'down' : relayVia(socket);
    return {
      reason: failure?.reason ?? null,
      attempt: failure?.attempt ?? null,
      relay: failure ? failure.relay : liveRelay,
      otherPeerLinked: socket.peerRoutes?.()
        .some((route) => route.deviceId !== deviceId && route.path !== 'connecting') ?? null,
    };
  }
}
