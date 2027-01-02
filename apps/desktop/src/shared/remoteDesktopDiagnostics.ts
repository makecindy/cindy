export interface DesktopHeartbeatSample {
  requestedAt?: number;
  settledAt?: number;
  receivedAt?: number;
  result?: string;
}

export class DesktopHeartbeatHistory {
  private samples: DesktopHeartbeatSample[] = [];

  add(sample: DesktopHeartbeatSample): DesktopHeartbeatSample {
    this.samples.push(sample);
    if (this.samples.length > 8) this.samples.shift();
    return sample;
  }

  snapshot(): DesktopHeartbeatSample[] {
    return this.samples.map((sample) => ({ ...sample }));
  }
}

const DIAGNOSTIC_CODES = new Set([
  'DESKTOP_LEASE_EXPIRED',
  'DESKTOP_STOPPED',
  'DESKTOP_VIEW_ONLY',
  'DESKTOP_CONNECTION_TIMEOUT',
  'DESKTOP_INPUT_UNAVAILABLE',
  'DESKTOP_INPUT_OVERFLOW',
  'DESKTOP_INPUT_TIMEOUT',
  'DESKTOP_INPUT_BUSY',
  'DESKTOP_INPUT_UNSUPPORTED',
  'DESKTOP_BUSY',
  'DESKTOP_DISABLED',
  'DESKTOP_AUTHENTICATION_REQUIRED',
  'DESKTOP_UNAVAILABLE',
  'DESKTOP_ACCESSIBILITY_REQUIRED',
  'DESKTOP_AUDIO_UNAVAILABLE',
  'DESKTOP_CAPTURE_PENDING',
  'DESKTOP_CLIPBOARD_BUSY',
  'DESKTOP_CLIPBOARD_CHANGED',
  'DESKTOP_CLIPBOARD_COPY_FAILED',
  'DESKTOP_CLIPBOARD_INVALID',
  'DESKTOP_CLIPBOARD_UNAVAILABLE',
  'DESKTOP_CLIPBOARD_WRITE_FAILED',
  'DESKTOP_DISPLAY_BUSY',
  'DESKTOP_DISPLAY_MISSING',
  'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
  'DESKTOP_DISPLAY_MODE_MISSING',
  'DESKTOP_HANDOFF_ENDED',
  'DESKTOP_HANDOFF_UNAVAILABLE',
  'DESKTOP_HANDOFF_WINDOW_ONLY',
  'DESKTOP_HOST_MUTE_UNAVAILABLE',
  'DESKTOP_INPUT_PREPARING',
  'DESKTOP_LOCKED',
  'DESKTOP_LOCK_FAILED',
  'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  'DESKTOP_LOCK_UNAVAILABLE',
  'DESKTOP_PERMISSIONS_UNAVAILABLE',
  'DESKTOP_PRIVACY_UNAVAILABLE',
  'DESKTOP_SCREEN_PERMISSION_REQUIRED',
  'DESKTOP_SYSTEM_SERVICE_UNAVAILABLE',
  'DESKTOP_VIDEO_BUSY',
  'DESKTOP_VIDEO_STOPPED',
  'DESKTOP_VIDEO_TIMEOUT',
  'DESKTOP_VIDEO_UNAVAILABLE',
  'DESKTOP_VIEWER_DISPLAY_UNAVAILABLE',
  'INVOKE_TIMEOUT',
  'BACKPRESSURE',
  'DEVICE_LINK_BUSY',
  'DEVICE_UNRESPONSIVE',
  'DEVICE_OFFLINE',
  'NOT_CONNECTED',
  'LINK_CLOSED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'ACCESS_REVOKED',
  'CHANNEL_NOT_ALLOWED',
  'REMOTE_DISABLED',
]);

export function isHostWithoutRemoteDesktop(message: string): boolean {
  return message.startsWith('[NOT_SUPPORTED] requestRemoteDesktop ');
}

export function desktopDiagnosticCode(value: unknown): string {
  const code = value instanceof Error ? value.message : value;
  return typeof code === 'string' && DIAGNOSTIC_CODES.has(code) ? code : 'UNKNOWN_ERROR';
}

