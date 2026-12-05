import type { KeyObject } from 'node:crypto';
import type { AgentNetUplink } from '@cindy/agent-net-relay/client';
import type { PathRouteEvent } from './pathRouter.js';
import type { AgentNetRtcRuntime } from './webrtcOverlay.js';
export type PathPreference = 'auto' | 'direct' | 'relay';
export type PeerRelayVia = RelayRoute['via'] | 'webrtc';

export interface PeerPathMetrics {
  directRttMs: number | null;
  relayRttMs: number | null;
  preference: PathPreference;
  /**
   * How the peer's own datagrams reach the relay now, as it last said on the control stream (`{"relayVia":…}`, pathRouter.ts):
   * the other leg of a relayed path (`'udp' | 'websocket'`), or `'webrtc'` when carried over TURN-relayed WebRTC.
   * Null until known (older peers never advertise it).
   */
  peerRelayVia?: PeerRelayVia | null;
  /** Underlying direct transport (`'webrtc'` when direct P2P uses WebRTC DataChannel instead of native UDP). */
  directTransport?: 'udp' | 'webrtc';
  /** Present while WebRTC carries traffic (P2P or TURN); null until that carrier has an RTT sample. */
  webrtcRttMs?: number | null;
}

export interface PeerChannelSendGuard {
  /** Checked synchronously right before handing bytes to the underlying native/WASM engine. */
  isAuthorized(): boolean;
  /** Framed replacement bytes (including 4-byte length prefix) if revoked, or null to drop. */
  replacement: Uint8Array | null;
  /** Original wire guard preserved if a partial-write stream reset re-queues a still-authorized item. */
  wireGuard?: import('@cindy/device-link').WsWireGuard;
}

export interface PeerChannelResetItem {
  bytes: Uint8Array;
  guard?: PeerChannelSendGuard;
  resend?: boolean;
  handoffOnClose?: boolean;
}

export interface RosterEntry { id: string; dial: unknown; }
export interface PeerChannel {
  readonly remoteId: string;
  /** Bytes waiting for admission to the bounded core send buffer. */
  readonly bufferedAmount?: number;
  send(bytes: Uint8Array, guard?: PeerChannelSendGuard, resend?: boolean, handoffOnClose?: boolean): void;
  onData(handler: (bytes: Uint8Array, streamId?: number) => void): void;
  onClose(handler: () => void): void;
  /** Fires before closing a channel whose data stream was reset mid-frame due to guard revocation. */
  onStreamReset?(handler: (surviving: PeerChannelResetItem[]) => void): void;
  /** Proactively scrubs revoked guarded frames held before peer capability negotiation, emitting replacements on primary DATA. */
  scrubPendingGuarded?(): void;
  /** `bufferedAmount` went down because the core took queued bytes. Optional: channels without it never call back. */
  onDrain?(handler: () => void): void;
  close(options?: { drain?: boolean }): void;
  /**
   * Agent-Net session lanes on this connection (docs/agent-net-session-plan.md §10.1), or null while the peer has not
   * declared support. Optional: channels without it never carry sessions and stay on Device Link frames.
   */
  sessionWire?(): SessionWire | null;
  /** Declare that this node reads sessions on this connection, with optional features (see CoreChannel.declareSessions). */
  declareSessions?(features?: readonly string[]): void;
  /** The peer declared session support; `sessionWire()` is available from now on. Fires at most once. */
  onSessionCapable?(handler: () => void): void;
  /** Features the peer declared along with session support. */
  sessionFeatures?(): readonly string[];
  /**
   * The channel carries `agent-net-session-v2` body streams (`SessionWire.openBody` / `onBody`): this node declares
   * `AGENT_NET_SESSION_V2` and reads the peer's body streams.
   */
  readonly sessionBodies?: boolean;
  path?(): 'direct' | 'relay' | null;
  /** Live RTT and preference. A passive read leaves standby probing and route observations to the transport. */
  pathMetrics?(mode?: 'passive'): PeerPathMetrics;
  /** Change the local path preference (`auto` / `direct` / `relay`) and sync it with the peer on the control stream. */
  setPathPreference?(preference: PathPreference): void;
  /** The peer's authenticated direct UDP address while `path()` is `'direct'`, so a fast foreground resume can dial it first. */
  directAddress?(): { address: string; port: number } | null;
  /** Fires when `path()` or `directAddress()` changes after the channel was adopted (for instance after hole punching). */
  onPathChange?(handler: (path: 'direct' | 'relay' | null) => void): void;
  /** Called by `AgentNetSocket.adopt()` once this channel wins simultaneous-dial resolution. */
  onAdopted?(): void;
  /** Whether this channel currently sends over the shared Agent-Net relay (false when on direct UDP or WebRTC/TURN). */
  usesSharedRelay?(): boolean;
  stats?(): Record<string, number> | null;
  addressKind?(): 'relay' | 'loopback' | 'private' | 'public' | null;
}
export const MAX_CHANNEL_PENDING_BYTES = 8 * 1024 * 1024;

