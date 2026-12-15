import type { RemoteAgentWalkApproval } from '@cindy/device-link';
import type { DeviceHostedLinkActivity } from '@cindy/maker-core';

const ENVELOPE_PARSE_LIMIT = 64 * 1024;
const ENVELOPE_HEAD_CHARS = 512;
const HEAD_ID = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"[^"]*"\s*,\s*)?"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")/;
const HEAD_METHOD = /"method"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const MAX_PENDING = 4096;
const ROUND_TRIP_WINDOW = 256;

interface RpcEnvelope {
  id?: string;
  method?: string;
}

export function rpcEnvelope(data: string): RpcEnvelope | null {
  if (data.length <= ENVELOPE_PARSE_LIMIT) {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as { id?: unknown; method?: unknown };
    return {
      ...(typeof record.id === 'number' || typeof record.id === 'string' ? { id: JSON.stringify(record.id) } : {}),
      ...(typeof record.method === 'string' ? { method: record.method } : {}),
    };
  }
  const head = data.slice(0, ENVELOPE_HEAD_CHARS);
  const id = HEAD_ID.exec(head)?.[1];
  const method = HEAD_METHOD.exec(head)?.[1];
  if (id === undefined && method === undefined) return null;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(method !== undefined ? { method } : {}),
  };
}

export class TunnelLinkActivity {
  private lastActivityAt: number | null = null;
  private lastWalkApprovalAt?: number;
  private execRequests = 0;
  private execResponses = 0;
  private execMaxInFlight = 0;
  private readonly pending = new Map<string, { method: string; sentAt: number }>();
  private readonly roundTrips: number[] = [];
  private httpInFlight = 0;
  private readonly openConnections = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  agentMessage(connId: string, data: string): void {
    this.touch();
    const envelope = rpcEnvelope(data);
    if (envelope?.id === undefined || envelope.method === undefined) return;
    this.execRequests += 1;
    this.pending.set(`${connId}\0${envelope.id}`, { method: envelope.method, sentAt: this.now() });
    if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.execMaxInFlight = Math.max(this.execMaxInFlight, this.pending.size);
  }

  environmentMessage(connId: string, data: string): void {
    const envelope = rpcEnvelope(data);
    if (envelope?.method !== undefined) return;
    this.touch();
    if (envelope?.id === undefined) return;
    const key = `${connId}\0${envelope.id}`;
    const sent = this.pending.get(key);
    if (!sent) return;
    this.pending.delete(key);
    this.execResponses += 1;
    this.roundTrips.push(this.now() - sent.sentAt);
    if (this.roundTrips.length > ROUND_TRIP_WINDOW) this.roundTrips.shift();
  }

  connection(connId: string, closed: boolean): void {
    this.touch();
    if (!closed) {
      this.openConnections.add(connId);
      return;
    }
    this.openConnections.delete(connId);
    const prefix = `${connId}\0`;
    for (const key of [...this.pending.keys()]) if (key.startsWith(prefix)) this.pending.delete(key);
  }

  walkApproval({ connId, requestId }: RemoteAgentWalkApproval): void {
    if (this.pending.get(`${connId}\0${JSON.stringify(requestId)}`)?.method === 'fs/walk') {
      this.lastWalkApprovalAt = this.now();
    }
  }

  execProgress(): void {
    this.touch();
  }

  httpStarted(): void {
    this.touch();
    this.httpInFlight += 1;
  }

  httpFinished(): void {
    this.touch();
    this.httpInFlight = Math.max(0, this.httpInFlight - 1);
  }

  snapshot(): DeviceHostedLinkActivity {
    const now = this.now();
    const oldest = this.pending.values().next().value as { method: string; sentAt: number } | undefined;
    const roundTripTotal = this.roundTrips.reduce((sum, value) => sum + value, 0);
    return {
      lastActivityAt: this.lastActivityAt,
      ...(this.lastWalkApprovalAt !== undefined ? { lastWalkApprovalAt: this.lastWalkApprovalAt } : {}),
      execRequests: this.execRequests,
      execResponses: this.execResponses,
      execMaxInFlight: this.execMaxInFlight,
      ...(oldest ? { execOldestPending: { method: oldest.method, waitedMs: Math.max(0, now - oldest.sentAt) } } : {}),
      ...(this.roundTrips.length
        ? {
            execRoundTripAvgMs: Math.round(roundTripTotal / this.roundTrips.length),
            execRoundTripMaxMs: Math.max(...this.roundTrips),
          }
        : {}),
      httpInFlight: this.httpInFlight,
      wsConnectionsOpen: this.openConnections.size,
    };
  }

  private touch(): void {
    this.lastActivityAt = this.now();
  }
}
