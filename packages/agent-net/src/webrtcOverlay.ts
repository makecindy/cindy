import type { NatMappingKind } from './types.js';

export const AGENT_NET_WEBRTC_CAPABILITY = 'webrtc-datagram-v1';
export const AGENT_NET_WEBRTC_RESPONDER_CAPABILITY = 'webrtc-responder-v1';
export const AGENT_NET_WEBRTC_CHANNEL_LABEL = 'agent-net-v1';
export const AGENT_NET_WEBRTC_MAX_SDP_BYTES = 24_576;
export const AGENT_NET_WEBRTC_CONTROL_MAX_BYTES = 32_768;
const MAX_OUTBOUND_SIGNAL_LINE_BYTES = AGENT_NET_WEBRTC_CONTROL_MAX_BYTES - 2_048;
export const AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES = 16_384;
const textEncoder = new TextEncoder();

export const RTC_FRAME_DATAGRAM = 0x00;
export const RTC_FRAME_PING = 0x01;
export const RTC_FRAME_PONG = 0x02;
export const RTC_FRAME_ACTIVE = 0x03;

function isNoiseHandshakeDatagram(datagram: Uint8Array): boolean {
  const type = datagram[0];
  return datagram.byteLength > 0 && (type === 0x81 || type === 0x82 || type === 0x83);
}

export type AgentNetRtcRoute = 'direct' | 'turn';
export type AgentNetRtcIceTransportPolicy = 'all' | 'relay';

export interface AgentNetRtcOfferOptions {
  iceTransportPolicy?: AgentNetRtcIceTransportPolicy;
}

export interface AgentNetIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export const DEFAULT_CLOUDFLARE_STUN_SERVERS: readonly AgentNetIceServer[] = Object.freeze([
  Object.freeze({ urls: ['stun:stun.cloudflare.com:3478'] }),
]);

export type AgentNetRtcSignal =
  | { v: 1; id: string; action: 'offer'; sdp: string; iceServers?: AgentNetIceServer[] }
  | { v: 1; id: string; action: 'answer'; sdp: string }
  | { v: 1; id: string; action: 'close'; reason?: 'capacity' };

export const AGENT_NET_RTC_CAPACITY_ERROR = 'RTC_CAPACITY';

export function isAgentNetRtcCapacityError(error: unknown): boolean {
  return error instanceof Error && error.message === AGENT_NET_RTC_CAPACITY_ERROR;
}

const RTC_UNAVAILABLE_ERRORS = new Set([
  'RTC_UNAVAILABLE',
  'RTC_RUNTIME_UNAVAILABLE',
  'RTC_RUNTIME_CLOSED',
  'RTC_SESSION_CLOSED',
]);

function runtimeFailureReason(error: unknown): 'runtime-capacity' | 'runtime-unavailable' | null {
  if (isAgentNetRtcCapacityError(error)) return 'runtime-capacity';
  return error instanceof Error && RTC_UNAVAILABLE_ERRORS.has(error.message) ? 'runtime-unavailable' : null;
}

function isRuntimeFailureReason(reason: string): boolean {
  return reason === 'runtime-capacity' || reason === 'runtime-unavailable';
}

export interface AgentNetRtcOpenInfo {
  route?: AgentNetRtcRoute;
  pairType?: string;
  pairGeneration?: number;
}

export interface AgentNetRtcRouteInfo {
  pairType?: string;
  pairGeneration?: number;
}

export interface AgentNetRtcSessionEvents {
  open(info?: AgentNetRtcOpenInfo): void;
  datagram(frame: Uint8Array): void;
  writable?(ok: boolean): void;
  routeChanged?(route: AgentNetRtcRoute, info?: AgentNetRtcRouteInfo): void;
  closed(reason?: string): void;
}

export interface AgentNetRtcSession {
  offer(iceServers: readonly AgentNetIceServer[], options?: AgentNetRtcOfferOptions): Promise<string>;
  accept(sdp: string, iceServers: readonly AgentNetIceServer[]): Promise<string>;
  answer(sdp: string): Promise<void>;
  send(frame: Uint8Array): boolean;
  close(): void;
}

export interface AgentNetRtcRuntime {
  create(id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession;
  loadIceServers?(): Promise<readonly AgentNetIceServer[]>;
  isAvailable?(): boolean;
  onAvailabilityChanged?(cb: (available: boolean) => void): () => void;
  suspend?(): void;
  readonly supportsIceTransportPolicy?: boolean;
}

export interface AgentNetRtcPeerPort {
  sendControl(message: Record<string, unknown>): void;
  deliverDatagram(datagram: Uint8Array): void;
  relayRttMs(): number | null;
  isRelayAvailable?(): boolean;
  isDirectUdp?(): boolean;
  isRelayPreferred?(): boolean;
  isDirectPreferred?(): boolean;
  onActiveChanged?(active: boolean, rttMs: number | null, route: AgentNetRtcRoute | null): void;
  onRouteChanged?(route: AgentNetRtcRoute, pairGeneration: number): void;
}

export type AgentNetRtcRetryMemory = Map<
  string,
  {
    failures: number;
    negotiationFailures: number;
    retryAt: number;
    slowerFailures?: number;
    runtimeFailures?: number;
    directPreferred?: boolean;
    relayTlsUntil?: number | null;
    relayTlsFailures?: number;
  }
>;

const RETRY_MEMORY_MS = 30 * 60_000;

export interface AgentNetWebRtcOverlayOptions {
  runtime: AgentNetRtcRuntime;
  role: 'initiator' | 'responder';
  retryMemory?: AgentNetRtcRetryMemory;
  rttHysteresisMs?: number;
  negotiationTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  slowerRetryMs?: number;
  stableResetMs?: number;
  verifySamples?: number;
  offerStaggerMs?: number;
  directUdpFallbackGraceMs?: number;
  degradedRttMarginMs?: number;
  natProfile?: () => { natMapping: NatMappingKind; portPreserving: boolean | null } | null;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

const ICE_URL_RE = /^(stun|turn|turns):([a-zA-Z0-9.-]+):(\d{1,5})(\?transport=(udp|tcp))?$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ATTEMPT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const INITIAL_RETRY_MAX_MS = 60_000;

const ALLOWED_EXACT_ICE_HOSTS = new Set([
  'stun.cloudflare.com',
  'turn.cloudflare.com',
]);

const ALLOWED_ICE_HOST_SUFFIXES = [
  '.turn.cloudflare.com',
  '.cindy.app',
  '.cindy.com.cn',
];

function isAllowedIceHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (!lower || lower.length > 253 || IPV4_LITERAL_RE.test(lower)) return false;
  if (lower.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  if (ALLOWED_EXACT_ICE_HOSTS.has(lower)) return true;
  return ALLOWED_ICE_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function validateAgentNetIceServers(value: unknown): AgentNetIceServer[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return [];
  const valid: AgentNetIceServer[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return [];
    const entry = raw as Record<string, unknown>;
    const rawUrls = typeof entry.urls === 'string' ? [entry.urls] : entry.urls;
    if (!Array.isArray(rawUrls) || rawUrls.length === 0 || rawUrls.length > 8) return [];
    const urls: string[] = [];
    let needsAuth = false;
    for (const item of rawUrls) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 512) return [];
      const match = ICE_URL_RE.exec(item);
      if (!match) return [];
      const scheme = match[1]!;
      const host = match[2]!;
      const port = Number(match[3]!);
      const query = match[4];
      const transport = match[5];
      if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
      if (!isAllowedIceHostname(host)) return [];
      if (scheme === 'stun' && query) return [];
      if (scheme === 'turns' && query && transport !== 'tcp') return [];
      if (scheme === 'turn' || scheme === 'turns') needsAuth = true;
      urls.push(item);
    }
    if (needsAuth) {
      if (
        typeof entry.username !== 'string' || entry.username.length === 0 || entry.username.length > 256 ||
        typeof entry.credential !== 'string' || entry.credential.length === 0 || entry.credential.length > 256
      ) {
        return [];
      }
      valid.push({ urls, username: entry.username, credential: entry.credential });
    } else {
      valid.push({ urls });
    }
  }
  return valid;
}

export function selectRelayTlsIceServers(
  servers: readonly AgentNetIceServer[],
): { local: AgentNetIceServer[]; remote: AgentNetIceServer[] } | null {
  const tiers: AgentNetIceServer[][] = [[], [], [], []];
  const stunUrls: string[] = [];
  const seenStun = new Set<string>();

  for (const server of servers) {
    const rawUrls = Array.isArray(server.urls) ? server.urls : [];
    const hasAuth =
      typeof server.username === 'string' &&
      server.username.length > 0 &&
      typeof server.credential === 'string' &&
      server.credential.length > 0;
    const perTier: string[][] = [[], [], [], []];
    const seenPerTier = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];

    for (const url of rawUrls) {
      if (typeof url !== 'string') continue;
      const match = ICE_URL_RE.exec(url);
      if (!match) continue;
      const scheme = match[1]!;
      const host = match[2]!;
      const port = Number(match[3]!);
      const query = match[4];
      const transport = match[5];
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !isAllowedIceHostname(host)) continue;
      if (scheme === 'stun') {
        if (!query && !seenStun.has(url) && stunUrls.length < 8) {
          seenStun.add(url);
          stunUrls.push(url);
        }
        continue;
      }
      if (!hasAuth) continue;
      if (scheme === 'turns' && query && transport !== 'tcp') continue;
      let tier = -1;
      if (scheme === 'turns' && port === 443) tier = 0;
      else if (scheme === 'turns') tier = 1;
      else if (scheme === 'turn' && transport === 'tcp' && (port === 443 || port === 80)) tier = 2;
      else if (scheme === 'turn' && transport === 'tcp') tier = 3;
      if (tier >= 0 && !seenPerTier[tier]!.has(url) && perTier[tier]!.length < 8) {
        seenPerTier[tier]!.add(url);
        perTier[tier]!.push(url);
      }
    }