/** Declared on a connection's control stream by a node whose upper layer reads sessions (see `PeerChannel.declareSessions`). */
export const AGENT_NET_SESSION_V1 = 'agent-net-session-v1';
/**
 * First byte of each session lane stream (session/lanes.ts) and the core priority it runs at. Opened only after the peer
 * declared support: older nodes close the connection on a stream type they do not know. The same on every driver.
 */
export const SESSION_LANE_KINDS = { control: 0x30, normal: 0x31, background: 0x32 } as const;
export const SESSION_LANE_PRIORITY = { control: 'interactive', normal: 'normal', background: 'background' } as const;
export type SessionLaneName = keyof typeof SESSION_LANE_KINDS;
/** Session bytes that may arrive before this side attached its session; beyond it the connection is closed. */
export const MAX_EARLY_SESSION_BYTES = 16 * 1024 * 1024;
/**
 * Declared along with session support by a node that reads body streams (docs/dev-rules/protocol-compatibility/agent-net-session.md
 * 「会话 v2」). Only once the peer declared it does this node open one: older nodes close the connection on a stream type they do not know.
 */
export const AGENT_NET_SESSION_V2 = 'agent-net-session-v2';
/**
 * First byte of a body stream, then the body's key (4 bytes, big-endian), then the message body; the stream ends after it.
 * The core priority is the one of the lane the message's placeholder went on.
 */
export const SESSION_BODY_KIND = 0x33;
export const SESSION_BODY_HEADER_BYTES = 5;
/** What each body event that arrives before the session attached costs in MAX_EARLY_SESSION_BYTES, besides its bytes (an end has none). */
export const EARLY_BODY_EVENT_BYTES = 64;
/** One message body on a stream of its own (session v2, `SessionWire.openBody`). */
export interface SessionBodyWriter {
  write(bytes: Uint8Array): void;
  /** The body is complete: the stream ends after what was written. */
  finish(): void;
  /** Give the body up (its caller cancelled): what the core has not sent goes no further, the stream ends now. */
  abandon(): void;
}