export async function desktopDiagnosticId(lease: string): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(lease));
  return Array.from(new Uint8Array(hash).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export const SLOW_HOST_HEARTBEAT_MS = 1000;

export class DiagnosticRepeatLimiter {
  private readonly recorded = new Map<string, { at: number; skipped: number }>();

  constructor(private readonly intervalMs = 60_000) {}

  admit(key: string, at: number): { skipped: number } | null {
    const last = this.recorded.get(key);
    if (last && at - last.at < this.intervalMs) {
      last.skipped++;
      return null;
    }
    this.recorded.set(key, { at, skipped: 0 });
    return { skipped: last?.skipped ?? 0 };
  }
}

export const DESKTOP_ROUTE_CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay'] as const;
export const DESKTOP_ROUTE_NETWORK_TYPES = [
  'ethernet',
  'wifi',
  'cellular',
  'vpn',
  'bluetooth',
  'unknown',
] as const;
export const DESKTOP_ROUTE_PROTOCOLS = ['udp', 'tcp', 'tls'] as const;

export type DesktopRouteCandidateType = (typeof DESKTOP_ROUTE_CANDIDATE_TYPES)[number];
export type DesktopRouteNetworkType = (typeof DESKTOP_ROUTE_NETWORK_TYPES)[number];
export type DesktopRouteProtocol = (typeof DESKTOP_ROUTE_PROTOCOLS)[number];
export type DesktopHostTransport = 'direct' | 'relay' | 'video';
export type DesktopHostConnectionState = 'connected' | 'disconnected' | 'failed' | 'closed';
export type DesktopHostIceConnectionState =
  | 'new'
  | 'checking'
  | 'connected'
  | 'completed'
  | 'disconnected'
  | 'failed'
  | 'closed';
export type DesktopHostIceGatheringState = 'new' | 'gathering' | 'complete';

export interface DesktopHostCandidateCounts {
  localHost: number;
  localSrflx: number;
  localPrflx: number;
  localRelay: number;
  localLinkLocalSkipped: number;
  localCapped: number;
  remoteHost: number;
  remoteSrflx: number;
  remotePrflx: number;
  remoteRelay: number;
}

export type DesktopHostDiagnostic =
  | {
      event: 'route';
      attemptId?: string;
      transport: DesktopHostTransport;
      localType: DesktopRouteCandidateType | null;
      remoteType: DesktopRouteCandidateType | null;
      localNetwork: DesktopRouteNetworkType | null;
      protocol: DesktopRouteProtocol | null;
      relayProtocol: DesktopRouteProtocol | null;
      latencyMs: number | null;
      candidates?: DesktopHostCandidateCounts;
    }
  | {
      event: 'state';
      attemptId?: string;
      connectionState: DesktopHostConnectionState;
      iceConnectionState: DesktopHostIceConnectionState | null;
      iceGatheringState: DesktopHostIceGatheringState | null;
      candidates?: DesktopHostCandidateCounts;
    }
  | {
      event: 'ice-error';
      attemptId?: string;
      errorCode: number;
      serverKind: 'stun' | 'turn' | 'turns';
      transportKind: DesktopRouteProtocol;
    }
  | {
      event: 'slow-heartbeat';
      attemptId?: string;
      elapsedMs: number;
      skipped: number;
    };

export type ParsedDesktopHostDiagnostic =
  | {
      event: 'route';
      attempt: string | null;
      transport: DesktopHostTransport;
      localType: DesktopRouteCandidateType | null;
      remoteType: DesktopRouteCandidateType | null;
      localNetwork: DesktopRouteNetworkType | null;
      protocol: DesktopRouteProtocol | null;
      relayProtocol: DesktopRouteProtocol | null;
      latencyMs: number | null;
      candidates?: DesktopHostCandidateCounts;
    }
  | {
      event: 'state';
      attempt: string | null;
      connectionState: DesktopHostConnectionState;
      iceConnectionState: DesktopHostIceConnectionState | null;
      iceGatheringState: DesktopHostIceGatheringState | null;
      candidates?: DesktopHostCandidateCounts;
    }
  | {
      event: 'ice-error';
      attempt: string | null;
      errorCode: number;
      serverKind: 'stun' | 'turn' | 'turns';
      transportKind: DesktopRouteProtocol;
    }
  | {
      event: 'slow-heartbeat';
      attempt: string | null;
      elapsedMs: number;
      skipped: number;
    };

const HOST_TRANSPORTS = new Set<string>(['direct', 'relay', 'video']);
const HOST_CONNECTION_STATES = new Set<string>(['connected', 'disconnected', 'failed', 'closed']);
const HOST_ICE_CONNECTION_STATES = new Set<string>([
  'new',
  'checking',
  'connected',
  'completed',
  'disconnected',
  'failed',
  'closed',
]);
const HOST_ICE_GATHERING_STATES = new Set<string>(['new', 'gathering', 'complete']);
const HOST_SERVER_KINDS = new Set<string>(['stun', 'turn', 'turns']);
const CANDIDATE_TYPE_SET = new Set<string>(DESKTOP_ROUTE_CANDIDATE_TYPES);
const NETWORK_TYPE_SET = new Set<string>(DESKTOP_ROUTE_NETWORK_TYPES);
const PROTOCOL_SET = new Set<string>(DESKTOP_ROUTE_PROTOCOLS);

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | null {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : null;
}

function boundedCount(value: unknown, max = 10_000): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

function parseCandidateCounts(value: unknown): DesktopHostCandidateCounts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const localHost = boundedCount(raw.localHost);
  const localSrflx = boundedCount(raw.localSrflx);
  const localPrflx = boundedCount(raw.localPrflx);
  const localRelay = boundedCount(raw.localRelay);
  const localLinkLocalSkipped = boundedCount(raw.localLinkLocalSkipped);
  const localCapped = boundedCount(raw.localCapped);
  const remoteHost = boundedCount(raw.remoteHost);
  const remoteSrflx = boundedCount(raw.remoteSrflx);
  const remotePrflx = boundedCount(raw.remotePrflx);
  const remoteRelay = boundedCount(raw.remoteRelay);
  if (
    localHost === null ||
    localSrflx === null ||
    localPrflx === null ||
    localRelay === null ||
    localLinkLocalSkipped === null ||
    localCapped === null ||
    remoteHost === null ||
    remoteSrflx === null ||
    remotePrflx === null ||
    remoteRelay === null
  )
    return undefined;
  return {
    localHost,
    localSrflx,
    localPrflx,
    localRelay,
    localLinkLocalSkipped,
    localCapped,
    remoteHost,
    remoteSrflx,
    remotePrflx,
    remoteRelay,
  };
}

