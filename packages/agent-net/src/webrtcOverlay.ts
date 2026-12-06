/**
 * Portable WebRTC DataChannel datagram overlay for Agent-Net (`webrtc-datagram-v1`).
 *
 * Carries Agent-Net's already Noise-encrypted, reliable-stream datagrams over an unordered,
 * unreliable WebRTC DataChannel (`{ ordered: false, maxRetransmits: 0 }`) to eliminate TCP/SCTP
 * head-of-line blocking and bypass distant official relays via LAN host candidates, free
 * Cloudflare STUN P2P hole-punching, or Cloudflare Realtime Anycast TURN.
 *
 * Backward compatibility & safety invariants:
 * - Advertised additively on the existing E2EE control stream (`{"rtc":["webrtc-datagram-v1",...]}`).
 *   Responders additionally advertise `webrtc-responder-v1` so two initiator browsers never
 *   send futile offers to each other, and older peers ignore the unknown key completely.
 * - Signaling (SDP + optional ephemeral TURN config) travels strictly inside the authenticated,
 *   Noise-encrypted Agent-Net control stream; relays never see SDPs or TURN credentials.
 * - Peer-supplied `iceServers` are strictly validated against an explicit hostname allowlist
 *   (Cloudflare STUN/TURN and Cindy official domains only; raw IPs and unknown hosts rejected).
 * - Measures real DataChannel RTT at the decision point (while traffic is still on Relay) and
 *   compares against Relay baseline (15 ms hysteresis). If WebRTC is materially slower than
 *   Relay (e.g. China ↔ China double symmetric NAT routed through overseas TURN), Relay stays
 *   active and the unused TURN session is closed.
 * - Bidirectional keepalive requires a matching pong (independent of inbound data) to confirm
 *   the outbound path; any DataChannel close or pong timeout immediately falls back to Relay.
 */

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

// Noise wire tags from agent-net-core (secure.rs and admission.rs).
function isNoiseHandshakeDatagram(datagram: Uint8Array): boolean {
  const type = datagram[0];
  return datagram.byteLength > 0 && (type === 0x81 || type === 0x82 || type === 0x83);
}

export type AgentNetRtcRoute = 'direct' | 'turn';

export interface AgentNetIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export const DEFAULT_CLOUDFLARE_STUN_SERVERS: readonly AgentNetIceServer[] = Object.freeze([
  Object.freeze({ urls: ['stun:stun.cloudflare.com:3478'] }),
]);

/**
 * The optional v1 close reason lets newer peers distinguish capacity refusals
 * while older peers still process the close. Short backoff applies only to a
 * capacity refusal matching the current attempt before its channel opens.
 */
export type AgentNetRtcSignal =
  | { v: 1; id: string; action: 'offer'; sdp: string; iceServers?: AgentNetIceServer[] }
  | { v: 1; id: string; action: 'answer'; sdp: string }
  | { v: 1; id: string; action: 'close'; reason?: 'capacity' };

export const AGENT_NET_RTC_CAPACITY_ERROR = 'RTC_CAPACITY';

export function isAgentNetRtcCapacityError(error: unknown): boolean {
  return error instanceof Error && error.message === AGENT_NET_RTC_CAPACITY_ERROR;
}

function isAgentNetRtcUnavailableError(error: unknown): boolean {
  return error instanceof Error && (
    error.message === 'RTC_UNAVAILABLE' ||
    error.message === 'RTC_RUNTIME_UNAVAILABLE' ||
    error.message === 'RTC_RUNTIME_CLOSED' ||
    error.message === 'RTC_SESSION_CLOSED'
  );
}

export interface AgentNetRtcOpenInfo {
  /** Selected ICE candidate pair classification: `'direct'` (host/srflx/prflx) or `'turn'` (relay). */
  route?: AgentNetRtcRoute;
}

export interface AgentNetRtcSessionEvents {
  open(info?: AgentNetRtcOpenInfo): void;
  datagram(frame: Uint8Array): void;
  /** Optional backpressure notification (`false` = congested, `true` = writable again). */
  writable?(ok: boolean): void;
  /** Optional notification when ICE switches between direct and TURN without closing the channel. */
  routeChanged?(route: AgentNetRtcRoute): void;
  closed(reason?: string): void;
}