/** The session's three core streams on one connection, independent of the Device Link frame stream. */
export interface SessionWire {
  write(lane: 'control' | 'normal' | 'background', bytes: Uint8Array): void;
  /** Bytes the session wrote that the core has not taken yet, all lanes together. */
  readonly bufferedAmount: number;
  /** Each chunk is handed over to the session, which may keep it until its frame is complete: the wire must not reuse it. */
  onData(handler: (lane: 'control' | 'normal' | 'background', bytes: Uint8Array) => void): void;
  /**
   * Session v2: a stream of its own for one message body, at the core priority of `lane`, starting with `SESSION_BODY_KIND`
   * and `key`. Null when the connection cannot open one (stream limit): the message then goes on its lane as in v1.
   * Only after the peer declared `AGENT_NET_SESSION_V2`.
   */
  openBody?(lane: 'control' | 'normal' | 'background', key: number): SessionBodyWriter | null;
  /** Bytes of a body stream the peer opened (after its kind and key), then `null` once that stream ended. Same rule as `onData`. */
  onBody?(handler: (key: number, bytes: Uint8Array | null) => void): void;
  /** Optional: fires when the underlying channel backlog drains (`PeerChannel.onDrain`). */
  onDrain?(handler: () => void): void;
}
/**
 * `onDrain` fires when the socket backlog falls back to this or below. Same as Device Link's socket low watermark
 * (`SOCKET_DATA_LOW_WATER_BYTES` in packages/device-link/src/client.ts): at or below it, any frame may be written.
 */
export const DRAIN_LOW_WATER_BYTES = 128 * 1024;
/**
 * How datagrams relayed for this computer travel right now: over the relay's UDP port (relayUdp.ts) or its WebSocket,
 * and the last round trip on that path in ms (null until measured). The remote connection page shows both on the relay.
 */
export interface RelayRoute {
  via: 'udp' | 'websocket';
  rttMs: number | null;
  /** On the WebSocket because the relay UDP carried registrations but no data (relayUdp.ts); retried after `cooldownMs`. */
  udpSuspension?: { reason: 'data-silence' | 'request-timeouts' | 'unacked-sends' | 'probe-failed'; cooldownMs: number };
}
/**
 * NAT mapping behavior inferred from STUN answers observed on the same local UDP socket:
 * - `cone`: multiple STUN servers agree on the same external IP and port (EIM / hole-punch friendly).
 * - `symmetric`: same external IP but different external ports per STUN server (EDM / symmetric NAT or proxy).
 * - `multi-egress`: different external IPs across STUN servers (split-tunnel VPN or multi-homed egress).
 * - `single-server`: only one STUN response observed so far; cannot yet distinguish cone vs symmetric.
 * - `unknown`: no STUN response yet.
 */
export type NatMappingKind = 'unknown' | 'single-server' | 'cone' | 'symmetric' | 'multi-egress';
export type PortMapProtocol = 'nat-pmp' | 'upnp';
export interface PortMappingEntry {
  address: string;
  port: number;
  lifetimeSec: number;
  protocol: PortMapProtocol;
}
/** Portable lifecycle controller injected by Node callers (`portMap.ts`) so `nativeTransport.ts` remains RN-compatible. */
export interface PortMapController {
  refresh(internalPort: number): void;
  current(): PortMappingEntry | null;
  close(): Promise<void>;
}
export type DirectConnectBlocker = 'no-peer-candidates' | 'probes-unanswered' | 'auto-prefer-relay' | 'manual-prefer-relay';
/** Non-sensitive connectivity diagnostics summary (contains only enums and counts — never raw IPs, ports, or keys). */
export interface TransportDiagnostics {
  natMapping: NatMappingKind;
  portPreserving: boolean | null;
  stunResponses: number;
  portMapped: PortMapProtocol | null;
  localCandidates: number;
  publicCandidates: number;
}
/** Non-sensitive per-peer reason for remaining on relay (enums, counts, rounded RTT ms — never raw IPs, ports, or keys). */
export interface PeerRelayDiagnostics {
  peer: string;
  reason: DirectConnectBlocker;
  peerPublicCandidates: number;
  peerLocalCandidates: number;
  localPublicCandidates: number;
  localLocalCandidates: number;
  directRttMs?: number | null;
  relayRttMs?: number | null;
}
/** Private addresses: LAN, carrier NAT, ULA, loopback, link-local. */
export function isPrivateCandidateAddress(address: string): boolean {
  if (address.includes(':')) return /^(::1?$|fe[89ab][0-9a-f]:|fc|fd)/i.test(address);
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254);
}
/** Whether an IPv6 literal is routable without a local interface scope (excludes loopback, unspecified, link-local, multicast, zone-scoped). */
export function isUsableIpv6Candidate(address: string): boolean {
  if (!address.includes(':') || address.includes('%')) return false;
  if (address === '::' || address === '::1') return false;
  if (/^(fe[89ab][0-9a-f]:|ff)/i.test(address)) return false;
  return true;
}
/**
 * Candidate probe priority rank:
 * 0 = public IPv4 (STUN/NAT-PMP), 1 = global IPv6, 2 = private IPv4 (LAN/Tailscale), 3 = private IPv6 (ULA).
 * Keeping public IPv4 first and global IPv6 second ensures direct IPv6 is probed in round 1 without starving IPv4.
 */