    for (let i = 0; i < 4; i += 1) {
      if (perTier[i]!.length > 0 && tiers[i]!.length < 4) {
        tiers[i]!.push({
          urls: perTier[i]!,
          username: server.username!,
          credential: server.credential!,
        });
      }
    }
  }

  const chosen = tiers.find((bucket) => bucket.length > 0);
  if (!chosen) return null;
  const local = chosen.slice(0, 4);
  const remote: AgentNetIceServer[] = stunUrls.length > 0
    ? [{ urls: stunUrls }, ...local.slice(0, 3)]
    : local.slice(0, 4);
  return { local, remote };
}

function isTcpHostCandidateLine(line: string): boolean {
  if (!line.startsWith('a=candidate:')) return false;
  const parts = line.slice('a=candidate:'.length).trim().split(/\s+/);
  if (parts.length < 8) return false;
  return (
    parts[2]!.toLowerCase() === 'tcp' &&
    parts[6]!.toLowerCase() === 'typ' &&
    parts[7]!.toLowerCase() === 'host'
  );
}

export function stripTcpHostCandidatesFromSdp(sdp: string): string {
  if (!sdp.includes('a=candidate:')) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = sdp.endsWith('\n');
  const lines = sdp.split(/\r?\n/);
  if (hasTrailingEol) lines.pop();
  let changed = false;
  const filtered: string[] = [];
  for (const line of lines) {
    if (isTcpHostCandidateLine(line)) {
      changed = true;
      continue;
    }
    filtered.push(line);
  }
  if (!changed) return sdp;
  return filtered.join(eol) + (hasTrailingEol ? eol : '');
}

export function parseAgentNetRtcSignal(value: unknown): AgentNetRtcSignal | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || typeof v.id !== 'string' || !ATTEMPT_ID_RE.test(v.id)) return null;
  if (v.action === 'close') {
    return { v: 1, id: v.id, action: 'close', ...(v.reason === 'capacity' ? { reason: 'capacity' } : {}) };
  }
  if (v.action === 'answer') {
    if (typeof v.sdp !== 'string' || v.sdp.length === 0 || v.sdp.length > AGENT_NET_WEBRTC_MAX_SDP_BYTES) return null;
    return { v: 1, id: v.id, action: 'answer', sdp: v.sdp };
  }
  if (v.action === 'offer') {
    if (typeof v.sdp !== 'string' || v.sdp.length === 0 || v.sdp.length > AGENT_NET_WEBRTC_MAX_SDP_BYTES) return null;
    const iceServers = v.iceServers !== undefined ? validateAgentNetIceServers(v.iceServers) : undefined;
    return {
      v: 1,
      id: v.id,
      action: 'offer',
      sdp: v.sdp,
      ...(iceServers && iceServers.length > 0 ? { iceServers } : {}),
    };
  }
  return null;
}

export function encodeRtcFrame(kind: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = kind;
  frame.set(payload, 1);
  return frame;
}

export function encodeRtcPing(nonce: Uint8Array): Uint8Array {
  return encodeRtcFrame(RTC_FRAME_PING, nonce);
}

export function encodeRtcPong(nonce: Uint8Array): Uint8Array {
  return encodeRtcFrame(RTC_FRAME_PONG, nonce);
}

export function encodeRtcActive(active: boolean): Uint8Array {
  const frame = new Uint8Array(2);
  frame[0] = RTC_FRAME_ACTIVE;
  frame[1] = active ? 1 : 0;
  return frame;
}

function makePingNonce(seq: number): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setUint32(0, seq >>> 0, false);
  view.setUint32(4, Math.floor(Math.random() * 0xffffffff) >>> 0, false);
  return buf;
}