function parseDiagnosticAttempt(value: unknown): string | null {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
    ? value.slice(0, 8)
    : null;
}

export function parseDesktopHostDiagnostic(value: unknown): ParsedDesktopHostDiagnostic | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const attempt = parseDiagnosticAttempt(raw.attemptId);
  if (raw.event === 'route') {
    const transport = pickEnum<DesktopHostTransport>(raw.transport, HOST_TRANSPORTS);
    if (!transport) return null;
    const latency =
      typeof raw.latencyMs === 'number' &&
      Number.isFinite(raw.latencyMs) &&
      raw.latencyMs >= 0 &&
      raw.latencyMs <= 600_000
        ? Math.round(raw.latencyMs)
        : null;
    const candidates = parseCandidateCounts(raw.candidates);
    return {
      event: 'route',
      attempt,
      transport,
      localType: pickEnum<DesktopRouteCandidateType>(raw.localType, CANDIDATE_TYPE_SET),
      remoteType: pickEnum<DesktopRouteCandidateType>(raw.remoteType, CANDIDATE_TYPE_SET),
      localNetwork: pickEnum<DesktopRouteNetworkType>(raw.localNetwork, NETWORK_TYPE_SET),
      protocol: pickEnum<DesktopRouteProtocol>(raw.protocol, PROTOCOL_SET),
      relayProtocol: pickEnum<DesktopRouteProtocol>(raw.relayProtocol, PROTOCOL_SET),
      latencyMs: latency,
      ...(candidates ? { candidates } : {}),
    };
  }
  if (raw.event === 'state') {
    const connectionState = pickEnum<DesktopHostConnectionState>(
      raw.connectionState,
      HOST_CONNECTION_STATES,
    );
    if (!connectionState) return null;
    const candidates = parseCandidateCounts(raw.candidates);
    return {
      event: 'state',
      attempt,
      connectionState,
      iceConnectionState: pickEnum<DesktopHostIceConnectionState>(
        raw.iceConnectionState,
        HOST_ICE_CONNECTION_STATES,
      ),
      iceGatheringState: pickEnum<DesktopHostIceGatheringState>(
        raw.iceGatheringState,
        HOST_ICE_GATHERING_STATES,
      ),
      ...(candidates ? { candidates } : {}),
    };
  }
  if (raw.event === 'ice-error') {
    const errorCode = boundedCount(raw.errorCode, 999);
    const serverKind = pickEnum<'stun' | 'turn' | 'turns'>(raw.serverKind, HOST_SERVER_KINDS);
    const transportKind = pickEnum<DesktopRouteProtocol>(raw.transportKind, PROTOCOL_SET);
    if (errorCode === null || !serverKind || !transportKind) return null;
    return {
      event: 'ice-error',
      attempt,
      errorCode,
      serverKind,
      transportKind,
    };
  }
  if (raw.event === 'slow-heartbeat') {
    const elapsedMs = boundedCount(raw.elapsedMs, 86_400_000);
    const skipped = boundedCount(raw.skipped);
    return elapsedMs === null || skipped === null
      ? null
      : { event: 'slow-heartbeat', attempt, elapsedMs, skipped };
  }
  return null;
}