export function candidatePriorityRank(address: string): number {
  const priv = isPrivateCandidateAddress(address);
  const v6 = address.includes(':');
  if (!priv && !v6) return 0;
  if (!priv && v6) return 1;
  if (priv && !v6) return 2;
  return 3;
}
/**
 * Short non-sensitive peer reference matching workerSocket.ts log formatting (device-link `shortDeviceRef`): eight identifying
 * characters, after a readable prefix such as `dev-dev-` that development computers share (2026-12-03: every development peer
 * logged as `dev-dev-`, so the stay-on-relay lines could not be told apart).
 */
export function shortPeerLogRef(deviceId: string): string {
  const split = deviceId.lastIndexOf('-');
  if (split > 0 && split <= 48) {
    const tail = deviceId.slice(split + 1);
    if (/^[a-f\d]{16,}$/i.test(tail)) return deviceId.slice(0, split + 1) + tail.slice(0, 8);
  }
  return deviceId.slice(0, 8);
}
/**
 * Classifies NAT mapping behavior from STUN responses observed on a single local UDP socket.
 * Multiple identical IP:port answers indicate Endpoint-Independent Mapping (`cone`); same IP with
 * distinct external ports indicates Symmetric NAT / EDM (`symmetric`); distinct external IPs indicate
 * multi-egress split routing (`multi-egress`, e.g., VPN routing one STUN region differently).
 */