export interface AgentNetRtcSession {
  offer(iceServers: readonly AgentNetIceServer[]): Promise<string>;
  accept(sdp: string, iceServers: readonly AgentNetIceServer[]): Promise<string>;
  answer(sdp: string): Promise<void>;
  send(frame: Uint8Array): boolean;
  close(): void;
}

export interface AgentNetRtcRuntime {
  create(id: string, events: AgentNetRtcSessionEvents): AgentNetRtcSession;
  loadIceServers?(): Promise<readonly AgentNetIceServer[]>;
  suspend?(): void;
}

export interface AgentNetRtcPeerPort {
  sendControl(message: Record<string, unknown>): void;
  deliverDatagram(datagram: Uint8Array): void;
  relayRttMs(): number | null;
  isDirectUdp?(): boolean;
  isRelayPreferred?(): boolean;
  /** True when the user/peer explicitly chose `'direct'` (skip Auto RTT cutoff against Relay). */
  isDirectPreferred?(): boolean;
  /** Fires ONLY when active status or selected route changes (never on RTT-only updates). */
  onActiveChanged?(active: boolean, rttMs: number | null, route: AgentNetRtcRoute | null): void;
}

export interface AgentNetWebRtcOverlayOptions {
  runtime: AgentNetRtcRuntime;
  role: 'initiator' | 'responder';
  /** Measured WebRTC RTT must be at most `relayRttMs + rttHysteresisMs` to beat Relay. Default 15 ms. */
  rttHysteresisMs?: number;
  /** Handshake + first RTT probe budget before failing an attempt. Default 15_000 ms. */
  negotiationTimeoutMs?: number;
  /** Keepalive ping interval while active. Default 5_000 ms. */
  pingIntervalMs?: number;
  /** Keepalive timeout with no matching pong before immediate Relay fallback. Default 3_500 ms. */
  pingTimeoutMs?: number;
  /** Base retry backoff after failed attempt. Default 5_000 ms. */
  retryBaseMs?: number;
  /** Maximum retry backoff after sustained failure. Default 900_000 ms. */
  retryMaxMs?: number;
  /** Cooldown before retrying when WebRTC was opened but rejected as slower than Relay. Default 60_000 ms. */
  slowerRetryMs?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

const ICE_URL_RE = /^(stun|turn|turns):([a-zA-Z0-9.-]+):(\d{1,5})(\?transport=(udp|tcp))?$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ATTEMPT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const INITIAL_RETRY_MAX_MS = 60_000;
const INITIAL_RETRY_COUNT = 5;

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

/**
 * Strictly validates and sanitizes ICE server entries (STUN/TURN).
 * Rejects raw IP literals, unknown hosts, malformed URLs, or missing TURN credentials.
 */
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

function isTcpHostCandidateLine(line: string): boolean {
  if (!line.startsWith('a=candidate:')) return false;
  // RFC 5245 §15.1 / RFC 6544:
  // a=candidate:<foundation> <component-id> <transport> <priority> <addr> <port> typ <cand-type> ...
  const parts = line.slice('a=candidate:'.length).trim().split(/\s+/);
  if (parts.length < 8) return false;
  return (
    parts[2]!.toLowerCase() === 'tcp' &&
    parts[6]!.toLowerCase() === 'typ' &&
    parts[7]!.toLowerCase() === 'host'
  );
}

/**
 * Strips RFC 6544 ICE-TCP `host` candidates from an SDP while preserving all UDP
 * candidates (host/srflx/prflx/relay) and any TURN `relay` candidates.
 *
 * Agent-Net direct paths use UDP and fall back to authenticated Relay / TURN over 443;
 * peer-to-peer ICE-TCP host checks against unreachable remote private/TUN addresses
 * (e.g. mobile VPN TUN `172.19.0.1`) emit active TCP SYNs to fresh ephemeral ports on
 * every renegotiation and trigger EDR port-scan alerts.
 */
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

interface ActiveAttempt {
  id: string;
  session: AgentNetRtcSession;
  open: boolean;
  closed: boolean;
  route: AgentNetRtcRoute;
  verified: boolean;
  negotiationTimer: ReturnType<typeof setTimeout> | null;
  probeRetryTimer: ReturnType<typeof setTimeout> | null;
  activeEchoTimer: ReturnType<typeof setTimeout> | null;
  pingInterval: ReturnType<typeof setInterval> | null;
  pingTimeout: ReturnType<typeof setTimeout> | null;
  responderIdleTimer: ReturnType<typeof setTimeout> | null;
  pendingPings: Map<string, { sentAt: number; seq: number }>;
  lastPongAt: number;
  probeStallSince: number | null;
  baselineRelayRttMs: number | null;
  recheckRouteMinSeq: number | null;
}

interface PeerRtcState {
  deviceId: string;
  port: AgentNetRtcPeerPort;
  capable: boolean;
  peerResponds: boolean;
  relayPreferred: boolean;
  directPreferred: boolean;
  active: boolean;
  route: AgentNetRtcRoute | null;
  rttMs: number | null;
  attempt: ActiveAttempt | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Coordinates per-peer WebRTC DataChannel datagram upgrades beneath Agent-Net's Noise engine.
 */
export class AgentNetWebRtcOverlay {
  private readonly peers = new Map<string, PeerRtcState>();
  // A replacement control stream carries the same device's pending cooldown.
  private readonly failureBackoffs = new Map<string, {
    negotiationFailures: number;
    slowerFailures: number;
    runtimeFailures: number;
    retryAt: number;
    directPreferred: boolean;
  }>();
  private readonly rttHysteresisMs: number;
  private readonly negotiationTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly slowerRetryMs: number;
  private readonly now: () => number;
  private closed = false;
  private nextAttemptSeq = 0;
  private nextPingSeq = 0;

