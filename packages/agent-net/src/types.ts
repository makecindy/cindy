import type { KeyObject } from 'node:crypto';
import type { AgentNetUplink } from '@cindy/agent-net-relay/client';
import type { PathRouteEvent } from './pathRouter.js';
import type { AgentNetRtcRetryMemory, AgentNetRtcRuntime } from './webrtcOverlay.js';
export type PathPreference = 'auto' | 'direct' | 'relay';
export type PeerRelayVia = RelayRoute['via'] | 'webrtc';

export interface PeerPathMetrics {
  directRttMs: number | null;
  relayRttMs: number | null;
  preference: PathPreference;
  peerRelayVia?: PeerRelayVia | null;
  directTransport?: 'udp' | 'webrtc';
  webrtcRttMs?: number | null;
}

export interface PeerChannelSendGuard {
  isAuthorized(): boolean;
  replacement: Uint8Array | null;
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
  readonly bufferedAmount?: number;
  send(bytes: Uint8Array, guard?: PeerChannelSendGuard, resend?: boolean, handoffOnClose?: boolean): void;
  onData(handler: (bytes: Uint8Array, streamId?: number) => void): void;
  onClose(handler: () => void): void;
  onStreamReset?(handler: (surviving: PeerChannelResetItem[]) => void): void;
  scrubPendingGuarded?(): void;
  onDrain?(handler: () => void): void;
  close(options?: { drain?: boolean }): void;
  sessionWire?(): SessionWire | null;
  declareSessions?(features?: readonly string[]): void;
  onSessionCapable?(handler: () => void): void;
  sessionFeatures?(): readonly string[];
  readonly sessionBodies?: boolean;
  path?(): 'direct' | 'relay' | null;
  pathMetrics?(mode?: 'passive'): PeerPathMetrics;
  setPathPreference?(preference: PathPreference, retryWebRtc?: boolean): void;
  directStalled?(): void;
  directAddress?(): { address: string; port: number } | null;
  onPathChange?(handler: (path: 'direct' | 'relay' | null) => void): void;
  onAdopted?(): void;
  usesSharedRelay?(): boolean;
  stats?(): Record<string, number> | null;
  addressKind?(): 'relay' | 'loopback' | 'private' | 'public' | null;
}
export const MAX_CHANNEL_PENDING_BYTES = 8 * 1024 * 1024;

export const AGENT_NET_SESSION_V1 = 'agent-net-session-v1';
export const SESSION_LANE_KINDS = { control: 0x30, normal: 0x31, background: 0x32 } as const;
export const SESSION_LANE_PRIORITY = { control: 'interactive', normal: 'normal', background: 'background' } as const;
export type SessionLaneName = keyof typeof SESSION_LANE_KINDS;
export const MAX_EARLY_SESSION_BYTES = 16 * 1024 * 1024;
export const AGENT_NET_SESSION_V2 = 'agent-net-session-v2';
export const SESSION_BODY_KIND = 0x33;
export const SESSION_BODY_HEADER_BYTES = 5;
export const EARLY_BODY_EVENT_BYTES = 64;
export interface SessionBodyWriter {
  write(bytes: Uint8Array): void;
  finish(): void;
  abandon(): void;
}