function nonceKey(bytes: Uint8Array): string {
  if (bytes.byteLength !== 8) return '';
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
  return `${view.getUint32(0, false)}:${view.getUint32(4, false)}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  (timer as { unref?: () => void }).unref?.();
}

const HIGH_RTT_CONFIRMATION_MS = 220;
const SLOW_WEBRTC_SIGNAL_MS = 1_500;
const SLOW_WEBRTC_CLOSE_MS = 200;
const RELAY_TLS_STICKY_MS = 10 * 60_000;
const RELAY_TLS_FAST_RETRY_MS = 1_000;
const RELAY_TLS_MAX_CONSECUTIVE_FAILURES = 2;
const POST_ANSWER_HIGH_RTT_THRESHOLD_MS = 800;
const POST_ANSWER_MAX_TIMEOUT_MS = 25_000;
const POST_ANSWER_RTT_MULTIPLIER = 10;
const DIRECT_UDP_FALLBACK_GRACE_MS = 2_500;
const DEGRADED_RTT_MARGIN_MS = 50;
const DEGRADED_RTT_CONSECUTIVE_PONGS = 2;
const SEND_DROP_LOG_INTERVAL_MS = 5_000;
const PAIR_TYPE_RE = /^(host|srflx|prflx|relay)-(host|srflx|prflx|relay)$/;

function sanitizePairType(value?: string): string | null {
  return typeof value === 'string' && PAIR_TYPE_RE.test(value) ? value : null;
}

type PeerIcePolicyMode = 'all' | 'relay-tls';

interface ActiveAttempt {
  id: string;
  session: AgentNetRtcSession;
  startedAt: number;
  activatedAt: number | null;
  open: boolean;
  closed: boolean;
  offering: boolean;
  route: AgentNetRtcRoute;
  pairType: string | null;
  pairGeneration: number | null;
  icePolicyMode: PeerIcePolicyMode;
  hasRelayTlsServers: boolean;
  postAnswerTimerArmed: boolean;
  networkEpoch: number;
  verified: boolean;
  stage: 'offer' | 'accept' | 'answer' | 'open' | 'verify';
  verifySamplesCollected: number;
  verifyBestRttMs: number | null;
  negotiationTimer: ReturnType<typeof setTimeout> | null;
  probeRetryTimer: ReturnType<typeof setInterval> | null;
  activeEchoTimer: ReturnType<typeof setTimeout> | null;
  pingInterval: ReturnType<typeof setInterval> | null;
  pingRetryTimer: ReturnType<typeof setTimeout> | null;
  pingTimeout: ReturnType<typeof setTimeout> | null;
  responderIdleTimer: ReturnType<typeof setTimeout> | null;
  pendingPings: Map<string, { sentAt: number; seq: number }>;
  lastPongAt: number;
  probeStallSince: number | null;
  baselineRelayRttMs: number | null;
  recheckRouteMinSeq: number | null;
  consecutiveSlowPongs: number;
  sendDroppedCount: number;
  sendDropLastLoggedAt: number;
}

interface PeerRtcState {
  deviceId: string;
  port: AgentNetRtcPeerPort;
  capable: boolean;
  peerResponds: boolean;
  directUdpAvailable: boolean;
  directUdpGraceUntil: number | null;
  relayPreferred: boolean;
  directPreferred: boolean;
  active: boolean;
  route: AgentNetRtcRoute | null;
  rttMs: number | null;
  failures: number;
  slowerFailures: number;
  runtimeFailures: number;
  negotiationFailures: number;
  retryAt: number | null;
  icePolicyMode: PeerIcePolicyMode;
  relayTlsUntil: number | null;
  relayTlsFailures: number;
  relayTlsFastRetryUsed: boolean;
  responderCooldownUntil: number;
  attempt: ActiveAttempt | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

export class AgentNetWebRtcOverlay {
  private readonly peers = new Map<string, PeerRtcState>();
  private readonly detachedRetries: AgentNetRtcRetryMemory;
  private readonly rttHysteresisMs: number;
  private readonly negotiationTimeoutMs: number;
  private readonly hasExplicitNegotiationTimeout: boolean;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly slowerRetryMs: number;
  private readonly stableResetMs: number;
  private readonly verifySamples: number;
  private readonly offerStaggerMs: number;
  private readonly directUdpFallbackGraceMs: number;
  private readonly degradedRttMarginMs: number;
  private readonly now: () => number;
  private readonly offAvailability: (() => void) | null;
  private closed = false;
  private networkEpoch = 0;
  private nextAttemptSeq = 0;
  private nextPingSeq = 0;
  private offersInFlight = 0;
  private nextOfferSlotAt = 0;

  constructor(private readonly options: AgentNetWebRtcOverlayOptions) {
    this.detachedRetries = options.retryMemory ?? new Map();
    this.rttHysteresisMs = options.rttHysteresisMs ?? 15;
    this.hasExplicitNegotiationTimeout = options.negotiationTimeoutMs !== undefined;
    this.negotiationTimeoutMs = options.negotiationTimeoutMs ?? 15_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 5_000;
    this.pingTimeoutMs = options.pingTimeoutMs ?? 3_500;
    this.retryBaseMs = options.retryBaseMs ?? 5_000;
    this.retryMaxMs = options.retryMaxMs ?? 900_000;
    this.slowerRetryMs = options.slowerRetryMs ?? 60_000;
    this.stableResetMs =
      typeof options.stableResetMs === 'number' && Number.isFinite(options.stableResetMs)
        ? Math.max(0, options.stableResetMs)
        : 30_000;
    this.verifySamples =
      typeof options.verifySamples === 'number' && Number.isInteger(options.verifySamples) && options.verifySamples >= 1
        ? options.verifySamples
        : 3;
    this.offerStaggerMs =
      typeof options.offerStaggerMs === 'number' && Number.isFinite(options.offerStaggerMs)
        ? Math.max(0, options.offerStaggerMs)
        : 250;
    this.directUdpFallbackGraceMs =
      typeof options.directUdpFallbackGraceMs === 'number' && Number.isFinite(options.directUdpFallbackGraceMs)
        ? Math.max(0, options.directUdpFallbackGraceMs)
        : DIRECT_UDP_FALLBACK_GRACE_MS;
    this.degradedRttMarginMs =
      typeof options.degradedRttMarginMs === 'number' && Number.isFinite(options.degradedRttMarginMs)
        ? Math.max(0, options.degradedRttMarginMs)
        : DEGRADED_RTT_MARGIN_MS;
    this.now = options.now ?? (() => performance.now());
    this.offAvailability = options.runtime.onAvailabilityChanged?.((available) => {
      this.handleAvailabilityChanged(available);
    }) ?? null;
  }

  capabilityMessage(): { rtc: string[] } {
    return {
      rtc: this.options.role === 'responder'
        ? [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY]
        : [AGENT_NET_WEBRTC_CAPABILITY],
    };
  }

  attachPeer(deviceId: string, port: AgentNetRtcPeerPort): void {
    if (this.closed) return;
    const nowMs = this.now();
    const existing = this.peers.get(deviceId);
    const preservedGraceUntil = existing?.directUdpGraceUntil !== null && existing?.directUdpGraceUntil !== undefined
      && existing.directUdpGraceUntil > nowMs
      ? existing.directUdpGraceUntil
      : null;
    if (existing) {
      this.rememberRetry(existing);
      this.cleanupPeer(existing, true);
    }
    const saved = this.detachedRetries.get(deviceId);
    this.detachedRetries.delete(deviceId);
    const hasRetry = saved !== undefined
      && (saved.failures > 0 || (saved.slowerFailures ?? 0) > 0 || (saved.runtimeFailures ?? 0) > 0)
      && nowMs - saved.retryAt < RETRY_MEMORY_MS;
    const directPreferred = port.isDirectPreferred?.() === true || (hasRetry && saved.directPreferred === true);
    const hasRelayTls =
      !directPreferred &&
      saved !== undefined &&
      typeof saved.relayTlsUntil === 'number' &&
      saved.relayTlsUntil > nowMs;
    const retryAt = hasRetry ? saved.retryAt : null;
    const peer: PeerRtcState = {
      deviceId,
      port,
      capable: false,
      peerResponds: false,
      relayPreferred: port.isRelayPreferred?.() === true,
      directPreferred,
      directUdpAvailable: port.isDirectUdp?.() === true,
      directUdpGraceUntil: preservedGraceUntil,
      active: false,
      route: null,
      rttMs: null,
      failures: hasRetry ? saved.failures : 0,
      slowerFailures: hasRetry ? (saved.slowerFailures ?? 0) : 0,
      runtimeFailures: hasRetry ? (saved.runtimeFailures ?? 0) : 0,
      negotiationFailures: hasRetry ? saved.negotiationFailures : 0,
      retryAt,
      icePolicyMode: hasRelayTls ? 'relay-tls' : 'all',
      relayTlsUntil: hasRelayTls ? saved.relayTlsUntil! : null,
      relayTlsFailures: hasRelayTls ? (saved.relayTlsFailures ?? 0) : 0,
      relayTlsFastRetryUsed: hasRelayTls,
      responderCooldownUntil: 0,
      attempt: null,
      retryTimer: null,
    };
    this.peers.set(deviceId, peer);
    try {
      port.sendControl(this.capabilityMessage());
    } catch {
    }
  }

  detachPeer(deviceId: string, port?: AgentNetRtcPeerPort): void {
    const peer = this.peers.get(deviceId);
    if (!peer) return;
    if (port && peer.port !== port) return;
    this.peers.delete(deviceId);
    this.rememberRetry(peer);
    this.cleanupPeer(peer, false);
  }

  private interruptedRetryAt(peer: PeerRtcState, nowMs: number): number | null {
    if (!peer.attempt) return null;
    if (peer.runtimeFailures > 0) return nowMs + this.computeRuntimeRetryDelayMs(peer.runtimeFailures);
    if (peer.failures > 0) return nowMs + this.computeFailureRetryDelayMs(peer.failures, '');
    if (peer.slowerFailures > 0) return nowMs + this.computeSlowerRetryDelayMs(peer.slowerFailures);
    return null;
  }

  private rememberRetry(peer: PeerRtcState): void {
    const {
      deviceId, failures, slowerFailures, runtimeFailures, negotiationFailures, directPreferred,
      icePolicyMode, relayTlsUntil, relayTlsFailures,
    } = peer;
    this.detachedRetries.delete(deviceId);
    if (this.options.role !== 'initiator') return;
    const nowMs = this.now();
    const pendingRetryAt = peer.retryAt ?? this.interruptedRetryAt(peer, nowMs);
    const hasRetry = (failures > 0 || slowerFailures > 0 || runtimeFailures > 0) && pendingRetryAt !== null;
    const hasRelayTls = icePolicyMode === 'relay-tls' && relayTlsUntil !== null && relayTlsUntil > nowMs;
    if (!hasRetry && !hasRelayTls) return;
    const retryAt = hasRetry ? pendingRetryAt : nowMs;
    if (this.detachedRetries.size >= 128) {
      const oldest = this.detachedRetries.keys().next().value;
      if (oldest !== undefined) this.detachedRetries.delete(oldest);
    }
    this.detachedRetries.set(deviceId, {
      failures: hasRetry ? failures : 0,
      slowerFailures: hasRetry ? slowerFailures : 0,
      runtimeFailures: hasRetry ? runtimeFailures : 0,
      negotiationFailures: hasRetry ? negotiationFailures : 0,
      directPreferred,
      retryAt,
      ...(hasRelayTls ? { relayTlsUntil, relayTlsFailures } : {}),
    });
  }

  private resetRelayTlsState(peer: PeerRtcState, resetFastRetry = true): void {
    peer.icePolicyMode = 'all';
    peer.relayTlsUntil = null;
    peer.relayTlsFailures = 0;
    if (resetFastRetry) peer.relayTlsFastRetryUsed = false;
  }

  setRelayPreferred(deviceId: string, preferred: boolean, port?: AgentNetRtcPeerPort): void {
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port) || peer.relayPreferred === preferred) return;
    peer.relayPreferred = preferred;
    if (preferred) {
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      if (peer.attempt) {
        this.teardownAttempt(peer, peer.attempt, true);
      } else {
        this.setPeerActive(peer, false, null, null);
      }
    } else if (
      this.options.role === 'initiator' &&
      peer.capable &&
      peer.peerResponds &&
      !peer.attempt
    ) {
      this.resumeOffer(peer);
    }
  }

  setDirectPreferred(deviceId: string, preferred: boolean, port?: AgentNetRtcPeerPort, retryNow = false): void {
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port) || (peer.directPreferred === preferred && !retryNow)) return;
    peer.directPreferred = preferred;
    if (!preferred) return;
    this.resetRelayTlsState(peer);
    if (peer.relayPreferred || peer.port.isRelayPreferred?.() || peer.port.isDirectUdp?.()) return;
    if (this.options.role === 'initiator' && peer.attempt?.icePolicyMode === 'relay-tls') {
      this.teardownAttempt(peer, peer.attempt, true);
    }
    if (this.options.role === 'initiator' && peer.capable && peer.peerResponds && !peer.attempt) {
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      this.clearRetryBackoff(peer);
      this.startOffer(peer);
    }
  }

  setDirectUdp(
    deviceId: string,
    directUdp: boolean,
    port?: AgentNetRtcPeerPort,
    options?: { bypassFallbackGrace?: boolean },
  ): void {
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port)) return;
    if (directUdp) {
      peer.directUdpAvailable = true;
      peer.directUdpGraceUntil = null;
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      if (peer.failures === 0 && peer.slowerFailures === 0) {
        peer.retryAt = null;
      }
      if (peer.attempt) {
        this.teardownAttempt(peer, peer.attempt, true);
      } else if (peer.active) {
        this.setPeerActive(peer, false, null, null);
      }
      return;
    }
    const wasDirectUdp = peer.directUdpAvailable;
    peer.directUdpAvailable = false;
    if (wasDirectUdp && this.directUdpFallbackGraceMs > 0 && options?.bypassFallbackGrace !== true) {
      peer.directUdpGraceUntil = this.now() + this.directUdpFallbackGraceMs;
    }
    if (
      this.options.role === 'initiator' &&
      peer.capable &&
      peer.peerResponds &&
      !peer.relayPreferred &&
      !peer.port.isRelayPreferred?.() &&
      !peer.port.isDirectUdp?.() &&
      !peer.attempt
    ) {
      const graceRemaining = peer.directUdpGraceUntil === null
        ? 0
        : Math.max(0, Math.ceil(peer.directUdpGraceUntil - this.now()));
      if (graceRemaining > 0) {
        this.resumeOffer(peer, this.waitsOnRuntimeOnly(peer) ? 'runtime-recovery' : 'control');
        return;
      }
      if (!peer.retryTimer) this.resumeOffer(peer);
    }
  }

  isActive(deviceId: string): boolean {
    const peer = this.peers.get(deviceId);
    return Boolean(peer?.active && peer.attempt?.open && !peer.attempt.closed);
  }

  webrtcRoute(deviceId: string): AgentNetRtcRoute | null {
    const peer = this.peers.get(deviceId);
    return peer?.active ? peer.route : null;
  }

  rttMs(deviceId: string): number | null {
    const peer = this.peers.get(deviceId);
    return peer?.active ? peer.rttMs : null;
  }

  send(deviceId: string, datagram: Uint8Array): boolean {
    if (isNoiseHandshakeDatagram(datagram)) return false;
    const peer = this.peers.get(deviceId);
    if (
      !peer ||
      peer.relayPreferred ||
      peer.port.isRelayPreferred?.() === true ||
      !peer.active ||
      !peer.attempt ||
      !peer.attempt.open ||
      peer.attempt.closed
    ) {
      return false;
    }
    if (datagram.byteLength === 0 || datagram.byteLength + 1 > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) {
      return false;
    }
    const attempt = peer.attempt;
    try {
      const sent = attempt.session.send(encodeRtcFrame(RTC_FRAME_DATAGRAM, datagram));
      if (!sent) {
        if (attempt.closed || !attempt.open || !peer.active || peer.attempt !== attempt) {
          return false;
        }
        attempt.sendDroppedCount += 1;
        const nowMs = this.now();
        if (nowMs - attempt.sendDropLastLoggedAt >= SEND_DROP_LOG_INTERVAL_MS) {
          attempt.sendDropLastLoggedAt = nowMs;
          this.options.onLog?.(
            'warn',
            `agent-net webrtc(${attempt.route}) send dropped peer=${peer.deviceId.slice(0, 8)} dropped=${attempt.sendDroppedCount}`,
          );
        }
      }
      return true;
    } catch {
      this.failAttempt(peer, attempt, 'send-failed');
      return false;
    }
  }

  onControl(deviceId: string, message: Record<string, unknown>, port?: AgentNetRtcPeerPort): void {
    if (this.closed) return;
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port)) return;

    if (Array.isArray(message.rtc) && message.rtc.includes(AGENT_NET_WEBRTC_CAPABILITY)) {
      const peerResponds = message.rtc.includes(AGENT_NET_WEBRTC_RESPONDER_CAPABILITY);
      const newlyEligible = !peer.capable || (!peer.peerResponds && peerResponds);
      peer.capable = true;
      if (peerResponds) peer.peerResponds = true;
      if (newlyEligible && this.options.role === 'initiator' && peer.peerResponds && !peer.attempt) {
        this.resumeOffer(peer);
      }
    }

    if (message.rtcSignal !== undefined) {
      const signal = parseAgentNetRtcSignal(message.rtcSignal);
      if (!signal) return;
      this.handleSignal(peer, signal);
    }
  }

  noteDirectStall(deviceId: string): boolean {
    if (this.closed) return false;
    const peer = this.peers.get(deviceId);
    const attempt = peer?.attempt;
    if (!peer || !attempt || !peer.active || attempt.route !== 'direct') return false;
    this.failAttempt(peer, attempt, 'direct-stall');
    return true;
  }

  networkChanged(options?: { resetBackoff?: boolean }): void {
    if (this.closed) return;
    const resetBackoff = options?.resetBackoff !== false;
    if (resetBackoff) {
      this.networkEpoch += 1;
      this.detachedRetries.clear();
      this.nextOfferSlotAt = 0;
    }
    for (const peer of this.peers.values()) {
      if (resetBackoff) {
        this.clearRetryBackoff(peer);
        peer.negotiationFailures = 0;
        this.resetRelayTlsState(peer);
        peer.responderCooldownUntil = 0;
        peer.directUdpAvailable = peer.port.isDirectUdp?.() === true;
        peer.directUdpGraceUntil = null;
        if (peer.retryTimer) {
          clearTimeout(peer.retryTimer);
          peer.retryTimer = null;
        }
        const attempt = peer.attempt;
        if (attempt && attempt.open && this.options.role === 'initiator') {
          const replaceProbe = attempt.pingTimeout !== null || attempt.pendingPings.size > 0;
          this.resetPathProbes(attempt);
          if (peer.active) attempt.baselineRelayRttMs = peer.port.relayRttMs();
          if (replaceProbe) this.sendPing(peer, attempt);
        }
      }
      if (
        this.options.role === 'initiator' &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.() &&
        !peer.port.isDirectUdp?.() &&
        !peer.attempt &&
        (resetBackoff || (peer.failures === 0 && (!peer.retryTimer || this.waitsOnRuntimeOnly(peer))))
      ) {
        if (resetBackoff) this.startOffer(peer);
        else this.resumeOffer(peer, 'runtime-recovery');
      }
    }
  }

  private isRuntimeAvailable(): boolean {
    return this.options.runtime.isAvailable?.() !== false;
  }

  private handleAvailabilityChanged(available: boolean): void {
    if (this.closed) return;
    if (!available) {
      this.nextOfferSlotAt = 0;
      for (const peer of this.peers.values()) {
        if (peer.retryTimer) {
          clearTimeout(peer.retryTimer);
          peer.retryTimer = null;
        }
      }
      return;
    }
    for (const peer of this.peers.values()) {
      if (
        this.options.role === 'initiator' &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.() &&
        !peer.port.isDirectUdp?.() &&
        !peer.attempt &&
        !peer.retryTimer
      ) {
        this.resumeOffer(peer, 'runtime-recovery');
      }
    }
  }

  private clearRetryBackoff(peer: PeerRtcState): void {
    peer.failures = 0;
    peer.slowerFailures = 0;
    peer.runtimeFailures = 0;
    peer.retryAt = null;
    peer.directUdpGraceUntil = null;
  }

  private waitsOnRuntimeOnly(peer: PeerRtcState): boolean {
    return peer.runtimeFailures > 0 && peer.failures === 0 && peer.slowerFailures === 0;
  }

  private resumeOffer(peer: PeerRtcState, source: 'control' | 'runtime-recovery' = 'control'): void {
    const keepRuntimeDelay = source === 'control' && peer.runtimeFailures > 0;
    const preserveRetryBackoff = peer.failures > 0 || peer.slowerFailures > 0 || keepRuntimeDelay;
    const retryRemaining = preserveRetryBackoff
      ? (peer.retryAt !== null
        ? Math.max(0, Math.ceil(peer.retryAt - this.now()))
        : this.computeFailureRetryDelayMs(peer.failures, ''))
      : 0;
    const graceRemaining = peer.directUdpGraceUntil === null
      ? 0
      : Math.max(0, Math.ceil(peer.directUdpGraceUntil - this.now()));
    const remaining = Math.max(retryRemaining, graceRemaining);
    if (remaining > 0) {
      if (source === 'runtime-recovery' && this.waitsOnRuntimeOnly(peer) && peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      this.scheduleRetry(peer, remaining);
      return;
    }
    this.startOffer(peer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.offAvailability?.();
    for (const peer of this.peers.values()) {
      this.rememberRetry(peer);
      this.cleanupPeer(peer, false);
    }
    this.peers.clear();
  }

  private setPeerActive(
    peer: PeerRtcState,
    active: boolean,
    rttMs: number | null,
    route: AgentNetRtcRoute | null,
  ): void {
    const nextRoute = active ? (route ?? 'direct') : null;
    const routeChanged = peer.active !== active || peer.route !== nextRoute;
    peer.active = active;
    peer.route = nextRoute;
    peer.rttMs = active ? rttMs : null;
    if (routeChanged) {
      peer.port.onActiveChanged?.(active, peer.rttMs, peer.route);
    }
  }

  private handleSignal(peer: PeerRtcState, signal: AgentNetRtcSignal): void {
    if (signal.action === 'close') {
      const attempt = peer.attempt;
      if (attempt && attempt.id === signal.id) {
        const capacityDecline = this.options.role === 'initiator' && !attempt.open && signal.reason === 'capacity';
        this.failAttempt(peer, attempt, capacityDecline ? 'runtime-capacity' : 'peer-closed', false);
      }
      return;
    }

    if (signal.action === 'offer') {
      if (this.options.role !== 'responder') return;
      if (
        peer.relayPreferred ||
        peer.port.isRelayPreferred?.() ||
        peer.port.isDirectUdp?.() ||
        (peer.responderCooldownUntil > 0 && this.now() < peer.responderCooldownUntil)
      ) {
        this.sendSignal(peer, { v: 1, id: signal.id, action: 'close' });
        return;
      }
      peer.capable = true;
      if (peer.attempt) this.teardownAttempt(peer, peer.attempt, false);
      this.acceptOffer(peer, signal.id, signal.sdp, signal.iceServers);
      return;
    }

    if (signal.action === 'answer') {
      if (this.options.role !== 'initiator') return;
      const attempt = peer.attempt;
      if (!attempt || attempt.closed || attempt.id !== signal.id) return;
      if (!attempt.open) attempt.stage = 'open';
      this.armPostAnswerNegotiationTimer(peer, attempt);
      const answerStartedAt = this.now();
      void attempt.session.answer(stripTcpHostCandidatesFromSdp(signal.sdp)).then(() => {
        const elapsedMs = Math.max(0, Math.round(this.now() - answerStartedAt));
        if (elapsedMs >= SLOW_WEBRTC_SIGNAL_MS) {
          this.options.onLog?.(
            'warn',
            `agent-net webrtc slow answer peer=${peer.deviceId.slice(0, 8)} elapsedMs=${elapsedMs}`,
          );
        }
      }).catch((error: unknown) => {
        this.failAttempt(peer, attempt, runtimeFailureReason(error) ?? 'answer-failed');
      });
    }
  }

  private finishOffer(attempt: ActiveAttempt): void {
    if (!attempt.offering) return;
    attempt.offering = false;
    this.offersInFlight = Math.max(0, this.offersInFlight - 1);
  }

  private startOffer(peer: PeerRtcState, staggered = false): void {
    if (
      this.closed ||
      this.peers.get(peer.deviceId) !== peer ||
      !peer.capable ||
      !peer.peerResponds ||
      peer.relayPreferred ||
      peer.port.isRelayPreferred?.() ||
      peer.port.isDirectUdp?.() ||
      peer.attempt
    ) {
      return;
    }
    if (peer.retryTimer) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    peer.retryAt = null;
    peer.directUdpGraceUntil = null;
    if (!this.isRuntimeAvailable()) {
      if (this.offAvailability === null) this.scheduleRetry(peer, this.retryBaseMs);
      return;
    }
    const nowMs = this.now();
    if (
      peer.icePolicyMode === 'relay-tls' &&
      (peer.directPreferred ||
        peer.port.isDirectPreferred?.() === true ||
        (peer.relayTlsUntil !== null && nowMs >= peer.relayTlsUntil))
    ) {
      this.resetRelayTlsState(peer);
    }
    if (!staggered && this.offerStaggerMs > 0 && (this.offersInFlight > 0 || nowMs < this.nextOfferSlotAt)) {
      const slotAt = Math.max(nowMs, this.nextOfferSlotAt) + this.offerStaggerMs;
      this.nextOfferSlotAt = slotAt;
      this.scheduleRetry(peer, Math.max(1, Math.round(slotAt - nowMs)), true);
      return;
    }
    if (!staggered) {
      this.nextOfferSlotAt = nowMs;
    }
    const id = `rtc-${++this.nextAttemptSeq}-${Math.random().toString(36).slice(2, 8)}`;
    const created = this.createAttempt(peer, id);
    if (created === 'unavailable') {
      if (this.isRuntimeAvailable() || this.offAvailability === null) {
        this.scheduleFailureRetry(peer, 'runtime-unavailable');
      }
      return;
    }
    if (created === 'runtime-capacity' || created === 'runtime-unavailable') {
      this.scheduleFailureRetry(peer, created);
      return;
    }
    const attempt = created;
    attempt.offering = true;
    this.offersInFlight += 1;
    peer.attempt = attempt;

    void (async () => {
      try {
        let iceServers: readonly AgentNetIceServer[] = DEFAULT_CLOUDFLARE_STUN_SERVERS;
        if (this.options.runtime.loadIceServers) {
          try {
            const loaded = await this.options.runtime.loadIceServers();
            const sanitized = validateAgentNetIceServers(loaded);
            if (sanitized.length > 0) iceServers = sanitized;
          } catch {
          }
        }
        if (attempt.closed || peer.attempt !== attempt || this.closed) return;
        const relayTlsSelection =
          this.options.runtime.supportsIceTransportPolicy === true
            ? selectRelayTlsIceServers(iceServers)
            : null;
        attempt.hasRelayTlsServers = relayTlsSelection !== null;
        const useRelayTls =
          peer.icePolicyMode === 'relay-tls' &&
          relayTlsSelection !== null &&
          !peer.directPreferred &&
          peer.port.isDirectPreferred?.() !== true;
        attempt.icePolicyMode = useRelayTls ? 'relay-tls' : 'all';
        const localIceServers = useRelayTls ? relayTlsSelection.local : iceServers;
        const remoteIceServers = useRelayTls ? relayTlsSelection.remote : iceServers;
        const offerStartedAt = this.now();
        const rawOfferSdp = useRelayTls
          ? await attempt.session.offer(localIceServers, { iceTransportPolicy: 'relay' })
          : await attempt.session.offer(localIceServers);
        const sdp = stripTcpHostCandidatesFromSdp(rawOfferSdp);
        const offerElapsedMs = Math.max(0, Math.round(this.now() - offerStartedAt));
        if (offerElapsedMs >= SLOW_WEBRTC_SIGNAL_MS) {
          this.options.onLog?.(
            'warn',
            `agent-net webrtc slow offer peer=${peer.deviceId.slice(0, 8)} elapsedMs=${offerElapsedMs}`,
          );
        }
        if (attempt.closed || peer.attempt !== attempt || this.closed) return;
        attempt.stage = 'answer';
        const sent = this.sendSignal(peer, {
          v: 1,
          id,
          action: 'offer',
          sdp,
          iceServers: [...remoteIceServers],
        });
        if (!sent) {
          this.failAttempt(peer, attempt, 'signal-oversized', false);
        }
      } finally {
        this.finishOffer(attempt);
      }
    })().catch((error: unknown) => {
      const unavailable = !this.isRuntimeAvailable()
        || (error instanceof Error && error.message === 'RTC_UNAVAILABLE');
      this.failAttempt(
        peer,
        attempt,
        unavailable ? 'suspended' : runtimeFailureReason(error) ?? 'offer-failed',
        !unavailable,
      );
    });
  }

  private acceptOffer(
    peer: PeerRtcState,
    id: string,
    offerSdp: string,
    peerIceServers?: readonly AgentNetIceServer[],
  ): void {
    if (!this.isRuntimeAvailable()) {
      this.sendSignal(peer, { v: 1, id, action: 'close' });
      return;
    }
    const created = this.createAttempt(peer, id);
    if (typeof created === 'string') {
      this.sendSignal(peer, {
        v: 1, id, action: 'close', ...(created === 'runtime-capacity' ? { reason: 'capacity' } : {}),
      });
      return;
    }
    const attempt = created;
    peer.attempt = attempt;
    const iceServers = peerIceServers && peerIceServers.length > 0
      ? peerIceServers
      : DEFAULT_CLOUDFLARE_STUN_SERVERS;

    void attempt.session.accept(stripTcpHostCandidatesFromSdp(offerSdp), iceServers).then((answerSdp) => {
      if (attempt.closed || peer.attempt !== attempt || this.closed) return;
      if (!attempt.open) attempt.stage = 'open';
      const sent = this.sendSignal(peer, {
        v: 1,
        id,
        action: 'answer',
        sdp: stripTcpHostCandidatesFromSdp(answerSdp),
      });
      if (!sent) {
        this.failAttempt(peer, attempt, 'signal-oversized', true);
        return;
      }
      this.armPostAnswerNegotiationTimer(peer, attempt);
    }).catch((error: unknown) => {
      this.failAttempt(peer, attempt, isAgentNetRtcCapacityError(error) ? 'runtime-capacity' : 'accept-failed');
    });
  }

  private createAttempt(
    peer: PeerRtcState,
    id: string,
  ): ActiveAttempt | 'runtime-capacity' | 'runtime-unavailable' | 'unavailable' {
    const startedAt = this.now();
    const attempt: ActiveAttempt = {
      id,
      session: null as unknown as AgentNetRtcSession,
      startedAt,
      activatedAt: null,
      open: false,
      closed: false,
      offering: false,
      route: 'direct',
      pairType: null,
      pairGeneration: null,
      icePolicyMode: 'all',
      hasRelayTlsServers: false,
      postAnswerTimerArmed: false,
      networkEpoch: this.networkEpoch,
      verified: false,
      stage: this.options.role === 'initiator' ? 'offer' : 'accept',
      verifySamplesCollected: 0,
      verifyBestRttMs: null,
      negotiationTimer: null,
      probeRetryTimer: null,
      activeEchoTimer: null,
      pingInterval: null,
      pingRetryTimer: null,
      pingTimeout: null,
      responderIdleTimer: null,
      pendingPings: new Map(),
      lastPongAt: this.now(),
      probeStallSince: null,
      baselineRelayRttMs: null,
      recheckRouteMinSeq: null,
      consecutiveSlowPongs: 0,
      sendDroppedCount: 0,
      sendDropLastLoggedAt: Number.NEGATIVE_INFINITY,
    };

    try {
      attempt.session = this.options.runtime.create(id, {
        open: (info) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          attempt.open = true;
          attempt.stage = 'verify';
          attempt.route = info?.route === 'turn' ? 'turn' : 'direct';
          attempt.pairType = sanitizePairType(info?.pairType);
          attempt.pairGeneration = Number.isSafeInteger(info?.pairGeneration) ? info!.pairGeneration! : null;
          attempt.lastPongAt = this.now();
          if (this.options.role === 'initiator') {
            this.sendPing(peer, attempt);
            attempt.probeRetryTimer = setInterval(() => {
              if (!attempt.closed && attempt.open && !attempt.verified) {
                this.sendPing(peer, attempt);
              }
            }, 500);
            unrefTimer(attempt.probeRetryTimer);
          }
        },
        datagram: (frame) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          this.handleDatagram(peer, attempt, frame);
        },
        routeChanged: (route, info) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          const nextPairType = sanitizePairType(info?.pairType);
          if (nextPairType !== null) attempt.pairType = nextPairType;
          const nextPairGeneration = Number.isSafeInteger(info?.pairGeneration) ? info!.pairGeneration! : null;
          const normalized: AgentNetRtcRoute = route === 'turn' ? 'turn' : 'direct';
          const pairChanged = nextPairGeneration !== null && nextPairGeneration !== attempt.pairGeneration;
          if (pairChanged) {
            attempt.pairGeneration = nextPairGeneration;
            peer.port.onRouteChanged?.(normalized, nextPairGeneration);
          }
          if (attempt.route === normalized && !pairChanged) return;
          attempt.route = normalized;
          this.resetPathProbes(attempt);
          if (!attempt.verified && attempt.open && this.options.role === 'initiator') {
            this.sendPing(peer, attempt);
          }
          if (peer.active) {
            this.setPeerActive(peer, true, peer.rttMs, normalized);
            if (this.options.role === 'initiator') {
              attempt.recheckRouteMinSeq = normalized === 'turn' ? this.nextPingSeq + 1 : null;
              this.sendPing(peer, attempt);
            }
          }
        },
        closed: (reason) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          this.failAttempt(peer, attempt, reason ?? 'channel-closed', true);
        },
      });
    } catch (error) {
      attempt.closed = true;
      if (!this.isRuntimeAvailable() || (error instanceof Error && error.message === 'RTC_UNAVAILABLE')) {
        return 'unavailable';
      }
      return isAgentNetRtcCapacityError(error) ? 'runtime-capacity' : 'runtime-unavailable';
    }

    this.armNegotiationTimer(peer, attempt, this.negotiationTimeoutMs);

    return attempt;
  }

  private postAnswerTimeoutMs(peer: PeerRtcState): number {
    if (this.hasExplicitNegotiationTimeout) return this.negotiationTimeoutMs;
    const relayRtt = peer.port.relayRttMs();
    if (relayRtt !== null && Number.isFinite(relayRtt) && relayRtt > POST_ANSWER_HIGH_RTT_THRESHOLD_MS) {
      return Math.min(
        POST_ANSWER_MAX_TIMEOUT_MS,
        Math.round(this.negotiationTimeoutMs + (relayRtt - POST_ANSWER_HIGH_RTT_THRESHOLD_MS) * POST_ANSWER_RTT_MULTIPLIER),
      );
    }
    return this.negotiationTimeoutMs;
  }

  private armNegotiationTimer(peer: PeerRtcState, attempt: ActiveAttempt, timeoutMs: number): void {
    if (attempt.negotiationTimer) {
      clearTimeout(attempt.negotiationTimer);
      attempt.negotiationTimer = null;
    }
    if (attempt.closed || attempt.verified) return;
    attempt.negotiationTimer = setTimeout(() => {
      if (!attempt.closed && !attempt.verified) {
        this.failAttempt(peer, attempt, 'negotiation-timeout');
      }
    }, timeoutMs);
    unrefTimer(attempt.negotiationTimer);
  }

  private armPostAnswerNegotiationTimer(peer: PeerRtcState, attempt: ActiveAttempt): void {
    if (attempt.postAnswerTimerArmed || attempt.closed || attempt.verified) return;
    attempt.postAnswerTimerArmed = true;
    this.armNegotiationTimer(peer, attempt, this.postAnswerTimeoutMs(peer));
  }

  private handleDatagram(peer: PeerRtcState, attempt: ActiveAttempt, frame: Uint8Array): void {
    if (frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return;

    const kind = frame[0]!;
    if (kind === RTC_FRAME_DATAGRAM) {
      if (frame.byteLength < 2) return;
      if (
        this.options.role === 'responder' &&
        attempt.open &&
        !peer.active &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.()
      ) {
        attempt.verified = true;
        peer.negotiationFailures = 0;
        peer.responderCooldownUntil = 0;
        if (peer.icePolicyMode === 'relay-tls') {
          this.resetRelayTlsState(peer, false);
        }
        this.clearNegotiationTimers(attempt);
        this.setPeerActive(peer, true, peer.rttMs, attempt.route);
        this.armResponderWatchdog(peer, attempt);
        if (!attempt.closed && peer.attempt === attempt && peer.active) {
          this.options.onLog?.(
            'info',
            `agent-net webrtc(${attempt.route}) responder active peer=${peer.deviceId.slice(0, 8)}${attempt.pairType ? ` pair=${attempt.pairType}` : ''}`,
          );
        }
      } else if (this.options.role === 'responder' && peer.active) {
        this.armResponderWatchdog(peer, attempt);
      }
      peer.port.deliverDatagram(frame.subarray(1));
      return;
    }

    if (kind === RTC_FRAME_PING) {
      if (frame.byteLength !== 9) return;
      if (this.options.role === 'responder' && peer.active) {
        this.armResponderWatchdog(peer, attempt);
      }
      try {
        attempt.session.send(encodeRtcPong(frame.subarray(1)));
      } catch {
        this.failAttempt(peer, attempt, 'pong-send-failed');
      }
      return;
    }

    if (kind === RTC_FRAME_PONG) {
      if (frame.byteLength !== 9) return;
      const key = nonceKey(frame.subarray(1));
      const pending = attempt.pendingPings.get(key);
      if (pending === undefined) return;
      for (const [nonce, probe] of attempt.pendingPings) {
        if (probe.seq <= pending.seq) attempt.pendingPings.delete(nonce);
      }
      const nowMs = this.now();
      const previousPongAt = attempt.lastPongAt;
      attempt.lastPongAt = nowMs;
      this.clearPingTimers(attempt);
      const rttMs = Math.max(1, Math.round(nowMs - pending.sentAt));

      if (!attempt.verified && this.options.role === 'initiator') {
        if (peer.relayPreferred || peer.port.isRelayPreferred?.()) {
          attempt.verified = true;
          this.clearNegotiationTimers(attempt);
          this.sendActiveAdvisory(attempt, false);
          this.teardownAttempt(peer, attempt, true);
          return;
        }
        attempt.verifySamplesCollected += 1;
        const priorBest = nowMs - previousPongAt <= this.pingTimeoutMs ? attempt.verifyBestRttMs : null;
        const bestRttMs = priorBest === null ? rttMs : Math.min(priorBest, rttMs);
        attempt.verifyBestRttMs = bestRttMs;
        const baseline = peer.port.relayRttMs();
        attempt.baselineRelayRttMs = baseline;
        const directPreferred = peer.port.isDirectPreferred?.() === true;
        const limit = baseline === null ? Infinity : baseline + this.rttHysteresisMs;
        const needsConfirmation = this.verifySamples > 1 && bestRttMs > HIGH_RTT_CONFIRMATION_MS;
        const confirmed = !needsConfirmation || (priorBest !== null && Math.max(priorBest, rttMs) <= limit);
        if ((directPreferred && attempt.route === 'direct') || (confirmed && bestRttMs <= limit)) {
          attempt.verified = true;
          attempt.pendingPings.clear();
          peer.negotiationFailures = 0;
          peer.slowerFailures = 0;
          peer.runtimeFailures = 0;
          peer.relayTlsFailures = 0;
          if (attempt.icePolicyMode === 'all' && attempt.route === 'direct' && peer.icePolicyMode === 'relay-tls') {
            this.resetRelayTlsState(peer, false);
          }
          this.clearNegotiationTimers(attempt);
          attempt.activatedAt = nowMs;
          if (this.stableResetMs === 0) {
            peer.failures = 0;
            if (attempt.icePolicyMode === 'all') peer.relayTlsFastRetryUsed = false;
          }
          this.setPeerActive(peer, true, bestRttMs, attempt.route);
          this.sendActiveAdvisory(attempt, true);
          this.startKeepalive(peer, attempt);
          this.options.onLog?.(
            'info',
            `agent-net webrtc(${attempt.route}) active peer=${peer.deviceId.slice(0, 8)} rtt=${bestRttMs}ms baselineRelay=${baseline === null ? 'n/a' : `${Math.round(baseline)}ms`}${attempt.pairType ? ` pair=${attempt.pairType}` : ''}`,
          );
          return;
        }
        if (attempt.verifySamplesCollected < this.verifySamples) {
          if (rttMs > limit) this.sendPing(peer, attempt);
          return;
        }
        attempt.verified = true;
        peer.negotiationFailures = 0;
        peer.responderCooldownUntil = 0;
        if (peer.icePolicyMode === 'relay-tls') {
          this.resetRelayTlsState(peer, false);
        }
        this.clearNegotiationTimers(attempt);
        const reason = bestRttMs > limit ? 'slower than relay' : 'inconsistent rtt';
        const relayRtt = baseline === null ? 'n/a' : `${Math.round(baseline)}ms`;
        this.options.onLog?.(
          'info',
          `agent-net webrtc(${attempt.route}) skipped (${reason}) peer=${peer.deviceId.slice(0, 8)} rtcRtt=${bestRttMs}ms relayRtt=${relayRtt} samples=${attempt.verifySamplesCollected}`,
        );
        this.sendActiveAdvisory(attempt, false);
        this.teardownAttempt(peer, attempt, true);
        this.scheduleSlowerRetry(peer);
        return;
      }

      if (peer.active) {
        if (
          attempt.recheckRouteMinSeq !== null &&
          pending.seq >= attempt.recheckRouteMinSeq &&
          this.options.role === 'initiator'
        ) {
          attempt.recheckRouteMinSeq = null;
          const baseline = attempt.baselineRelayRttMs;
          if (baseline !== null && rttMs > baseline + this.rttHysteresisMs && peer.port.isRelayAvailable?.() !== false) {
            this.options.onLog?.(
              'info',
              `agent-net webrtc(${attempt.route}) downgraded to relay after route change peer=${peer.deviceId.slice(0, 8)} rtcRtt=${rttMs}ms relayBaseline=${Math.round(baseline)}ms`,
            );
            if (peer.icePolicyMode === 'relay-tls') {
              this.resetRelayTlsState(peer, false);
            }
            this.sendActiveAdvisory(attempt, false);
            this.teardownAttempt(peer, attempt, true);
            this.scheduleSlowerRetry(peer);
            return;
          }
        }
        if (
          this.options.role === 'initiator' &&
          attempt.route === 'direct' &&
          !peer.directPreferred &&
          peer.port.isDirectPreferred?.() !== true
        ) {
          const baseline = attempt.baselineRelayRttMs;
          const degradedLimit = baseline === null
            ? Infinity
            : baseline + Math.max(this.degradedRttMarginMs, this.rttHysteresisMs);
          if (baseline !== null && rttMs > degradedLimit && peer.port.isRelayAvailable?.() !== false) {
            attempt.consecutiveSlowPongs += 1;
            if (attempt.consecutiveSlowPongs >= DEGRADED_RTT_CONSECUTIVE_PONGS) {
              this.options.onLog?.(
                'info',
                `agent-net webrtc(${attempt.route}) downgraded to relay after rtt degradation peer=${peer.deviceId.slice(0, 8)} rtcRtt=${rttMs}ms relayBaseline=${Math.round(baseline)}ms`,
              );
              if (peer.icePolicyMode === 'relay-tls') {
                this.resetRelayTlsState(peer, false);
              }
              this.sendActiveAdvisory(attempt, false);
              this.teardownAttempt(peer, attempt, true);
              this.scheduleSlowerRetry(peer);
              return;
            }
          } else {
            attempt.consecutiveSlowPongs = 0;
          }
        }
        if (
          this.options.role === 'initiator' &&
          attempt.activatedAt !== null &&
          attempt.recheckRouteMinSeq === null &&
          nowMs - attempt.activatedAt >= this.stableResetMs
        ) {
          if (peer.failures > 0) peer.failures = 0;
          if (attempt.icePolicyMode === 'all') peer.relayTlsFastRetryUsed = false;
        }
        peer.rttMs = rttMs;
      }
      return;
    }

    if (kind === RTC_FRAME_ACTIVE) {
      if (frame.byteLength !== 2) return;
      const active = frame[1] === 1 && !peer.relayPreferred && !peer.port.isRelayPreferred?.();
      if (this.options.role === 'responder') {
        const wasActive = peer.active;
        const prevRoute = peer.route;
        attempt.verified = true;
        peer.negotiationFailures = 0;
        peer.responderCooldownUntil = 0;
        if (peer.icePolicyMode === 'relay-tls') {
          this.resetRelayTlsState(peer, false);
        }
        this.clearNegotiationTimers(attempt);
        this.setPeerActive(peer, active, peer.rttMs, active ? attempt.route : null);
        if (active) {
          this.armResponderWatchdog(peer, attempt);
          if (!attempt.closed && peer.attempt === attempt && peer.active && (!wasActive || prevRoute !== attempt.route)) {
            this.options.onLog?.(
              'info',
              `agent-net webrtc(${attempt.route}) responder active peer=${peer.deviceId.slice(0, 8)}${attempt.pairType ? ` pair=${attempt.pairType}` : ''}`,
            );
          }
        } else if (attempt.responderIdleTimer) {
          clearTimeout(attempt.responderIdleTimer);
          attempt.responderIdleTimer = null;
        }
      }
    }
  }

  private sendActiveAdvisory(attempt: ActiveAttempt, active: boolean): void {
    try {
      attempt.session.send(encodeRtcActive(active));
    } catch {
    }
    if (active) {
      attempt.activeEchoTimer = setTimeout(() => {
        if (!attempt.closed && attempt.open) {
          try { attempt.session.send(encodeRtcActive(true)); } catch { }
        }
      }, 150);
      unrefTimer(attempt.activeEchoTimer);
    }
  }

  private clearPingTimers(attempt: ActiveAttempt): void {
    attempt.probeStallSince = null;
    if (attempt.pingRetryTimer) {
      clearTimeout(attempt.pingRetryTimer);
      attempt.pingRetryTimer = null;
    }
    if (attempt.pingTimeout) {
      clearTimeout(attempt.pingTimeout);
      attempt.pingTimeout = null;
    }
  }

  private resetPathProbes(attempt: ActiveAttempt): void {
    this.clearPingTimers(attempt);
    attempt.pendingPings.clear();
    attempt.consecutiveSlowPongs = 0;
    attempt.verifySamplesCollected = 0;
    attempt.verifyBestRttMs = null;
  }

  private sendPing(peer: PeerRtcState, attempt: ActiveAttempt): void {
    if (attempt.closed || !attempt.open) return;
    const seq = ++this.nextPingSeq;
    const nonce = makePingNonce(seq);
    const key = nonceKey(nonce);
    if (attempt.pendingPings.size >= 8) {
      const oldest = attempt.pendingPings.keys().next().value;
      if (oldest !== undefined) attempt.pendingPings.delete(oldest);
    }
    const sentAt = this.now();
    attempt.pendingPings.set(key, { sentAt, seq });
    try {
      const sent = attempt.session.send(encodeRtcPing(nonce));
      if (!sent) {
        attempt.pendingPings.delete(key);
        if (attempt.verified) {
          attempt.probeStallSince ??= sentAt;
          if (
            sentAt - attempt.lastPongAt >= this.pingIntervalMs + this.pingTimeoutMs ||
            sentAt - attempt.probeStallSince >= this.pingTimeoutMs
          ) {
            this.failAttempt(peer, attempt, 'ping-backpressure-stall');
            return;
          }
          if (!attempt.pingTimeout) {
            const stallAnchor = attempt.lastPongAt;
            attempt.pingTimeout = setTimeout(() => {
              attempt.pingTimeout = null;
              if (!attempt.closed && attempt.lastPongAt <= stallAnchor) {
                this.failAttempt(peer, attempt, 'ping-backpressure-stall');
              }
            }, this.pingTimeoutMs);
            unrefTimer(attempt.pingTimeout);
          }
        }
        return;
      }
    } catch {
      this.failAttempt(peer, attempt, 'ping-send-failed');
      return;
    }
    if (attempt.verified && !attempt.pingTimeout) {
      const retryDelayMs = Math.max(10, Math.floor(this.pingTimeoutMs / 2));
      if (!attempt.pingRetryTimer && retryDelayMs < this.pingTimeoutMs) {
        attempt.pingRetryTimer = setTimeout(() => {
          attempt.pingRetryTimer = null;
          if (!attempt.closed && attempt.open && attempt.lastPongAt < sentAt) {
            this.sendPing(peer, attempt);
          }
        }, retryDelayMs);
        unrefTimer(attempt.pingRetryTimer);
      }
      attempt.pingTimeout = setTimeout(() => {
        attempt.pingTimeout = null;
        if (attempt.pingRetryTimer) {
          clearTimeout(attempt.pingRetryTimer);
          attempt.pingRetryTimer = null;
        }
        if (!attempt.closed && attempt.lastPongAt < sentAt) {
          this.failAttempt(peer, attempt, 'ping-timeout');
        }
      }, this.pingTimeoutMs);
      unrefTimer(attempt.pingTimeout);
    }
  }

  private startKeepalive(peer: PeerRtcState, attempt: ActiveAttempt): void {
    if (attempt.pingInterval) clearInterval(attempt.pingInterval);
    attempt.pingInterval = setInterval(() => {
      if (attempt.closed || peer.attempt !== attempt) return;
      this.sendPing(peer, attempt);
    }, this.pingIntervalMs);
    unrefTimer(attempt.pingInterval);
  }

  private armResponderWatchdog(peer: PeerRtcState, attempt: ActiveAttempt): void {
    if (attempt.responderIdleTimer) {
      clearTimeout(attempt.responderIdleTimer);
      attempt.responderIdleTimer = null;
    }
    if (attempt.closed || peer.attempt !== attempt || !peer.active) return;
    const idleTimeoutMs = this.pingIntervalMs * 2 + this.pingTimeoutMs;
    attempt.responderIdleTimer = setTimeout(() => {
      attempt.responderIdleTimer = null;
      if (!attempt.closed && peer.attempt === attempt && peer.active) {
        this.failAttempt(peer, attempt, 'responder-idle-timeout');
      }
    }, idleTimeoutMs);
    unrefTimer(attempt.responderIdleTimer);
  }

  private clearNegotiationTimers(attempt: ActiveAttempt): void {
    if (attempt.negotiationTimer) {
      clearTimeout(attempt.negotiationTimer);
      attempt.negotiationTimer = null;
    }
    if (attempt.probeRetryTimer) {
      clearInterval(attempt.probeRetryTimer);
      attempt.probeRetryTimer = null;
    }
  }

  private teardownAttempt(
    peer: PeerRtcState,
    attempt: ActiveAttempt,
    notifyPeer: boolean,
    closeReason?: 'capacity',
  ): void {
    if (attempt.closed) return;
    attempt.closed = true;
    attempt.open = false;
    this.finishOffer(attempt);
    this.clearNegotiationTimers(attempt);
    if (attempt.activeEchoTimer) {
      clearTimeout(attempt.activeEchoTimer);
      attempt.activeEchoTimer = null;
    }
    if (attempt.pingInterval) {
      clearInterval(attempt.pingInterval);
      attempt.pingInterval = null;
    }
    this.clearPingTimers(attempt);
    attempt.pendingPings.clear();
    if (attempt.responderIdleTimer) {
      clearTimeout(attempt.responderIdleTimer);
      attempt.responderIdleTimer = null;
    }
    if (peer.attempt === attempt) peer.attempt = null;
    this.setPeerActive(peer, false, null, null);
    const closeStartedAt = this.now();
    try { attempt.session.close(); } catch { }
    const closeElapsedMs = Math.max(0, Math.round(this.now() - closeStartedAt));
    if (closeElapsedMs >= SLOW_WEBRTC_CLOSE_MS) {
      this.options.onLog?.(
        'warn',
        `agent-net webrtc slow close peer=${peer.deviceId.slice(0, 8)} elapsedMs=${closeElapsedMs}`,
      );
    }
    if (notifyPeer) {
      this.sendSignal(peer, { v: 1, id: attempt.id, action: 'close', ...(closeReason ? { reason: closeReason } : {}) });
    }
  }

  private computeFailureRetryDelayMs(failures: number, reason: string): number {
    let effectiveFailures = Math.max(1, failures);
    if (reason === 'peer-closed' && failures >= 2) {
      effectiveFailures = failures + 2;
    } else if (reason === 'negotiation-timeout' && failures >= 2) {
      const nat = this.options.natProfile?.();
      if (
        nat &&
        (nat.natMapping === 'symmetric' || nat.natMapping === 'multi-egress') &&
        nat.portPreserving === false
      ) {
        effectiveFailures = failures + 2;
      }
    }
    return Math.min(this.retryMaxMs, this.retryBaseMs * (2 ** Math.min(effectiveFailures - 1, 20)));
  }

  private jitterLongRetry(delayMs: number): number {
    return delayMs > INITIAL_RETRY_MAX_MS ? Math.floor(delayMs * (0.9 + Math.random() * 0.1)) : delayMs;
  }

  private logRetry(peer: PeerRtcState, reason: string, failures: number, delayMs: number): void {
    const cause = /^[a-z-]{1,40}$/.test(reason) ? reason : 'runtime-closed';
    this.options.onLog?.(
      'info',
      `agent-net webrtc retry scheduled peer=${peer.deviceId.slice(0, 8)} reason=${cause} failures=${failures} delayMs=${delayMs}`,
    );
  }

  private computeRuntimeRetryDelayMs(runtimeFailures: number): number {
    return Math.min(INITIAL_RETRY_MAX_MS, this.computeFailureRetryDelayMs(runtimeFailures, ''));
  }

  private computeSlowerRetryDelayMs(slowerFailures: number): number {
    const cap = Math.max(this.slowerRetryMs, this.retryMaxMs);
    return Math.min(cap, this.slowerRetryMs * (2 ** Math.min(slowerFailures - 1, 20)));
  }

  private scheduleSlowerRetry(peer: PeerRtcState): void {
    peer.failures = 0;
    peer.runtimeFailures = 0;
    peer.slowerFailures += 1;
    const delay = this.jitterLongRetry(this.computeSlowerRetryDelayMs(peer.slowerFailures));
    this.logRetry(peer, 'slower-than-relay', peer.slowerFailures, delay);
    this.scheduleRetry(peer, delay);
  }

  private scheduleFailureRetry(peer: PeerRtcState, reason: string): void {
    if (
      this.options.role === 'initiator' &&
      !this.closed &&
      this.peers.get(peer.deviceId) === peer &&
      peer.capable &&
      peer.peerResponds &&
      !peer.relayPreferred &&
      !peer.port.isRelayPreferred?.() &&
      !peer.port.isDirectUdp?.()
    ) {
      const runtimeLimited = isRuntimeFailureReason(reason);
      if (runtimeLimited) {
        peer.runtimeFailures += 1;
      } else {
        peer.failures += 1;
        peer.runtimeFailures = 0;
      }
      const failures = runtimeLimited ? peer.runtimeFailures : peer.failures;
      const delay = runtimeLimited
        ? this.computeRuntimeRetryDelayMs(failures)
        : this.jitterLongRetry(this.computeFailureRetryDelayMs(failures, reason));
      this.logRetry(peer, reason, failures, delay);
      this.scheduleRetry(peer, delay);
    }
  }

  private logNegotiationFailure(
    peer: PeerRtcState,
    reason: string,
    elapsedMs: number,
    attempt?: ActiveAttempt,
    nextPolicy?: PeerIcePolicyMode,
  ): void {
    peer.negotiationFailures += 1;
    const count = peer.negotiationFailures;
    if (this.options.role === 'responder' && count >= 5) {
      const cooldownMs = Math.min(60_000, 2_000 * (2 ** Math.min(count - 5, 5)));
      peer.responderCooldownUntil = this.now() + cooldownMs;
    }
    if (count <= 3 || count % 5 === 0) {
      const policySuffix = nextPolicy ? ` nextPolicy=${nextPolicy}` : '';
      this.options.onLog?.(
        'warn',
        `agent-net webrtc negotiation failed peer=${peer.deviceId.slice(0, 8)} role=${this.options.role} reason=${reason} elapsedMs=${elapsedMs} failures=${count} stage=${attempt?.stage ?? 'create'} samples=${attempt?.verifySamplesCollected ?? 0}${policySuffix}`,
      );
    }
  }

  private failAttempt(peer: PeerRtcState, attempt: ActiveAttempt, reason: string, notifyPeer = true): void {
    if (attempt.closed) return;
    const wasActive = peer.active;
    const wasOpen = attempt.open;
    const elapsedMs = Math.max(0, Math.round(this.now() - attempt.startedAt));
    const suspended = reason === 'suspended' || !this.isRuntimeAvailable();
    const capacityDecline = this.options.role === 'responder' && !attempt.open && reason === 'runtime-capacity';
    this.teardownAttempt(peer, attempt, notifyPeer, capacityDecline ? 'capacity' : undefined);
    if (suspended) {
      if (this.isRuntimeAvailable() || this.offAvailability === null) {
        this.scheduleFailureRetry(peer, 'runtime-unavailable');
      }
      return;
    }
    if (wasActive) {
      this.options.onLog?.('warn', `agent-net webrtc fallback to relay peer=${peer.deviceId.slice(0, 8)} reason=${reason}`);
    } else if (!isRuntimeFailureReason(reason)) {
      let switchedToRelayTls = false;
      const sameNetworkEpoch = attempt.networkEpoch === this.networkEpoch;
      if (this.options.role === 'initiator' && !sameNetworkEpoch) {
        if (
          !this.closed &&
          this.peers.get(peer.deviceId) === peer &&
          peer.capable &&
          peer.peerResponds &&
          !peer.relayPreferred &&
          !peer.port.isRelayPreferred?.() &&
          !peer.port.isDirectUdp?.()
        ) {
          this.scheduleRetry(peer, 0);
        }
        return;
      }
      if (this.options.role === 'initiator') {
        if (attempt.icePolicyMode === 'all') {
          const isPostAnswerConnectFailure =
            (attempt.stage === 'open' && !wasOpen) ||
            (attempt.stage === 'verify' && attempt.verifySamplesCollected === 0);
          const isBlackholeLikeReason =
            reason === 'negotiation-timeout' ||
            reason === 'network-failed' ||
            reason === 'peer-closed' ||
            reason === 'channel-closed';
          if (
            this.options.runtime.supportsIceTransportPolicy === true &&
            attempt.hasRelayTlsServers &&
            isPostAnswerConnectFailure &&
            isBlackholeLikeReason &&
            !peer.directPreferred &&
            peer.port.isDirectPreferred?.() !== true
          ) {
            peer.icePolicyMode = 'relay-tls';
            peer.relayTlsUntil = this.now() + RELAY_TLS_STICKY_MS;
            peer.relayTlsFailures = 0;
            switchedToRelayTls = true;
          }
        } else {
          peer.relayTlsFailures += 1;
          if (peer.relayTlsFailures >= RELAY_TLS_MAX_CONSECUTIVE_FAILURES) {
            this.resetRelayTlsState(peer, false);
          }
        }
      }
      this.logNegotiationFailure(peer, reason, elapsedMs, attempt, switchedToRelayTls ? 'relay-tls' : undefined);
      if (
        switchedToRelayTls &&
        !peer.relayTlsFastRetryUsed &&
        peer.failures === 0 &&
        !this.closed &&
        this.peers.get(peer.deviceId) === peer &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.() &&
        !peer.port.isDirectUdp?.()
      ) {
        peer.relayTlsFastRetryUsed = true;
        this.scheduleRetry(peer, Math.min(this.retryBaseMs, RELAY_TLS_FAST_RETRY_MS));
        return;
      }
    }
    this.scheduleFailureRetry(peer, reason);
  }

  private scheduleRetry(peer: PeerRtcState, delayMs: number, staggered = false): void {
    if (this.closed) return;
    const retryAt = this.now() + delayMs;
    if (peer.retryTimer) {
      if (staggered || (peer.retryAt !== null && peer.retryAt >= retryAt)) return;
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    if (!staggered) {
      peer.retryAt = retryAt;
    }
    peer.retryTimer = setTimeout(() => {
      peer.retryTimer = null;
      if (!staggered) {
        peer.retryAt = null;
      }
      if (
        !this.closed &&
        this.peers.get(peer.deviceId) === peer &&
        !peer.attempt &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.()
      ) {
        this.startOffer(peer, staggered);
      }
    }, delayMs);
    unrefTimer(peer.retryTimer);
  }

  private cleanupPeer(peer: PeerRtcState, notifyPeer: boolean): void {
    if (peer.retryTimer) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    peer.retryAt = null;
    if (peer.attempt) {
      this.teardownAttempt(peer, peer.attempt, notifyPeer);
    } else {
      this.setPeerActive(peer, false, null, null);
    }
  }

  private sendSignal(peer: PeerRtcState, signal: AgentNetRtcSignal): boolean {
    if ((signal.action === 'offer' || signal.action === 'answer') && signal.sdp.length > AGENT_NET_WEBRTC_MAX_SDP_BYTES) {
      this.options.onLog?.(
        'warn',
        `agent-net webrtc signaling sdp oversized peer=${peer.deviceId.slice(0, 8)} action=${signal.action} len=${signal.sdp.length}`,
      );
      return false;
    }
    const payload = { rtcSignal: signal };
    const encodedBytes = textEncoder.encode(`${JSON.stringify(payload)}\n`).byteLength;
    if (encodedBytes > MAX_OUTBOUND_SIGNAL_LINE_BYTES) {
      this.options.onLog?.(
        'warn',
        `agent-net webrtc signaling line oversized peer=${peer.deviceId.slice(0, 8)} action=${signal.action} bytes=${encodedBytes}`,
      );
      return false;
    }
    try {
      peer.port.sendControl(payload);
      return true;
    } catch {
      return false;
    }
  }
}