  constructor(private readonly options: AgentNetWebRtcOverlayOptions) {
    this.rttHysteresisMs = options.rttHysteresisMs ?? 15;
    this.negotiationTimeoutMs = options.negotiationTimeoutMs ?? 15_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 5_000;
    this.pingTimeoutMs = options.pingTimeoutMs ?? 3_500;
    this.retryBaseMs = options.retryBaseMs ?? 5_000;
    this.retryMaxMs = options.retryMaxMs ?? 900_000;
    this.slowerRetryMs = options.slowerRetryMs ?? 60_000;
    this.now = options.now ?? (() => performance.now());
  }

  /** Control stream payload to advertise on every adopted peer connection. */
  capabilityMessage(): { rtc: string[] } {
    return {
      rtc: this.options.role === 'responder'
        ? [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY]
        : [AGENT_NET_WEBRTC_CAPABILITY],
    };
  }

  attachPeer(deviceId: string, port: AgentNetRtcPeerPort): void {
    if (this.closed) return;
    if (this.failureBackoffs.size > 0) {
      const now = this.now();
      for (const [id, backoff] of this.failureBackoffs) {
        if (!this.peers.has(id) && backoff.retryAt <= now) this.failureBackoffs.delete(id);
      }
    }
    const existing = this.peers.get(deviceId);
    if (existing) this.cleanupPeer(existing, true);
    const backoff = this.failureBackoffs.get(deviceId);
    const peer: PeerRtcState = {
      deviceId,
      port,
      capable: false,
      peerResponds: false,
      relayPreferred: port.isRelayPreferred?.() === true,
      directPreferred: port.isDirectPreferred?.() === true
        || existing?.directPreferred === true
        || backoff?.directPreferred === true,
      active: false,
      route: null,
      rttMs: null,
      attempt: null,
      retryTimer: null,
    };
    this.peers.set(deviceId, peer);
    try {
      port.sendControl(this.capabilityMessage());
    } catch {
      // Control stream already closed; detach will follow.
    }
  }

  detachPeer(deviceId: string, port?: AgentNetRtcPeerPort): void {
    const peer = this.peers.get(deviceId);
    if (!peer) return;
    if (port && peer.port !== port) return;
    this.peers.delete(deviceId);
    this.cleanupPeer(peer, false);
  }

  /** Updates whether this peer prefers Relay (user/peer preference). Tears down active WebRTC when `true`. */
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
      this.startOffer(peer);
    }
  }