export function classifyNatMapping(
  observations: readonly { address: string; port: number }[],
  localPort?: number | null,
  localPortV6?: number | null,
): { natMapping: NatMappingKind; portPreserving: boolean | null } {
  if (!observations.length) return { natMapping: 'unknown', portPreserving: null };
  // Classify IPv4 NAT behavior separately when IPv4 observations exist so dual-stack IPv6 STUN replies
  // never get misclassified as `multi-egress`.
  const v4 = observations.filter((entry) => !entry.address.includes(':'));
  const target = v4.length > 0 ? v4 : observations;
  const expectedLocalPort = v4.length > 0 ? localPort : (localPortV6 ?? localPort);
  const ips = new Set(target.map((entry) => entry.address));
  const ports = new Set(target.map((entry) => entry.port));
  const portPreserving = typeof expectedLocalPort === 'number' && expectedLocalPort > 0
    ? target.every((entry) => entry.port === expectedLocalPort)
    : null;
  if (target.length === 1) return { natMapping: 'single-server', portPreserving };
  if (ips.size > 1) return { natMapping: 'multi-egress', portPreserving };
  if (ports.size > 1) return { natMapping: 'symmetric', portPreserving: false };
  return { natMapping: 'cone', portPreserving };
}
/** Formats non-sensitive diagnostics for `onLog` (strictly enums and counts; never IPs, ports, or keys). */
export function formatTransportDiagnosticsLog(diagnostics: TransportDiagnostics): string {
  return `agent-net nat=${diagnostics.natMapping}`
    + ` portPreserving=${diagnostics.portPreserving === null ? 'unknown' : String(diagnostics.portPreserving)}`
    + ` stun=${diagnostics.stunResponses}`
    + ` portMap=${diagnostics.portMapped ?? 'none'}`
    + ` candidates=public:${diagnostics.publicCandidates},local:${diagnostics.localCandidates}`;
}
export function formatPeerRouteEventLog(peer: string, event: PathRouteEvent): string {
  const action = event.kind === 'auto-switch'
    ? `auto-switch to=${event.to}`
    : `return-to-relay attempt=${event.attempt} offRelayMs=${Math.round(event.offRelayMs)}`;
  const parts = [`agent-net peer ${shortPeerLogRef(peer)} ${action}`];
  if (event.directRttMs !== null && Number.isFinite(event.directRttMs)) {
    parts.push(`directRtt=${Math.round(event.directRttMs)}ms`);
  }
  if (event.relayRttMs !== null && Number.isFinite(event.relayRttMs)) {
    parts.push(`relayRtt=${Math.round(event.relayRttMs)}ms`);
  }
  return parts.join(' ');
}
/** Formats non-sensitive per-peer stay-on-relay diagnostics for `onLog` (never IPs, ports, or keys). */
export function formatPeerRelayDiagnosticsLog(info: PeerRelayDiagnostics): string {
  const parts = [
    `agent-net peer ${shortPeerLogRef(info.peer)} staying on relay`,
    `(reason=${info.reason}`,
  ];
  if (typeof info.directRttMs === 'number' && Number.isFinite(info.directRttMs)) {
    parts.push(`directRtt=${Math.round(info.directRttMs)}ms`);
  }
  if (typeof info.relayRttMs === 'number' && Number.isFinite(info.relayRttMs)) {
    parts.push(`relayRtt=${Math.round(info.relayRttMs)}ms`);
  }
  parts.push(`peerCandidates=public:${info.peerPublicCandidates},local:${info.peerLocalCandidates}`);
  parts.push(`localCandidates=public:${info.localPublicCandidates},local:${info.localLocalCandidates})`);
  return parts.join(' ');
}
export interface NetworkChangeOptions {
  /** A recovery hint or relay reconnect does not by itself prove that the local network changed. */
  resetWebRtcBackoff?: boolean;
}
export interface Transport {
  readonly id: string;
  readonly dial: unknown;
  connect(entry: RosterEntry): Promise<PeerChannel>;
  close(): Promise<void>;
  /** This computer changed networks: connections send from the new address now (the peer follows) and candidates are gathered again. */
  networkChanged?(options?: NetworkChangeOptions): void;
  /** Updates the STUN server list (e.g. when a peer official region's STUN resolves asynchronously) and queries any newly added servers. */
  setStunServers?(servers: readonly string[]): void;
  /** Session requests to a relayed peer timed out; relay UDP may carry registrations but no data (relayUdp.ts noteStall). */
  relayStalled?(): void;
  /** The roster or the peer rule changed: a transport that mirrors the admitted peers elsewhere (the phone's engine) does it now. */
  admissionChanged?(): void;
  /**
   * See RelayRoute; null without a relay. Only the UDP round trip is known here (`rttMs` is null for the WebSocket):
   * the WebSocket itself is opened and pinged by the host (workerSocket.ts).
   */
  relayRoute?(): RelayRoute | null;
  /** Current non-sensitive NAT/candidate diagnostics summary for troubleshooting direct-connect failures. */
  diagnostics?(): TransportDiagnostics;
}
/** Why the transport rebound its local UDP socket to a fresh ephemeral port. */
export type UdpRebindReason = 'network-changed' | 'send-errors' | 'udp-blackhole';
export interface TransportOptions {
  admit(remoteId: string): boolean;
  onIncoming(channel: PeerChannel): void;
  relay?: { uplink: Pick<AgentNetUplink, 'kind' | 'send' | 'onDatagram' | 'close'>; deviceId: string;
    /** The current relay session's UDP credentials; changes when the relay WebSocket reconnects. */
    udpCredentials?(): { session: Uint8Array; key: Uint8Array; probe?: boolean } | null };
  /** The relay's UDP address (`host:port`, the same port as its STUN). With credentials, relayed datagrams use UDP. */
  relayUdpServer?: string;
  relayIdOf?(remoteId: string): string | undefined;
  /** Root-verified, currently authorized keys; native hosts mirror these before polling IO. */
  admittedPeers?(): { id: string; relayId: string }[];
  /** Invalidates remembered handshake refusals when a verified roster/grant changes. */
  admissionVersion?(): number;
  /** Fired after the local UDP socket is rebound to a new port so discovery beacons and diagnostics stay in sync. */
  onLocalPortChanged?(port: number, reason: UdpRebindReason): void;
  /** Minimum interval between explicit network-change UDP rebinds (ms); only tests shorten it. */
  udpRebindCooldownMs?: number;
  /** How long direct collapse / unacked relay UDP must persist without UDP replies before rebinding (ms); only tests shorten it. */
  udpBlackholeTimeoutMs?: number;
  udp?: boolean;
  reprobeMs?: number;
  bindAddress?: string;
  /** Optional fixed local UDP listening port (`1..65535`). Falls back to ephemeral port `0` if busy (`EADDRINUSE` / `EACCES`) or unset. */
  bindPort?: number;
  stunServers?: string[];
  publicCandidatesOnly?: boolean;
  identity?: KeyObject;
  module?: WebAssembly.Module;
  tap?(datagram: Uint8Array, via: 'udp' | 'relay'): void;
  udpTraffic?: BigUint64Array;
  /**
   * The native engine's transport (Desktop): turn a `host:port` for STUN or relay UDP into the address to use, before the
   * engine resolves it itself. The Desktop avoids proxies' Fake-IP answers this way (stun.ts `resolveUdpHost`), as the WASM
   * transport does on its own; the phones pass none and the engine resolves names as before.
   */
  resolveUdpServer?(server: string): Promise<string>;
  /** Optional plain-text transport lifecycle/fallback logger (no addresses, keys or payloads). */
  onLog?(level: 'info' | 'warn', message: string): void;
  /**
   * Best-effort NAT-PMP / UPnP router port mapping for the local UDP socket (defaults to enabled on Node when UDP is on
   * and `publicCandidatesOnly` is not forced). Set `false` in tests or restricted environments.
   */
  portMapping?: boolean;
  /** Optional custom port-mapping controller factory (used by `socket.ts` for NativeTransport and unit tests). */
  createPortMap?(onMapped: (mapping: PortMappingEntry | null) => void): PortMapController;
  /** Optional WebRTC DataChannel datagram overlay runtime (`webrtc-datagram-v1`). */
  webrtcRuntime?: AgentNetRtcRuntime;
  /** Role for WebRTC overlay negotiation: browsers initiate, desktop responds. Default `'responder'`. */
  webrtcRole?: 'initiator' | 'responder';
}
/** Early stream events are bounded by the core's receive credit; do not lose them during admission. */
export class ChannelEvents {
  private dataHandler: ((bytes: Uint8Array, streamId?: number) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  private readonly early: Array<[Uint8Array, number | undefined]> = [];
  private closedEarly = false;
  closed = false;
  onData(handler: (bytes: Uint8Array, streamId?: number) => void): void {
    this.dataHandler = handler;
    for (const [bytes, streamId] of this.early.splice(0)) handler(bytes, streamId);
  }
  onClose(handler: () => void): void {
    this.closeHandler = handler;
    if (this.closedEarly) handler();
  }
  data(bytes: Uint8Array, streamId?: number): void {
    if (this.dataHandler) this.dataHandler(bytes, streamId);
    else this.early.push([bytes, streamId]);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.closeHandler) this.closeHandler();
    else this.closedEarly = true;
  }
}