export interface SessionWire {
  write(lane: 'control' | 'normal' | 'background', bytes: Uint8Array): void;
  readonly bufferedAmount: number;
  onData(handler: (lane: 'control' | 'normal' | 'background', bytes: Uint8Array) => void): void;
  openBody?(lane: 'control' | 'normal' | 'background', key: number): SessionBodyWriter | null;
  onBody?(handler: (key: number, bytes: Uint8Array | null) => void): void;
  onDrain?(handler: () => void): void;
}
export const DRAIN_LOW_WATER_BYTES = 128 * 1024;
export const DEFAULT_DIAL_TIMEOUT_MS = 3_000;
export const MAX_DIAL_TIMEOUT_MS = 30_000;
export function dialTimeoutMs(requested: unknown): number {
  return typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? Math.min(MAX_DIAL_TIMEOUT_MS, Math.max(100, Math.round(requested)))
    : DEFAULT_DIAL_TIMEOUT_MS;
}
export interface RelayRoute {
  via: 'udp' | 'websocket';
  rttMs: number | null;
  udpSuspension?: { reason: 'data-silence' | 'request-timeouts' | 'unacked-sends' | 'probe-failed'; cooldownMs: number };
}
export type NatMappingKind = 'unknown' | 'single-server' | 'cone' | 'symmetric' | 'multi-egress';
export type PortMapProtocol = 'nat-pmp' | 'upnp';
export interface PortMappingEntry {
  address: string;
  port: number;
  lifetimeSec: number;
  protocol: PortMapProtocol;
}
export interface PortMapController {
  refresh(internalPort: number): void;
  current(): PortMappingEntry | null;
  close(): Promise<void>;
}
export type DirectConnectBlocker = 'no-peer-candidates' | 'probes-unanswered' | 'auto-prefer-relay' | 'manual-prefer-relay';
export interface TransportDiagnostics {
  natMapping: NatMappingKind;
  portPreserving: boolean | null;
  stunResponses: number;
  portMapped: PortMapProtocol | null;
  localCandidates: number;
  publicCandidates: number;
}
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
export function isPrivateCandidateAddress(address: string): boolean {
  if (address.includes(':')) return /^(::1?$|fe[89ab][0-9a-f]:|fc|fd)/i.test(address);
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254);
}
export function isUsableIpv6Candidate(address: string): boolean {
  if (!address.includes(':') || address.includes('%')) return false;
  if (address === '::' || address === '::1') return false;
  if (/^(fe[89ab][0-9a-f]:|ff)/i.test(address)) return false;
  return true;
}
const EXPLICIT_VPN_ADDRESS = /^(100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i;
const EXPLICIT_VPN_INTERFACE = /^(tailscale|wg|wireguard|zerotier|zt|wt\d+|vpn)/i;
const GENERIC_TUNNEL_INTERFACE = /^(utun|tun|tap)/i;
const VIRTUAL_BRIDGE_INTERFACE = /^(docker|br-|br\d|veth|vboxnet|vmnet|virbr|bridge|vEthernet)/i;
export function isVpnInterfaceName(interfaceName: string): boolean {
  return EXPLICIT_VPN_INTERFACE.test(interfaceName) || GENERIC_TUNNEL_INTERFACE.test(interfaceName);
}
export function isVirtualBridgeInterfaceName(interfaceName: string): boolean {
  return VIRTUAL_BRIDGE_INTERFACE.test(interfaceName);
}
export function isVpnCandidate(address: string, interfaceName = ''): boolean {
  return EXPLICIT_VPN_ADDRESS.test(address) || isVpnInterfaceName(interfaceName);
}
export function candidatePriorityRank(address: string, interfaceName = ''): number {
  if (EXPLICIT_VPN_ADDRESS.test(address) || EXPLICIT_VPN_INTERFACE.test(interfaceName)) return -2;
  if (GENERIC_TUNNEL_INTERFACE.test(interfaceName)) return -1;
  const priv = isPrivateCandidateAddress(address);
  const v6 = address.includes(':');
  if (priv && isVirtualBridgeInterfaceName(interfaceName)) return 4;
  if (!priv && !v6) return 0;
  if (!priv && v6) return 1;
  if (priv && !v6) return 2;
  return 3;
}
export function shortPeerLogRef(deviceId: string): string {
  const split = deviceId.lastIndexOf('-');
  if (split > 0 && split <= 48) {
    const tail = deviceId.slice(split + 1);
    if (/^[a-f\d]{16,}$/i.test(tail)) return deviceId.slice(0, split + 1) + tail.slice(0, 8);
  }
  return deviceId.slice(0, 8);
}
export function classifyNatMapping(
  observations: readonly { address: string; port: number }[],
  localPort?: number | null,
  localPortV6?: number | null,
): { natMapping: NatMappingKind; portPreserving: boolean | null } {
  if (!observations.length) return { natMapping: 'unknown', portPreserving: null };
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
export interface NetworkChangedOptions {
  resetWebRtcBackoff?: boolean;
}
export interface Transport {
  readonly id: string;
  readonly dial: unknown;
  connect(entry: RosterEntry): Promise<PeerChannel>;
  close(): Promise<void>;
  networkChanged?(options?: NetworkChangedOptions): void;
  refreshLocalCandidates?(): void;
  setStunServers?(servers: readonly string[]): void;
  relayStalled?(peerId?: string): void;
  admissionChanged?(): void;
  relayRoute?(): RelayRoute | null;
  relayUdpRttMs?(): number | null;
  diagnostics?(): TransportDiagnostics;
}
export type UdpRebindReason = 'network-changed' | 'send-errors' | 'udp-blackhole';
export interface TransportOptions {
  admit(remoteId: string): boolean;
  onIncoming(channel: PeerChannel): void;
  relay?: { uplink: Pick<AgentNetUplink, 'kind' | 'send' | 'onDatagram' | 'close'>; deviceId: string; isAvailable?(peerDeviceId: string): boolean;
    guest?: { hostDeviceId: string; canSend(deviceId: string): boolean };
    udpCredentials?(): { session: Uint8Array; key: Uint8Array; probe?: boolean } | null };
  relayUdpServer?: string;
  relayIdOf?(remoteId: string): string | undefined;
  admittedPeers?(): { id: string; relayId: string }[];
  admissionVersion?(): number;
  onFatal?(): void;
  onLocalPortChanged?(port: number, reason: UdpRebindReason): void;
  udpRebindCooldownMs?: number;
  udpBlackholeTimeoutMs?: number;
  udp?: boolean;
  reprobeMs?: number;
  bindAddress?: string;
  bindPort?: number;
  stunServers?: string[];
  publicCandidatesOnly?: boolean;
  hasRoute?: (address: string) => boolean;
  routes?: readonly string[];
  identity?: KeyObject;
  module?: WebAssembly.Module;
  tap?(datagram: Uint8Array, via: 'udp' | 'relay'): void;
  udpTraffic?: BigUint64Array;
  resolveUdpServer?(server: string): Promise<string>;
  resolveUdpServerCandidates?(server: string): Promise<readonly string[]>;
  onLog?(level: 'info' | 'warn', message: string): void;
  portMapping?: boolean;
  createPortMap?(onMapped: (mapping: PortMappingEntry | null) => void): PortMapController;
  webrtcRuntime?: AgentNetRtcRuntime;
  webrtcRole?: 'initiator' | 'responder';
  webrtcRetryMemory?: AgentNetRtcRetryMemory;
}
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