  /** A new local Direct selection can retry even if the effective preference stayed Direct. */
  setDirectPreferred(deviceId: string, preferred: boolean, port?: AgentNetRtcPeerPort, retryNow = false): void {
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port) || (peer.directPreferred === preferred && !retryNow)) return;
    peer.directPreferred = preferred;
    if (!preferred) {
      const backoff = this.failureBackoffs.get(deviceId);
      if (backoff) backoff.directPreferred = false;
      return;
    }
    this.failureBackoffs.delete(deviceId);
    if (peer.relayPreferred || peer.port.isRelayPreferred?.() || peer.port.isDirectUdp?.()) return;
    if (this.options.role === 'initiator' && peer.capable && peer.peerResponds && !peer.attempt) {
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      this.startOffer(peer);
    }
  }

  /**
   * Synchronizes underlying native direct-UDP state for `deviceId`:
   * - `true`: native UDP took over, so cancel retries and tear down any WebRTC overlay.
   * - `false`: underlying path returned to relay; re-offer WebRTC on initiator peers if eligible.
   */
  setDirectUdp(deviceId: string, directUdp: boolean, port?: AgentNetRtcPeerPort): void {
    const peer = this.peers.get(deviceId);
    if (!peer || (port && peer.port !== port)) return;
    if (directUdp) {
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      if (peer.attempt) {
        this.teardownAttempt(peer, peer.attempt, true);
      } else if (peer.active) {
        this.setPeerActive(peer, false, null, null);
      }
      return;
    }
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
      this.startOffer(peer);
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

  /**
   * Sends a Noise datagram over the active WebRTC DataChannel for `deviceId`.
   * Returns `true` if handed to WebRTC, `false` if caller must send over Relay.
   */
  send(deviceId: string, datagram: Uint8Array): boolean {
    // A suspended peer can leave an apparently active RTC path blackholed until keepalive expires.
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
      // Treat send-buffer backpressure on an open, active WebRTC DataChannel as a datagram drop
      // (like UDP EWOULDBLOCK) so Noise congestion control paces to WebRTC instead of spilling
      // burst overflow onto the shared Relay WebSocket. Fall back to Relay only if the session closed.
      if (!sent && (attempt.closed || !attempt.open || !peer.active || peer.attempt !== attempt)) {
        return false;
      }
      return true;
    } catch {
      this.failAttempt(peer, attempt, 'send-failed');
      return false;
    }
  }

  /** Handles an incoming parsed JSON line from the peer's E2EE Agent-Net control stream. */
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
        this.startOffer(peer);
      }
    }

    if (message.rtcSignal !== undefined) {
      const signal = parseAgentNetRtcSignal(message.rtcSignal);
      if (!signal) return;
      this.handleSignal(peer, signal);
    }
  }

  /** Resets failure backoffs and re-triggers offers after local network transitions. */
  networkChanged(): void {
    if (this.closed) return;
    this.failureBackoffs.clear();
    for (const peer of this.peers.values()) {
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      if (
        this.options.role === 'initiator' &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.() &&
        !peer.attempt
      ) {
        this.startOffer(peer);
      }
    }
  }

  /**
   * Releases peers that were only waiting on local runtime suspension or
   * unavailability (e.g. mobile returning to foreground on the same network)
   * without resetting negotiation or slower-than-relay backoffs.
   */
  resumeRuntimeRetries(): void {
    if (this.closed || this.options.role !== 'initiator') return;
    for (const [id, backoff] of [...this.failureBackoffs]) {
      if (backoff.negotiationFailures !== 0 || backoff.slowerFailures !== 0) continue;
      this.failureBackoffs.delete(id);
      const peer = this.peers.get(id);
      if (!peer || peer.attempt || !peer.capable || !peer.peerResponds
        || peer.relayPreferred || peer.port.isRelayPreferred?.() || peer.port.isDirectUdp?.()) {
        continue;
      }
      if (peer.retryTimer) {
        clearTimeout(peer.retryTimer);
        peer.retryTimer = null;
      }
      this.startOffer(peer);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const peer of this.peers.values()) {
      this.cleanupPeer(peer, false);
    }
    this.peers.clear();
    this.failureBackoffs.clear();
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
      if (peer.relayPreferred || peer.port.isRelayPreferred?.() || peer.port.isDirectUdp?.()) {
        // Relay is preferred or already on direct native UDP; decline WebRTC politely.
        this.sendClose(peer, signal.id);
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
      void attempt.session.answer(stripTcpHostCandidatesFromSdp(signal.sdp)).catch(error => {
        const reason = isAgentNetRtcCapacityError(error)
          ? 'runtime-capacity'
          : isAgentNetRtcUnavailableError(error)
            ? 'runtime-unavailable'
            : 'answer-failed';
        this.failAttempt(peer, attempt, reason);
      });
    }
  }

  private startOffer(peer: PeerRtcState): void {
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
    const backoff = this.failureBackoffs.get(peer.deviceId);
    if (backoff) {
      const remaining = Math.ceil(backoff.retryAt - this.now());
      if (remaining > 0) {
        this.scheduleRetry(peer, remaining);
        return;
      }
    }
    if (peer.retryTimer) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    const id = `rtc-${++this.nextAttemptSeq}-${Math.random().toString(36).slice(2, 8)}`;
    let attempt: ActiveAttempt;
    try {
      attempt = this.createAttempt(peer, id);
    } catch (error) {
      this.scheduleFailureRetry(peer, isAgentNetRtcCapacityError(error) ? 'runtime-capacity' : 'runtime-unavailable');
      return;
    }
    peer.attempt = attempt;

    void (async () => {
      let iceServers: readonly AgentNetIceServer[] = DEFAULT_CLOUDFLARE_STUN_SERVERS;
      if (this.options.runtime.loadIceServers) {
        try {
          const loaded = await this.options.runtime.loadIceServers();
          const sanitized = validateAgentNetIceServers(loaded);
          if (sanitized.length > 0) iceServers = sanitized;
        } catch {
          // Graceful fallback to free Cloudflare STUN when TURN endpoint fails.
        }
      }
      if (attempt.closed || peer.attempt !== attempt || this.closed) return;
      const sdp = stripTcpHostCandidatesFromSdp(await attempt.session.offer(iceServers));
      if (attempt.closed || peer.attempt !== attempt || this.closed) return;
      const sent = this.sendSignal(peer, {
        v: 1,
        id,
        action: 'offer',
        sdp,
        iceServers: [...iceServers],
      });
      if (!sent) {
        this.failAttempt(peer, attempt, 'signal-oversized', false);
      }
    })().catch(error => {
      const reason = isAgentNetRtcCapacityError(error)
        ? 'runtime-capacity'
        : isAgentNetRtcUnavailableError(error)
          ? 'runtime-unavailable'
          : 'offer-failed';
      this.failAttempt(peer, attempt, reason);
    });
  }

  private acceptOffer(
    peer: PeerRtcState,
    id: string,
    offerSdp: string,
    peerIceServers?: readonly AgentNetIceServer[],
  ): void {
    let attempt: ActiveAttempt;
    try {
      attempt = this.createAttempt(peer, id);
    } catch (error) {
      this.sendClose(peer, id, isAgentNetRtcCapacityError(error) ? 'capacity' : undefined);
      return;
    }
    peer.attempt = attempt;
    const iceServers = peerIceServers && peerIceServers.length > 0
      ? peerIceServers
      : DEFAULT_CLOUDFLARE_STUN_SERVERS;

    void attempt.session.accept(stripTcpHostCandidatesFromSdp(offerSdp), iceServers).then((answerSdp) => {
      if (attempt.closed || peer.attempt !== attempt || this.closed) return;
      const sent = this.sendSignal(peer, {
        v: 1,
        id,
        action: 'answer',
        sdp: stripTcpHostCandidatesFromSdp(answerSdp),
      });
      if (!sent) {
        this.failAttempt(peer, attempt, 'signal-oversized', true);
      }
    }).catch(error => {
      this.failAttempt(peer, attempt, isAgentNetRtcCapacityError(error) ? 'runtime-capacity' : 'accept-failed');
    });
  }

  private createAttempt(peer: PeerRtcState, id: string): ActiveAttempt {
    const attempt: ActiveAttempt = {
      id,
      session: null as unknown as AgentNetRtcSession,
      open: false,
      closed: false,
      route: 'direct',
      verified: false,
      negotiationTimer: null,
      probeRetryTimer: null,
      activeEchoTimer: null,
      pingInterval: null,
      pingTimeout: null,
      responderIdleTimer: null,
      pendingPings: new Map(),
      lastPongAt: this.now(),
      probeStallSince: null,
      baselineRelayRttMs: null,
      recheckRouteMinSeq: null,
    };

    try {
      attempt.session = this.options.runtime.create(id, {
        open: (info) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          attempt.open = true;
          attempt.route = info?.route === 'turn' ? 'turn' : 'direct';
          attempt.lastPongAt = this.now();
          if (this.options.role === 'initiator') {
            this.sendPing(peer, attempt);
            // Unreliable channel: re-send initial RTT probe once if first ping is lost.
            attempt.probeRetryTimer = setTimeout(() => {
              if (!attempt.closed && attempt.open && !attempt.verified) {
                this.sendPing(peer, attempt);
              }
            }, 400);
            unrefTimer(attempt.probeRetryTimer);
          }
        },
        datagram: (frame) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          this.handleDatagram(peer, attempt, frame);
        },
        routeChanged: (route) => {
          if (attempt.closed || peer.attempt !== attempt) return;
          const normalized: AgentNetRtcRoute = route === 'turn' ? 'turn' : 'direct';
          if (attempt.route === normalized) return;
          attempt.route = normalized;
          if (peer.active) {
            this.setPeerActive(peer, true, peer.rttMs, normalized);
            if (this.options.role === 'initiator' && normalized === 'turn') {
              attempt.recheckRouteMinSeq = this.nextPingSeq + 1;
              this.sendPing(peer, attempt);
            } else if (normalized === 'direct') {
              attempt.recheckRouteMinSeq = null;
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
      throw error;
    }

    attempt.negotiationTimer = setTimeout(() => {
      if (!attempt.closed && !attempt.verified) {
        this.failAttempt(peer, attempt, 'negotiation-timeout');
      }
    }, this.negotiationTimeoutMs);
    unrefTimer(attempt.negotiationTimer);

    return attempt;
  }

  private handleDatagram(peer: PeerRtcState, attempt: ActiveAttempt, frame: Uint8Array): void {
    if (frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return;

    const kind = frame[0]!;
    if (kind === RTC_FRAME_DATAGRAM) {
      if (frame.byteLength < 2) return;
      // Belt-and-suspenders: if responder receives Noise datagrams over WebRTC before
      // the unreliable `RTC_FRAME_ACTIVE(1)` advisory arrived, activate WebRTC immediately
      // (unless Relay is explicitly preferred).
      if (
        this.options.role === 'responder' &&
        attempt.open &&
        !peer.active &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.()
      ) {
        attempt.verified = true;
        this.clearNegotiationTimers(attempt);
        this.setPeerActive(peer, true, peer.rttMs, attempt.route);
        this.armResponderWatchdog(peer, attempt);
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
      attempt.pendingPings.delete(key);
      const nowMs = this.now();
      attempt.lastPongAt = nowMs;
      attempt.probeStallSince = null;
      if (attempt.pingTimeout) {
        clearTimeout(attempt.pingTimeout);
        attempt.pingTimeout = null;
      }
      const rttMs = Math.max(1, Math.round(nowMs - pending.sentAt));

      if (!attempt.verified && this.options.role === 'initiator') {
        attempt.verified = true;
        this.clearNegotiationTimers(attempt);
        if (peer.relayPreferred || peer.port.isRelayPreferred?.()) {
          this.sendActiveAdvisory(attempt, false);
          this.teardownAttempt(peer, attempt, true);
          return;
        }
        // Sample the live Relay RTT right at the decision point while application traffic is still on Relay.
        const baseline = peer.port.relayRttMs();
        attempt.baselineRelayRttMs = baseline;
        const directPreferred = peer.port.isDirectPreferred?.() === true;
        const shouldActivate =
          (directPreferred && attempt.route === 'direct') ||
          baseline === null ||
          rttMs <= baseline + this.rttHysteresisMs;
        if (shouldActivate) {
          this.failureBackoffs.delete(peer.deviceId);
          this.setPeerActive(peer, true, rttMs, attempt.route);
          this.sendActiveAdvisory(attempt, true);
          this.startKeepalive(peer, attempt);
          this.options.onLog?.(
            'info',
            `agent-net webrtc(${attempt.route}) active peer=${peer.deviceId.slice(0, 8)} rtt=${rttMs}ms baselineRelay=${baseline === null ? 'n/a' : `${Math.round(baseline)}ms`}`,
          );
        } else {
          // WebRTC path is slower than Relay (e.g. China ↔ China routed via overseas TURN).
          // Keep Relay active and tear down WebRTC so no TURN allocation is wasted.
          this.options.onLog?.(
            'info',
            `agent-net webrtc(${attempt.route}) skipped (slower than relay) peer=${peer.deviceId.slice(0, 8)} rtcRtt=${rttMs}ms relayRtt=${Math.round(baseline)}ms`,
          );
          this.sendActiveAdvisory(attempt, false);
          this.teardownAttempt(peer, attempt, true);
          this.scheduleSlowerRetry(peer);
        }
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
          if (baseline !== null && rttMs > baseline + this.rttHysteresisMs) {
            this.options.onLog?.(
              'info',
              `agent-net webrtc(${attempt.route}) downgraded to relay after route change peer=${peer.deviceId.slice(0, 8)} rtcRtt=${rttMs}ms relayBaseline=${Math.round(baseline)}ms`,
            );
            this.sendActiveAdvisory(attempt, false);
            this.teardownAttempt(peer, attempt, true);
            this.scheduleSlowerRetry(peer);
            return;
          }
        }
        // Update RTT metric silently without firing a path-change event.
        peer.rttMs = rttMs;
      }
      return;
    }

    if (kind === RTC_FRAME_ACTIVE) {
      if (frame.byteLength !== 2) return;
      const active = frame[1] === 1 && !peer.relayPreferred && !peer.port.isRelayPreferred?.();
      if (this.options.role === 'responder') {
        attempt.verified = true;
        this.clearNegotiationTimers(attempt);
        this.setPeerActive(peer, active, peer.rttMs, active ? attempt.route : null);
        if (active) {
          this.armResponderWatchdog(peer, attempt);
          this.options.onLog?.('info', `agent-net webrtc(${attempt.route}) responder active peer=${peer.deviceId.slice(0, 8)}`);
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
      // Best-effort; fallback handled elsewhere.
    }
    if (active) {
      // Repeat once after 150 ms to survive single-packet drop on unordered channel.
      attempt.activeEchoTimer = setTimeout(() => {
        if (!attempt.closed && attempt.open) {
          try { attempt.session.send(encodeRtcActive(true)); } catch { /* ignore */ }
        }
      }, 150);
      unrefTimer(attempt.activeEchoTimer);
    }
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
      attempt.pingTimeout = setTimeout(() => {
        attempt.pingTimeout = null;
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
    // Initiator sends keepalive pings every `pingIntervalMs`; allow 2 missed intervals + `pingTimeoutMs`
    // before retiring a silently dead path on the responder side without waiting for browser close.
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
      clearTimeout(attempt.probeRetryTimer);
      attempt.probeRetryTimer = null;
    }
  }

  private teardownAttempt(peer: PeerRtcState, attempt: ActiveAttempt, notifyPeer: boolean, closeReason?: 'capacity'): void {
    if (attempt.closed) return;
    attempt.closed = true;
    attempt.open = false;
    this.clearNegotiationTimers(attempt);
    if (attempt.activeEchoTimer) {
      clearTimeout(attempt.activeEchoTimer);
      attempt.activeEchoTimer = null;
    }
    if (attempt.pingInterval) {
      clearInterval(attempt.pingInterval);
      attempt.pingInterval = null;
    }
    if (attempt.pingTimeout) {
      clearTimeout(attempt.pingTimeout);
      attempt.pingTimeout = null;
    }
    if (attempt.responderIdleTimer) {
      clearTimeout(attempt.responderIdleTimer);
      attempt.responderIdleTimer = null;
    }
    attempt.pendingPings.clear();
    if (peer.attempt === attempt) peer.attempt = null;
    this.setPeerActive(peer, false, null, null);
    try { attempt.session.close(); } catch { /* ignore */ }
    if (notifyPeer) {
      this.sendClose(peer, attempt.id, closeReason);
    }
  }

  private scheduleSlowerRetry(peer: PeerRtcState): void {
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
      const previous = this.failureBackoffs.get(peer.deviceId);
      const slowerFailures = (previous?.slowerFailures ?? 0) + 1;
      const slowerCap = Math.max(this.slowerRetryMs, this.retryMaxMs);
      const rawDelay = Math.min(slowerCap, this.slowerRetryMs * 2 ** Math.min(slowerFailures - 1, 20));
      const delay = slowerFailures > 1 ? Math.floor(rawDelay * (0.9 + Math.random() * 0.1)) : rawDelay;
      this.failureBackoffs.set(peer.deviceId, {
        negotiationFailures: 0,
        slowerFailures,
        runtimeFailures: 0,
        retryAt: this.now() + delay,
        directPreferred: peer.directPreferred,
      });
      this.options.onLog?.('info', `agent-net webrtc retry scheduled peer=${peer.deviceId.slice(0, 8)} reason=slower-than-relay failures=${slowerFailures} delayMs=${delay}`);
      this.scheduleRetry(peer, delay);
    }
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
      // Capacity and suspension keep a separate short retry count. Only failures
      // of the negotiation itself can extend the wait beyond the initial minute.
      const runtimeUnavailable =
        reason === 'runtime-capacity' || reason === 'runtime-unavailable' || reason === 'suspended';
      const previous = this.failureBackoffs.get(peer.deviceId);
      const negotiationFailures = (previous?.negotiationFailures ?? 0) + (runtimeUnavailable ? 0 : 1);
      const slowerFailures = previous?.slowerFailures ?? 0;
      const runtimeFailures = runtimeUnavailable ? (previous?.runtimeFailures ?? 0) + 1 : 0;
      const failures = runtimeUnavailable ? runtimeFailures : negotiationFailures;
      const initialMax = Math.min(this.retryMaxMs, INITIAL_RETRY_MAX_MS);
      const initialDelay = Math.min(initialMax, this.retryBaseMs * 2 ** Math.min(failures - 1, INITIAL_RETRY_COUNT - 1));
      const extended = !runtimeUnavailable && failures > INITIAL_RETRY_COUNT;
      const delay = extended
        ? Math.floor(Math.min(this.retryMaxMs, initialDelay * 2 ** Math.min(failures - INITIAL_RETRY_COUNT, 20))
          * (0.9 + Math.random() * 0.1))
        : initialDelay;
      this.failureBackoffs.set(peer.deviceId, {
        negotiationFailures,
        slowerFailures,
        runtimeFailures,
        retryAt: this.now() + delay,
        directPreferred: peer.directPreferred,
      });
      const cause = /^[a-z-]{1,40}$/.test(reason) ? reason : 'runtime-closed';
      this.options.onLog?.('info', `agent-net webrtc retry scheduled peer=${peer.deviceId.slice(0, 8)} reason=${cause} failures=${failures} delayMs=${delay}`);
      this.scheduleRetry(peer, delay);
    }
  }

  private failAttempt(peer: PeerRtcState, attempt: ActiveAttempt, reason: string, notifyPeer = true): void {
    if (attempt.closed) return;
    const wasActive = peer.active;
    const capacityDecline = this.options.role === 'responder' && !attempt.open && reason === 'runtime-capacity';
    this.teardownAttempt(peer, attempt, notifyPeer, capacityDecline ? 'capacity' : undefined);
    if (wasActive) {
      this.options.onLog?.('warn', `agent-net webrtc fallback to relay peer=${peer.deviceId.slice(0, 8)} reason=${reason}`);
    }
    this.scheduleFailureRetry(peer, reason);
  }

  private scheduleRetry(peer: PeerRtcState, delayMs: number): void {
    if (this.closed || peer.retryTimer) return;
    peer.retryTimer = setTimeout(() => {
      peer.retryTimer = null;
      if (
        !this.closed &&
        this.peers.get(peer.deviceId) === peer &&
        !peer.attempt &&
        peer.capable &&
        peer.peerResponds &&
        !peer.relayPreferred &&
        !peer.port.isRelayPreferred?.()
      ) {
        this.startOffer(peer);
      }
    }, delayMs);
    unrefTimer(peer.retryTimer);
  }

  private cleanupPeer(peer: PeerRtcState, notifyPeer: boolean): void {
    if (peer.retryTimer) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    if (peer.attempt) {
      this.teardownAttempt(peer, peer.attempt, notifyPeer);
    } else {
      this.setPeerActive(peer, false, null, null);
    }
  }

  private sendClose(peer: PeerRtcState, id: string, reason?: 'capacity'): void {
    this.sendSignal(peer, { v: 1, id, action: 'close', ...(reason ? { reason } : {}) });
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
      // Control stream already closed.
      return false;
    }
  }
}
