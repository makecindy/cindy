import { SocketEvents } from './socketEvents.js';
import { concatBytes, decodeUtf8, keyHex, toBase64Url, utf8 } from './portableBytes.js';
import type { PeerDialReport, PeerRule, PortableSocketOptions, SocketClient, SocketDiscovery, SocketUplink, UplinkOptions } from './socketPorts.js';
import {
  CONTROL_KINDS, MAX_FRAME_BYTES, PROTOCOL_VERSION, ROUTED_KINDS, SERVER_CAPABILITY_NOTIFY,
  SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_SHARE_RELAY_CAPABILITY,
  type Envelope, type HelloPayload, type PresenceSnapshot,
} from '@cindy/device-link-protocol';
import { byteLength, computeDuplicateIdentityCooldownMs, LINK_OPEN_LOST, PEER_UNREACHABLE, type WsLike, type WsWireGuard } from '@cindy/device-link';
import { CERT_LIFETIME_MS, delegationEndpointCertificate, delegationVisibleTo, type Delegation, type DeviceView } from '@cindy/agent-net-protocol';
import { frameMatchesDelegation, scopedFrame, delegatedPeerKey, delegatedPeerTarget, type ScopedPeerTarget } from './scopedRoutes.js';
import { LONGEST_LADDER_TIMEOUT_MS, peerRecoveryWindowMs, relayDialBudget, type RelayDialBudget } from './relayDialBudget.js';
import { AGENT_NET_SESSION_V2, DEFAULT_DIAL_TIMEOUT_MS, DRAIN_LOW_WATER_BYTES, MAX_CHANNEL_PENDING_BYTES, type NetworkChangedOptions, type PathPreference, type PeerChannel, type PeerChannelSendGuard, type RelayRoute, type RosterEntry, type SessionWire, type Transport } from './types.js';
import { SessionPeer, type SessionConfig, type SessionRole } from './session/peer.js';
export type { SessionHandlers } from './session/peer.js';

interface Peer { deviceId: string; key: string; channel: PeerChannel; outbound: boolean; since: number; connection: number; info?: PresenceSnapshot;
  confirmedLinkOpen?: boolean; lastControllerDataAt?: number; openAnsweredElsewhere?: boolean; relayOffline?: boolean; declinedRedialAt?: number;
  controllerWait?: { start: number; generation: number }; presenceWait?: ReturnType<typeof setTimeout>; presenceFrames?: boolean; }

const REDIAL_TAKEOVER_MS = 10_000;
const REDIAL_FIRST_MS = 1_000;
const REDIAL_MAX_MS = 30_000;
const RELAY_STABLE_MS = 10_000;
const RELAY_SWITCH_SPACING_MS = 1_000;
const RELAY_SWITCH_RETRY_MS = 1_000;
const RELAY_SWITCH_GRACE_MS = 1_000;
const MAX_WRITTEN_REQUESTS = 10_000;
const RESTART_JITTER_MS = 250;
const LATE_DIAL_MS = 1_000;
const EARLY_DATAGRAMS = 32;
const EXECUTOR_TRANSIT_MS = 1_500;
const REMEMBERED_CANDIDATE_DIAL_MS = 350;
const INITIAL_ONLINE_DIAL_RETRY_FAILURES = 2;
const SLOW_DIAL_MS = 5_000;
const SESSION_PRESENCE_FEATURE = 'presence-v1';
const PRESENCE_DECLARATION_WAIT_MS = 1500;
const NOTIFY_QUEUE_LIMIT = 32;

function peerRuleOf(rule: PeerRule): { allowed: Set<string> | null; refused: Set<string> } {
  const ids = (list: readonly unknown[]) => new Set(list.filter((id): id is string => typeof id === 'string'));
  return { allowed: Array.isArray(rule.allowed) ? ids(rule.allowed) : null, refused: Array.isArray(rule.refused) ? ids(rule.refused) : new Set() };
}

function dialFailureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z][A-Z0-9_]{2,80}$/.test(message)) return message;
  if (message === 'handshake timed out') return 'HANDSHAKE_TIMEOUT';
  if (message === 'connection closed') return 'CONNECTION_CLOSED';
  return 'DIAL_FAILED';
}

function unrefTimer(timer: number | { unref?: () => void }): void {
  if (typeof timer !== 'number') timer.unref?.();
}

class Frames {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private expected: number | null = null;
  push(input: Uint8Array, consume: (frame: Envelope) => void): void {
    this.chunks.push(input.slice()); this.bytes += input.length;
    for (;;) {
      if (this.expected === null) {
        if (this.bytes < 4) return;
        const header = this.take(4);
        this.expected = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, false);
        if (this.expected < 1 || this.expected > MAX_FRAME_BYTES) throw new Error('INVALID_FRAME_LENGTH');
      }
      if (this.bytes < this.expected) return;
      const value: unknown = JSON.parse(decodeUtf8(this.take(this.expected)));
      this.expected = null;
      if (!value || typeof value !== 'object' || (value as Envelope).v !== PROTOCOL_VERSION || typeof (value as Envelope).kind !== 'string') throw new Error('INVALID_FRAME');
      consume(value as Envelope);
    }
  }
  private take(size: number): Uint8Array {
    this.bytes -= size;
    const first = this.chunks[0];
    if (first.length >= size) {
      if (first.length === size) this.chunks.shift(); else this.chunks[0] = first.subarray(size);
      return first.subarray(0, size);
    }
    const merged = concatBytes(this.chunks);
    this.chunks = merged.length === size ? [] : [merged.subarray(size)];
    return merged.subarray(0, size);
  }
}

export function isWsWireGuardAuthorized(guard: WsWireGuard): boolean {
  if (guard.isAuthorized && !guard.isAuthorized()) return false;
  if (guard.epochs) {
    for (const check of guard.epochs) {
      if (Atomics.load(new Int32Array(check.buffer), 0) !== check.expected) return false;
    }
  }
  return true;
}

function createChannelSendGuard(guard: WsWireGuard, replacement: Uint8Array | null): PeerChannelSendGuard {
  const epochViews = guard.epochs?.map((check) => ({ view: new Int32Array(check.buffer), expected: check.expected }));
  const syncCheck = guard.isAuthorized;
  return {
    isAuthorized() {
      if (syncCheck && !syncCheck()) return false;
      if (epochViews) {
        for (const check of epochViews) {
          if (Atomics.load(check.view, 0) !== check.expected) return false;
        }
      }
      return true;
    },
    replacement,
    wireGuard: guard,
  };
}

export class AgentNetSocket extends SocketEvents implements WsLike {
  private transport!: Transport;
  private uplink: SocketUplink | null = null;
  private receiveDatagram: ((id: string, data: Uint8Array) => void) | null = null;
  private early: { id: string; data: Uint8Array }[] | null = [];
  private roster = new Map<string, DeviceView>();
  private peerRule: { allowed: Set<string> | null; refused: Set<string> } = { allowed: null, refused: new Set() };
  private delegations = new Map<string, Delegation>();
  private ownDelegation: Delegation | null = null;
  private knownV2 = new Set<string>();
  private peers = new Map<string, Peer>();
  private drainingChannels = new Map<PeerChannel, ReturnType<typeof setTimeout>>();
  private openTimer?: ReturnType<typeof setTimeout>;
  private dialing = new Map<string, Promise<void>>();
  private readonly redials = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly redialSteps = new Map<string, number>();
  private readonly pendingRedialAttempts = new Map<string, number>();
  private readonly pendingRecoveryPeers = new Set<string>();
  private readonly initialDialFailures = new Map<string, number>();
  private readonly pendingInitialRetryPeers = new Set<string>();
  private readonly announcedPresence = new Map<string, boolean>();
  private readonly dialFailures = new Map<string, number>();
  private readonly longDials = new Map<string, () => void>();
  private readonly slowDials = new Set<string>();
  private lastRelayConnectMs: number | null = null;
  private pending = new Map<string, { frame: Envelope; bytes: number; resend?: boolean; wireGuard?: WsWireGuard; handoffOnClose?: boolean }[]>();
  private pendingBytes = 0;
  private writtenRequests = new Set<string>();
  private sentRequests = new Map<string, { peer: string; at: number; dst?: string; sharedTask?: Envelope['sharedTask']; providerShare?: Envelope['providerShare']; deviceShare?: Envelope['deviceShare'] }>();
  private controllerRedial?: (deviceId: string) => (() => void) | undefined;
  private lastControllerProbe = -Infinity;
  private openCheck?: { peer: Peer; timer: ReturnType<typeof setTimeout> };
  private lastLinkOpens = new Map<string, { id: string; via?: number }>();
  private connections = 0;
  private closed = false;
  private recoveryCheck?: ReturnType<typeof setTimeout>;
  private hadConnectedPeer = false;
  private ready = false;
  private arriving = true;
  private localHello: HelloPayload | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private retryMs = 500;
  private relayConnectAttempts = 0;
  private duplicateIdentityCooldown = false;
  private replacementStreak = 0;
  private replacedReconnectUntil = 0;
  private rosterValidUntil = 0;
  private lan: SocketDiscovery | null = null;
  private lanCandidates = new Map<string, { address: string; port: number }>();
  private readonly rememberedCandidates = new Set<string>();
  private readonly peerPathPreferences = new Map<string, PathPreference>();
  private openingRelay: Promise<void> | null = null;
  private connectingRelay: Promise<void> | null = null;
  private readonly uplinkOptions: UplinkOptions = {
    instance: toBase64Url(Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))),
  };
  private switching: { from: SocketUplink; settled: Promise<void> } | null = null;
  private switchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly retiredUplinks = new Map<SocketUplink, ReturnType<typeof setTimeout>>();
  private directoryRevision = 0;
  private executorExpiry?: ReturnType<typeof setTimeout>;
  private directoryRefresh: ReturnType<typeof setInterval> | undefined;
  private refreshingDirectory = false;
  private notificationAbort = new AbortController();
  private notifying = false;
  private notifyQueue: Envelope[] = [];
  protected constructor(private readonly options: PortableSocketOptions) { super(); }

  static async openWithBindings(options: PortableSocketOptions): Promise<AgentNetSocket> {
    const socket = new this(options);
    socket.rosterValidUntil = options.directoryExpiresAt ?? 0;
    if (options.peerRule) socket.peerRule = peerRuleOf(options.peerRule);
    if (options.initialPeerPathPreferences) {
      for (const [id, pref] of Object.entries(options.initialPeerPathPreferences)) {
        if (pref === 'direct' || pref === 'relay') socket.peerPathPreferences.set(id, pref);
      }
    }
    socket.updateDirectory((options.cachedDirectory ?? []).map(view => ({ ...view, online: false })), false);
    for (const [id, address] of options.initialCandidates ?? []) {
      if (socket.authorized(id)) {
        socket.lanCandidates.set(id, address);
        socket.rememberedCandidates.add(id);
      }
    }
    let relayError: unknown;
    let relayDone: Promise<void> | null = null;
    if (!options.deferRelay || socket.roster.size === 0) {
      try { await socket.connectRelay(); }
      catch (error) {
        if (socket.closed || socket.roster.size === 0) { socket.close(); throw error; }
        socket.scheduleReconnect();
      }
    } else {
      let finishOpeningRelay!: () => void;
      socket.openingRelay = new Promise<void>(resolve => { finishOpeningRelay = resolve; });
      relayDone = socket.connectRelay().then(() => {
        socket.openingRelay = null;
        finishOpeningRelay();
      }, error => {
        relayError = error;
        socket.openingRelay = null;
        finishOpeningRelay();
        if (socket.ready && !socket.closed) {
          for (const [id, view] of socket.roster) {
            if (id !== socket.deviceId && !socket.peers.has(id) && !socket.dialing.has(id)
              && !socket.lanCandidates.has(id) && !(view.online && socket.memberAccepted(id))) {
              socket.presence(id, false);
            }
          }
        }
        if (!socket.closed && socket.roster.size > 0) socket.scheduleReconnect();
      });
    }
    try {
      socket.transport = await options.bindings.createTransport({
        relay: { deviceId: options.client.identity.deviceId, isAvailable: id => socket.uplink !== null && socket.listedOnline(id), uplink: {
          kind: 'agent-net', send: (id, data) => { if (socket.canSendDatagram(id)) socket.uplink?.send(id, data); },
          onDatagram: (receive) => { socket.receiveDatagram = receive; }, close: () => undefined,
        }, udpCredentials: () => socket.uplink?.udp ?? null,
          guest: options.client.delegation?.kind === 'provider-share'
            ? { hostDeviceId: options.client.delegation.hostDeviceId, canSend: id => socket.canSendDatagram(id) } : undefined },
        admit: (key) => socket.deviceForKey(key) !== undefined,
        admissionVersion: () => socket.directoryRevision,
        relayIdOf: (key) => socket.deviceForKey(key),
        admittedPeers: () => socket.peerIds().filter(id => socket.authorized(id))
          .map(id => ({ id: socket.transportKeyHex(id)!, relayId: id })),
        onLocalPortChanged: (port, reason) => {
          const currentDial = socket.transport?.dial as { udp?: { address: string; port: number } } | undefined;
          if (currentDial?.udp) currentDial.udp = { ...currentDial.udp, port };
          socket.lan?.updatePort?.(port);
          options.onUdpRebound?.(reason);
        },
        onFatal: () => socket.close(1006),
        onIncoming: (channel) => socket.adopt(channel, false),
      });
      if (socket.closed) {
        await socket.transport.close();
        await relayDone;
        throw relayError ?? new Error('AGENT_NET_SOCKET_CLOSED');
      }
      socket.uplink?.onDatagram((id, data) => socket.receive(id, data));
      const early = socket.early ?? []; socket.early = null;
      for (const { id, data } of early) socket.receiveDatagram?.(id, data);
      const dial = socket.transport.dial as { udp?: { port: number } };
      if (options.bindings.createDiscovery && options.lanDiscovery !== false && dial.udp && !options.client.delegation) {
        socket.lan = options.bindings.createDiscovery({ networkId: options.client.certificate.networkId, port: dial.udp.port,
          peers: () => socket.discoveryPeers(),
          certificateFor: (id) => socket.authorized(id) ? socket.roster.get(id)?.certificate : undefined,
          onCandidate(id, address) {
            if (!socket.authorized(id)) return;
            socket.rememberedCandidates.delete(id);
            socket.lanCandidates.set(id, address);
            options.onDirectAddress?.(id, address);
            if (socket.ready && !socket.peers.has(id)) void socket.dial(id).catch(() => undefined);
          },
        });
        socket.lan.start();
      }
      if (relayDone) {
        for (const id of socket.lanCandidates.keys()) {
          if (!socket.peers.has(id)) void socket.dial(id).catch(() => {
            if (!socket.openingRelay && !socket.peers.has(id) && !socket.roster.get(id)?.online) socket.presence(id, false);
          });
        }
      }
      socket.directoryRefresh = setInterval(() => { void socket.refreshDirectory().catch(() => undefined); }, 6 * 60 * 60_000);
      unrefTimer(socket.directoryRefresh);
      socket.openTimer = setTimeout(() => { if (!socket.closed) socket.emit('open'); }, 0);
      return socket;
    } catch (error) { socket.close(); throw error; }
  }
  get bufferedAmount(): number {
    let bytes = this.pendingBytes;
    for (const peer of this.peers.values()) bytes += peer.channel.bufferedAmount ?? 0;
    return bytes;
  }
  onDrain(listener: () => void): void { this.on('drain', listener); }
  private drainArmed = false;
  private sessionConfig: SessionConfig | null = null;
  private readonly sessions = new Map<string, { peer: Peer; session: SessionPeer; deviceId: string }>();
  private readonly sessionKeys = new Map<string, string>();
  useSessions(config: SessionConfig): void {
    this.sessionConfig = config;
    for (const [deviceId, peer] of this.peers) this.attachSession(deviceId, peer);
  }
  session(key: string): SessionPeer | null { return this.sessions.get(key)?.session ?? null; }
  sessionDevice(key: string): string | null { return this.sessions.get(key)?.deviceId ?? null; }
  onSession(listener: (key: string, session: SessionPeer, deviceId: string) => void): void { this.on('session', listener); }
  async connectSession(key: string): Promise<boolean> {
    if (this.closed || !this.sessionConfig) return false;
    if (!this.options.client.delegation && this.roster.has(key) && this.sessionScope(key)
      && !this.peers.has(key) && !this.dialing.has(key) && !this.lanCandidates.has(key)) {
      if (!this.uplink && this.reconnect) this.reconnectRelayNow(false);
      const pendingRelay = this.openingRelay ?? this.connectingRelay;
      if (pendingRelay && (!this.uplink || this.roster.get(key)!.online !== true)) {
        await pendingRelay;
        if (this.closed || !this.sessionConfig) return false;
      }
    }
    const deviceId = this.sessions.get(key)?.deviceId
      ?? (this.options.client.delegation ? this.scopedPeerTarget(key)?.relayId
        : this.roster.has(key) && this.sessionScope(key)
          && (this.peers.has(key) || this.dialing.has(key) || this.lanCandidates.has(key) || this.roster.get(key)!.online === true) ? key : undefined);
    if (!deviceId) return false;
    if (!this.peers.has(deviceId)) {
      try { await this.dial(deviceId); } catch { return this.peers.has(deviceId); }
    }
    return this.peers.has(deviceId);
  }
  private sessionScope(deviceId: string): { key: string; role: SessionRole } | null {
    if (this.options.client.delegation) {
      const own = this.ownDelegation;
      const key = own?.scope && delegationEndpointCertificate(own, deviceId) ? delegatedPeerKey(own, 'host', deviceId) : null;
      return key ? { key, role: 'call' } : null;
    }
    const delegation = this.delegations.get(deviceId);
    if (delegation) {
      const key = delegatedPeerKey(delegation, 'guest', delegation.guestDeviceId);
      return key ? { key, role: 'serve' } : null;
    }
    if (deviceId.startsWith('guest:') || this.sessionConfig?.delegatedOnly) return null;
    return { key: deviceId, role: 'both' };
  }
  private attachSession(deviceId: string, peer: Peer): void {
    const scope = this.sessionConfig ? this.sessionScope(deviceId) : null;
    if (!scope) return;
    peer.channel.declareSessions?.([...(scope.role === 'both' ? [SESSION_PRESENCE_FEATURE] : []), ...(peer.channel.sessionBodies ? [AGENT_NET_SESSION_V2] : [])]);
    peer.channel.onSessionCapable?.(() => {
      const config = this.sessionConfig, wire = peer.channel.sessionWire?.();
      if (!config || !wire || this.closed || this.peers.get(deviceId) !== peer || this.sessions.has(scope.key)
        || this.sessionScope(deviceId)?.key !== scope.key) return;
      const handlers = config.handlers(scope.key);
      let session: SessionPeer;
      const current = () => this.authorized(deviceId) && this.peers.get(deviceId) === peer && this.sessionScope(deviceId)?.key === scope.key;
      const guard = <A extends unknown[]>(handler: ((...args: A) => void | Promise<void>) | undefined) => handler && ((...args: A) => {
        if (!current()) { session.dispose('UNAUTHORIZED'); return; }
        return handler(...args);
      });
      const unauthorized = () => { queueMicrotask(() => session.dispose('UNAUTHORIZED')); return new Error('UNAUTHORIZED'); };
      const checked: SessionWire = {
        write: (lane, bytes) => {
          if (!current()) throw unauthorized();
          wire.write(lane, bytes);
        },
        get bufferedAmount() { return wire.bufferedAmount; },
        onData: (handler) => wire.onData((lane, bytes) => {
          if (bytes.length) this.notePeerReceived(peer);
          handler(lane, bytes);
        }),
        ...(wire.openBody ? {
          openBody: (lane: Parameters<NonNullable<SessionWire['openBody']>>[0], key: number) => {
            if (!current()) throw unauthorized();
            const body = wire.openBody!(lane, key);
            return body && {
              write: (bytes: Uint8Array) => { if (!current()) throw unauthorized(); body.write(bytes); },
              finish: () => body.finish(),
              abandon: () => body.abandon(),
            };
          },
        } : {}),
        ...(wire.onBody ? { onBody: (handler: Parameters<NonNullable<SessionWire['onBody']>>[0]) => wire.onBody!((key, bytes) => {
          if (bytes?.length) this.notePeerReceived(peer);
          handler(key, bytes);
        }) } : {}),
        ...(wire.onDrain ? { onDrain: (handler: () => void) => wire.onDrain!(handler) } : {}),
      };
      const bodies = !!wire.openBody && peer.channel.sessionBodies === true
        && peer.channel.sessionFeatures?.().includes(AGENT_NET_SESSION_V2) === true;
      session = new SessionPeer({
        wire: checked, role: scope.role, laneFor: config.laneFor, bodies,
        canStartRequest: () => !!this.uplink || scope.role !== 'both' || !this.options.shouldProbeControllerOpen
          || peer.channel.path?.() !== 'relay' || peer.channel.usesSharedRelay?.() !== true
          || this.transport?.relayRoute?.()?.via === 'udp',
        onOpen: guard(handlers.onOpen), onClose: guard(handlers.onClose), onRequest: guard(handlers.onRequest),
        onPush: guard(handlers.onPush),
        onDrain: guard(handlers.onDrain),
        onResultDropped: handlers.onResultDropped,
        onPresence: scope.role === 'both' ? guard((payload: unknown) => this.peerPresence(peer, payload)) : guard(handlers.onPresence),
        onBroken: (code) => {
          if (this.sessions.get(scope.key)?.session === session) this.sessions.delete(scope.key);
          if (this.sessionKeys.get(deviceId) === scope.key) this.sessionKeys.delete(deviceId);
          handlers.onBroken?.(code);
          if (code === 'UNAUTHORIZED' || code.startsWith('AGENT_NET_SESSION_')) peer.channel.close();
        },
      });
      this.sessions.set(scope.key, { peer, session, deviceId });
      this.sessionKeys.set(deviceId, scope.key);
      this.emit('session', scope.key, session, deviceId);
      if (scope.role === 'both' && peer.presenceWait) {
        clearTimeout(peer.presenceWait); peer.presenceWait = undefined;
        this.sendPresence(peer);
      }
    });
  }
  get deviceId(): string { return this.options.client.identity.deviceId; }
  async refreshDirectory(): Promise<void> {
    const client = this.options.client, revision = this.directoryRevision, generation = this.generation;
    if (this.closed || !this.uplink || this.refreshingDirectory || (!client.directorySnapshot && !client.directory)) return;
    if (client.delegation && client.delegation.expiresAt <= Date.now()) {
      this.close(1006);
      return;
    }
    this.refreshingDirectory = true;
    try {
      const snapshot = client.directorySnapshot
        ? await client.directorySnapshot()
        : { devices: await client.directory!() };
      this.options.assertCurrent?.();
      if (!this.closed && this.uplink && this.options.client === client && this.generation === generation && this.directoryRevision === revision) {
        this.updateDirectory(snapshot.devices, true, snapshot.delegations);
      }
    } finally { this.refreshingDirectory = false; }
  }
  async replaceClient(next: SocketClient): Promise<void> {
    const previous = this.options.client;
    if (this.closed || next.base !== previous.base || next.rootPublicKey !== previous.rootPublicKey
      || next.certificate.networkId !== previous.certificate.networkId || next.certificate.subject !== previous.certificate.subject
      || next.identity.deviceId !== previous.identity.deviceId || next.identity.signingKey !== previous.identity.signingKey
      || next.identity.transportKey !== previous.identity.transportKey) throw new Error('AGENT_NET_IDENTITY_CHANGED');
    this.options.client = next;
    this.closeRetiredUplinks();
    const old = this.uplink; this.uplink = null; this.lastRelayConnectMs = null; this.clearRecoveryCheck(); old?.close();
    if (this.ready) this.acknowledgeHello(false);
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    try { await this.connectRelay(); } catch (error) { if (!this.closed) this.scheduleReconnect(); throw error; }
    if (this.closed || this.options.client !== next) throw new Error('AGENT_NET_SOCKET_CLOSED');
  }
  supports(deviceId: string): boolean {
    return this.authorized(deviceId) && (this.peers.has(deviceId) || this.roster.get(deviceId)?.online === true);
  }
  canConnectSession(deviceId: string): boolean {
    return this.supports(deviceId) || (this.authorized(deviceId)
      && (this.dialing.has(deviceId) || this.lanCandidates.has(deviceId)
        || ((this.openingRelay !== null || this.connectingRelay !== null) && this.roster.has(deviceId))));
  }
  knowsPeer(deviceId: string): boolean { return this.knownV2.has(deviceId); }
  knownPeers(): string[] { return [...this.knownV2]; }
  certificateFor(deviceId: string) { return this.roster.get(deviceId)?.certificate; }
  scopedPeerTarget(peer: string): ScopedPeerTarget | null {
    if (this.options.client.delegation) {
      const own = this.ownDelegation, target = own && delegatedPeerTarget(own, peer, 'guest');
      return target && this.authorized(target.relayId) ? target : null;
    }
    for (const [id, delegation] of this.delegations) {
      const target = delegatedPeerTarget(delegation, peer, 'host');
      if (target && this.authorized(id)) return target;
    }
    return null;
  }
  setControllerRedialHandler(prepare: (deviceId: string) => (() => void) | undefined): void { this.controllerRedial = prepare; }
  pathTo(deviceId: string): 'direct' | 'relay' | null { return this.peers.get(this.sessionDevice(deviceId) ?? deviceId)?.channel.path?.() ?? null; }
  isDialing(deviceId: string): boolean { return this.dialing.has(deviceId) && this.authorized(deviceId); }
  peerSnapshot(deviceId: string, mode?: 'passive'): {
    path: 'direct' | 'relay'; rttMs: number | null; directRttMs?: number | null; relayRttMs?: number | null; pathPreference?: PathPreference;
    peerRelayVia?: 'udp' | 'websocket' | 'webrtc' | null;
    directTransport?: 'udp' | 'webrtc';
    usesSharedRelay?: boolean;
  } | null {
    const resolvedId = this.sessionDevice(deviceId) ?? deviceId;
    const channel = this.peers.get(resolvedId)?.channel, path = channel?.path?.();
    if (!channel || !path) return null;
    const metrics = channel.pathMetrics?.(mode);
    const rtt = channel.stats?.()?.srttUs;
    const rttMs = metrics?.webrtcRttMs !== undefined
      ? metrics.webrtcRttMs
      : typeof rtt === 'number' && rtt > 0 ? rtt / 1000 : null;
    const usesSharedRelay = channel.usesSharedRelay?.() ?? (path === 'relay');
    return {
      path,
      rttMs,
      usesSharedRelay,
      ...(metrics ? {
        directRttMs: metrics.directRttMs,
        relayRttMs: metrics.relayRttMs,
        pathPreference: this.peerPathPreferences.get(resolvedId) ?? metrics.preference,
        peerRelayVia: metrics.peerRelayVia ?? null,
        ...(metrics.directTransport ? { directTransport: metrics.directTransport } : {}),
      } : {}),
    };
  }
  setPeerPathPreference(deviceId: string, preference: PathPreference): void {
    const retryWebRtc = preference === 'direct' && this.peerPathPreferences.get(deviceId) !== 'direct';
    if (preference === 'auto') this.peerPathPreferences.delete(deviceId);
    else this.peerPathPreferences.set(deviceId, preference);
    this.peers.get(deviceId)?.channel.setPathPreference?.(preference, retryWebRtc);
  }
  private relayDialBudget(deviceId: string): RelayDialBudget {
    return relayDialBudget({
      step: this.redialSteps.get(deviceId) ?? 0,
      relayRttMs: this.transport?.relayUdpRttMs?.() ?? this.transport?.relayRoute?.()?.rttMs ?? this.uplink?.relayRttMs ?? null,
      peerRttMs: this.fastestRelayedPeerRttMs(),
      relayProbeAgeMs: this.uplink?.relayProbeAgeMs?.() ?? null,
      relayConnectMs: this.lastRelayConnectMs,
    });
  }
  private fastestRelayedPeerRttMs(): number | null {
    let fastest: number | null = null;
    for (const { channel } of this.peers.values()) {
      if (channel.path?.() !== 'relay') continue;
      const srttUs = channel.stats?.()?.srttUs;
      const rttMs = channel.pathMetrics?.('passive')?.relayRttMs ?? (typeof srttUs === 'number' && srttUs > 0 ? srttUs / 1_000 : null);
      if (rttMs !== null && (fastest === null || rttMs < fastest)) fastest = rttMs;
    }
    return fastest;
  }
  private listedOnline(deviceId: string): boolean {
    return this.roster.get(deviceId)?.online === true && this.authorized(deviceId);
  }
  private offlineConfirmed(deviceId: string): boolean {
    if (this.options.client.delegation?.kind === 'provider-share' || this.delegations.has(deviceId) || deviceId.startsWith('guest:')) return true;
    return !this.authorized(deviceId) || (this.uplink !== null && this.roster.get(deviceId)?.online !== true);
  }
  private unavailableCode(deviceId: string): string {
    return this.offlineConfirmed(deviceId) ? 'DEVICE_OFFLINE' : PEER_UNREACHABLE;
  }
  isRetryingPeer(deviceId: string): boolean {
    return !this.peers.has(deviceId) && (this.dialFailures.has(deviceId) || this.slowDials.has(deviceId)) && !this.offlineConfirmed(deviceId);
  }
  private reportDial(deviceId: string, report: Omit<PeerDialReport, 'attempt' | 'listedOnline' | 'relayConnected'>): void {
    if (report.outcome === 'connected') this.dialFailures.delete(deviceId);
    else this.dialFailures.set(deviceId, (this.dialFailures.get(deviceId) ?? 0) + 1);
    this.options.onPeerDial?.(deviceId, {
      ...report,
      attempt: report.outcome === 'connected' ? null : this.dialFailures.get(deviceId)!,
      listedOnline: this.roster.get(deviceId)?.online === true,
      relayConnected: this.uplink !== null,
    });
  }
  private onlyUnsentLinkOpens(): boolean {
    let queued = 0;
    for (const items of this.pending.values()) {
      for (const { frame, resend } of items) {
        if (resend || frame.kind !== 'link-open' || !frame.id || !this.sentRequests.has(frame.id)) return false;
        queued += 1;
      }
    }
    return this.sentRequests.size === queued;
  }
  private probeTimedOutDial(deviceId: string, uplink: SocketUplink, startedAt: number): void {
    const generation = this.generation;
    const current = () => !this.closed && this.generation === generation && this.uplink === uplink
      && this.peers.size === 0 && this.listedOnline(deviceId) && this.roster.get(deviceId)?.remoteControlEnabled !== false
      && this.options.shouldProbeControllerOpen?.(deviceId) === true && this.transport?.relayRoute?.()?.via !== 'udp';
    if (!current() || performance.now() - this.lastControllerProbe < 30_000) {
      uplink.probeRelay?.();
      return;
    }
    uplink.probeRelay?.({
      allowRecovery: () => current() && !this.sessionKeys.size && !this.drainingChannels.size && this.onlyUnsentLinkOpens(),
      onResult: result => {
        if (result === 'started') this.lastControllerProbe = performance.now();
        this.options.onControllerProbe?.(result, Math.round(performance.now() - startedAt));
      },
    });
  }
  async dial(deviceId: string): Promise<void> {
    if (this.closed || this.peers.has(deviceId)) return;
    const existing = this.dialing.get(deviceId); if (existing) return existing;
    const key = this.transportKey(deviceId);
    if (!key || !this.authorized(deviceId)) {
      if (this.pending.has(deviceId)) this.failPending(deviceId);
      throw new Error('UNAUTHORIZED_PEER');
    }
    const lan = this.lanCandidates.get(deviceId);
    const remembered = lan !== undefined && this.rememberedCandidates.has(deviceId);
    const startedAt = performance.now();
    const budget = this.relayDialBudget(deviceId);
    const relayTimeout = budget.timeoutMs === DEFAULT_DIAL_TIMEOUT_MS ? {} : { timeoutMs: budget.timeoutMs };
    let route: PeerDialReport['route'] = lan ? 'lan' : 'relay';
    let lanTried = lan !== undefined;
    let lanTimeoutMs = remembered ? REMEMBERED_CANDIDATE_DIAL_MS : DEFAULT_DIAL_TIMEOUT_MS;
    const entry: RosterEntry = { id: keyHex(key), dial: { relayId: deviceId,
      ...(lan
        ? { udp: lan, preferUdp: true, ...(remembered ? { timeoutMs: REMEMBERED_CANDIDATE_DIAL_MS } : {}) }
        : relayTimeout) } };
    const report = (outcome: PeerDialReport['outcome'], error?: unknown) => this.reportDial(deviceId, {
      outcome, route, lanTried, elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      timeoutMs: route === 'relay' ? budget.timeoutMs : lanTimeoutMs,
      timeoutBasis: route === 'relay' ? budget.basis : 'default', rttMs: budget.rttMs,
      reason: outcome === 'connected' ? null : dialFailureReason(error),
    });
    const connect = async (attempt: RosterEntry = entry, candidate = lan, retry = true): Promise<PeerChannel> => {
      try { return await this.transport.connect(attempt); }
      catch (error) {
        const latest = this.lanCandidates.get(deviceId);
        if (latest && (latest.address !== candidate?.address || latest.port !== candidate?.port)) {
          if (retry && !this.peers.has(deviceId) && this.authorized(deviceId) && this.transportKeyHex(deviceId) === entry.id) {
            route = 'lan';
            lanTried = true;
            lanTimeoutMs = DEFAULT_DIAL_TIMEOUT_MS;
            return connect({ id: entry.id, dial: { relayId: deviceId, udp: latest, preferUdp: true } }, latest, false);
          }
        } else if (candidate) {
          this.lanCandidates.delete(deviceId);
          this.rememberedCandidates.delete(deviceId);
        }
        if (candidate && !this.uplink && this.openingRelay) await this.openingRelay;
        if (!candidate || !this.uplink || this.peers.has(deviceId) || !this.authorized(deviceId) || this.transportKeyHex(deviceId) !== entry.id) throw error;
        route = 'relay';
        return this.transport.connect({ id: entry.id, dial: { relayId: deviceId, ...relayTimeout } });
      }
    };
    const uplink = this.uplink;
    const dialing = (budget.timeoutMs > LONGEST_LADDER_TIMEOUT_MS ? this.abandonable(deviceId, connect()) : connect())
      .then(
        (channel) => { this.adopt(channel, true); report('connected'); },
        (error) => {
          if (!this.closed && uplink === this.uplink && this.roster.get(deviceId)?.online && !this.peers.has(deviceId)) {
            if (this.transport?.relayRoute?.()?.via === 'udp') this.transport.relayStalled?.(deviceId);
            else if (uplink && route === 'relay' && !lanTried && dialFailureReason(error) === 'NATIVE_CONNECT_TIMEOUT') {
              this.probeTimedOutDial(deviceId, uplink, startedAt);
            } else uplink?.probeRelay?.();
          }
          throw error;
        },
      )
      .catch((error) => {
        if (!this.closed && this.peers.has(deviceId)) report('superseded', error);
        else if (!this.closed) {
          const listedOnline = this.listedOnline(deviceId);
          const initialFailures = this.initialDialFailures.get(deviceId);
          let retryInitialOnlineDial = false;
          if (initialFailures !== undefined && !listedOnline) {
            this.initialDialFailures.delete(deviceId);
            this.pendingInitialRetryPeers.delete(deviceId);
            if (this.announcedPresence.get(deviceId) !== false) this.presence(deviceId, false);
          } else if (initialFailures !== undefined && initialFailures < INITIAL_ONLINE_DIAL_RETRY_FAILURES) {
            const nextFailures = initialFailures + 1;
            this.initialDialFailures.set(deviceId, nextFailures);
            if (nextFailures < INITIAL_ONLINE_DIAL_RETRY_FAILURES) {
              retryInitialOnlineDial = true;
              this.scheduleRedial(deviceId);
            } else {
              this.pendingInitialRetryPeers.delete(deviceId);
              if (this.announcedPresence.get(deviceId) === true) this.presence(deviceId, false);
            }
          }
          report('failed', error);
          if (this.pending.has(deviceId)) {
            if (this.pendingRecoveryPeers.has(deviceId)) this.onPendingDialFailure(deviceId);
            else if (retryInitialOnlineDial) {
              this.pendingInitialRetryPeers.add(deviceId);
              this.scheduleRedial(deviceId);
            } else this.failPending(deviceId);
          }
        }
        throw error;
      });
    this.dialing.set(deviceId, dialing);
    const slow = setTimeout(() => {
      if (this.closed || this.peers.has(deviceId)) return;
      this.slowDials.add(deviceId);
      this.options.onPeerDialSlow?.(deviceId);
    }, SLOW_DIAL_MS);
    unrefTimer(slow);
    try { await dialing; } finally {
      clearTimeout(slow);
      this.slowDials.delete(deviceId);
      if (this.dialing.get(deviceId) === dialing) this.dialing.delete(deviceId);
    }
  }
  private abandonable(deviceId: string, connecting: Promise<PeerChannel>): Promise<PeerChannel> {
    return new Promise((resolve, reject) => {
      const abandon = () => {
        this.longDials.delete(deviceId);
        this.redialSteps.delete(deviceId);
        reject(new Error('RELAY_REPLACED'));
        void connecting.then((channel) => channel.close(), () => undefined);
      };
      this.longDials.set(deviceId, abandon);
      const settle = () => { if (this.longDials.get(deviceId) === abandon) this.longDials.delete(deviceId); };
      connecting.then((channel) => { settle(); resolve(channel); }, (error) => { settle(); reject(error); });
    });
  }
  private abandonLongDials(): void {
    for (const abandon of [...this.longDials.values()]) abandon();
  }
  private failPending(deviceId: string, code = this.unavailableCode(deviceId)): void {
    this.pendingRedialAttempts.delete(deviceId);
    this.pendingRecoveryPeers.delete(deviceId);
    this.pendingInitialRetryPeers.delete(deviceId);
    const queue = this.pending.get(deviceId);
    if (!queue) return;
    this.pending.delete(deviceId);
    const neverWritten = this.neverWrittenFrames(queue);
    for (const item of queue) {
      this.pendingBytes -= item.bytes;
      if (!item.resend) this.reject(item.frame, code, neverWritten);
    }
  }
  private onPendingDialFailure(deviceId: string): void {
    if (this.closed || this.peers.has(deviceId)) return;
    if (!this.roster.get(deviceId)?.online || !this.authorized(deviceId)) {
      this.failPending(deviceId);
      return;
    }
    const attempts = (this.pendingRedialAttempts.get(deviceId) ?? 0) + 1;
    if (attempts < 3) {
      this.pendingRedialAttempts.set(deviceId, attempts);
      this.scheduleRedial(deviceId);
      return;
    }
    this.failPending(deviceId);
    this.scheduleRedial(deviceId);
  }
  private scheduleRedial(deviceId: string): void {
    if (this.closed || this.redials.has(deviceId) || this.isSelfPeer(deviceId)) return;
    if (!this.roster.get(deviceId)?.online || !this.authorized(deviceId)) return;
    const step = this.redialSteps.get(deviceId) ?? 0;
    this.redialSteps.set(deviceId, step + 1);
    const first = this.deviceId < deviceId ? REDIAL_FIRST_MS : LATE_DIAL_MS;
    const delay = Math.min(REDIAL_MAX_MS, first * 2 ** step) * (0.8 + Math.random() * 0.4);
    const timer = setTimeout(() => {
      this.redials.delete(deviceId);
      if (this.closed || this.peers.has(deviceId)) return;
      if (!this.roster.get(deviceId)?.online || !this.authorized(deviceId)) {
        this.failPending(deviceId);
        return;
      }
      void this.dial(deviceId).catch(() => {
        if (!this.redials.has(deviceId)) this.scheduleRedial(deviceId);
      });
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    this.redials.set(deviceId, timer);
  }
  private isSelfPeer(deviceId: string): boolean {
    if (deviceId !== this.deviceId) return false;
    const grant = this.ownDelegation;
    if (!this.options.client.delegation || !grant?.scope || !this.delegationValid(grant)) return true;

    const endpoint = delegationEndpointCertificate(grant, deviceId);
    const identity = this.options.client.identity;
    return !endpoint || endpoint.signingKey === identity.signingKey || endpoint.transportKey === identity.transportKey;
  }
  private discoveryPeers() {
    const peers = new Map<string, 'direct' | 'online' | 'offline'>();
    for (const [id, view] of this.roster) {
      if (!this.authorized(id)) continue;
      peers.set(id, this.peers.get(id)?.channel.path?.() === 'direct' ? 'direct' : view.online ? 'online' : 'offline');
    }
    return peers;
  }
  private canSendDatagram(deviceId: string): boolean {
    if (!this.authorized(deviceId)) return false;
    const grant = this.ownDelegation;
    if (!grant || deviceId === grant.hostDeviceId) return true;
    const now = Math.max(Date.now(), this.options.client.proofNow?.() ?? 0);
    return !!delegationEndpointCertificate(grant, deviceId, now + EXECUTOR_TRANSIT_MS);
  }
  private scheduleExecutorExpiry(): void {
    clearTimeout(this.executorExpiry);
    const now = Date.now();
    let next = Infinity;
    for (const executor of this.ownDelegation?.executors ?? []) {
      if (executor.expiresAt > now) next = Math.min(next, executor.expiresAt);
    }
    if (!Number.isFinite(next)) return;
    this.executorExpiry = setTimeout(() => {
      if (this.closed) return;
      this.directoryRevision++;
      this.transport?.admissionChanged?.();
      this.dropUnauthorizedPeers();
      this.scheduleExecutorExpiry();
    }, next - now);
    unrefTimer(this.executorExpiry);
  }
  private authorized(deviceId: string): boolean {
    const delegate = this.delegations.get(deviceId);
    if (delegate) return !this.closed && Date.now() < this.rosterValidUntil
      && delegationVisibleTo(delegate, this.options.client.identity) && this.delegationValid(delegate);
    const own = this.ownDelegation, endpoint = own && delegationEndpointCertificate(own, deviceId);
    if (this.options.client.delegation && (!own?.scope || !endpoint || !this.delegationValid(own))) return false;
    const view = this.roster.get(deviceId), c = view?.certificate;
    return !this.closed && Date.now() < this.rosterValidUntil && !!c && !this.isSelfPeer(deviceId) && this.memberAccepted(deviceId)
      && this.verifiedWindow(c, () => this.options.bindings.verifyCertificate(this.options.client.rootPublicKey, c),
        () => ({ notBefore: c.issuedAt - 30_000, expiresAt: c.expiresAt }))
      && (!endpoint || endpoint.signingKey === c.signingKey && endpoint.transportKey === c.transportKey)
      && c.networkId === this.options.client.certificate.networkId && c.subject === this.options.client.certificate.subject;
  }
  private readonly verified = new WeakMap<object, { notBefore: number; expiresAt: number }>();
  private verifiedWindow(value: object, check: () => boolean, window: () => { notBefore: number; expiresAt: number }): boolean {
    const cached = this.verified.get(value), now = Date.now();
    if (cached !== undefined && now >= cached.notBefore && now < cached.expiresAt) return true;
    if (!check()) {
      this.verified.delete(value);
      return false;
    }
    this.verified.set(value, window());
    return true;
  }
  private delegationValid(d: Delegation): boolean {
    return this.verifiedWindow(d, () => !!this.options.bindings.verifyDelegation?.(this.options.client.rootPublicKey, d),
      () => ({
        notBefore: Math.max(d.issuedAt, d.issuerCertificate.issuedAt) - 30_000,
        expiresAt: Math.min(d.expiresAt, d.issuerCertificate.expiresAt),
      }));
  }
  private keyIndex: { roster: Map<string, DeviceView>; delegations: number; byKey: Map<string, string[]>; byId: Map<string, string> } | null = null;
  private keys(): NonNullable<AgentNetSocket['keyIndex']> {
    const cached = this.keyIndex;
    if (cached && cached.roster === this.roster && cached.delegations === this.delegations.size) return cached;
    const byKey = new Map<string, string[]>(), byId = new Map<string, string>();
    for (const id of this.peerIds()) {
      const key = this.transportKey(id);
      if (!key) continue;
      const hex = keyHex(key);
      byId.set(id, hex);
      const ids = byKey.get(hex);
      if (ids) ids.push(id); else byKey.set(hex, [id]);
    }
    return this.keyIndex = { roster: this.roster, delegations: this.delegations.size, byKey, byId };
  }
  private deviceForKey(hex: string): string | undefined {
    for (const id of this.keys().byKey.get(hex) ?? []) if (this.authorized(id)) return id;
    return undefined;
  }
  private transportKeyHex(id: string): string | undefined { return this.keys().byId.get(id); }
  private peerIds(): string[] { return [...this.roster.keys(), ...this.delegations.keys()]; }
  private transportKey(id: string): string | undefined {
    return this.delegations.get(id)?.guestTransportKey ?? this.roster.get(id)?.certificate.transportKey;
  }
  private updateDirectory(directory: DeviceView[], live = true, grants?: Delegation[]): void {
    this.directoryRevision++;
    if (live) this.rosterValidUntil = Date.now() + CERT_LIFETIME_MS;
    const next = new Map<string, DeviceView>();
    for (const view of directory) {
      if (!view || typeof view !== 'object') continue;
      const c = view.certificate;
      if (!this.options.bindings.verifyCertificate(this.options.client.rootPublicKey, c, c?.issuedAt) || c.networkId !== this.options.client.certificate.networkId
        || c.subject !== this.options.client.certificate.subject) continue;
      next.set(c.deviceId, view);
      this.knownV2.add(c.deviceId);
    }
    const holders = new Map<string, DeviceView>(), ownKey = this.options.client.identity.transportKey;
    for (const view of next.values()) {
      const held = holders.get(view.certificate.transportKey);
      if (!held || this.supersedes(view.certificate, held.certificate)) holders.set(view.certificate.transportKey, view);
    }
    for (const [id, view] of [...next]) {
      const c = view.certificate;
      if (holders.get(c.transportKey) !== view || c.transportKey === ownKey && id !== this.deviceId) next.delete(id);
    }
    if (live && this.ready && this.options.shouldProbeControllerOpen) for (const [id, peer] of this.peers) {
      if (this.roster.get(id)?.online && next.get(id)?.online === false && peer.channel.path?.() === 'relay'
        && (peer.lastControllerDataAt !== undefined || this.options.shouldProbeControllerOpen(id))) peer.relayOffline = true;
    }
    this.roster = next;
    this.keyIndex = null;
    if (grants) {
      this.delegations.clear();
      if (this.options.client.delegation) this.ownDelegation = grants.find(d => d.scope
        && delegationVisibleTo(d, this.options.client.identity, this.options.client.delegation)
        && this.delegationValid(d)) ?? null;
      if (this.options.scoped && !this.options.client.delegation) for (const d of grants) {
        if (d.scope && d.networkId === this.options.client.certificate.networkId
          && delegationVisibleTo(d, this.options.client.identity)
          && this.delegationValid(d)) this.delegations.set('guest:' + d.id, d);
      }
      const keys = new Map<string, string[]>();
      for (const id of this.peerIds()) { const k = this.transportKey(id)!; keys.set(k, [...(keys.get(k) ?? []), id]); }
      for (const ids of keys.values()) if (ids.length > 1) for (const id of ids) this.delegations.delete(id);
      this.keyIndex = null;
      this.scheduleExecutorExpiry();
      this.options.onDelegations?.(this.options.client.delegation ? this.ownDelegation ? [this.ownDelegation] : [] : [...this.delegations.values()]);
    }
    for (const [id, peer] of this.peers) if (peer.info && next.has(id)) {
      const view = next.get(id)!;
      const nextApp = view.app ?? peer.info.app;
      const nextSelfName = view.selfName ?? peer.info.selfName;
      if (peer.info.app === nextApp && peer.info.deviceName === view.name && peer.info.selfName === nextSelfName) continue;
      peer.info = { ...peer.info, app: nextApp, deviceName: view.name, selfName: nextSelfName };
      if (this.ready) this.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: peer.info });
    }
    this.transport?.admissionChanged?.();
    this.dropUnauthorizedPeers();
    for (const id of [...this.pending.keys()]) {
      if (!this.peers.has(id) && !this.dialing.has(id) && !this.lanCandidates.has(id) && !this.roster.get(id)?.online) {
        this.failPending(id);
      }
    }
    for (const id of [...this.dialFailures.keys()]) if (!this.listedOnline(id)) this.dialFailures.delete(id);
    for (const id of [...this.initialDialFailures.keys()]) {
      if (!this.dialing.has(id) && (!this.roster.get(id)?.online || !this.authorized(id))) {
        this.initialDialFailures.delete(id);
        this.pendingInitialRetryPeers.delete(id);
      }
    }
    if (live) this.options.onDirectory?.([...next.values()]);
    this.dialRoster();
    this.syncRecoveryCheck();
  }
  private supersedes(a: DeviceView['certificate'], b: DeviceView['certificate']): boolean {
    if (a.deviceId === this.deviceId || b.deviceId === this.deviceId) return a.deviceId === this.deviceId;
    return a.issuedAt !== b.issuedAt ? a.issuedAt > b.issuedAt : a.deviceId > b.deviceId;
  }
  private dropUnauthorizedPeers(): void {
    for (const id of this.lanCandidates.keys()) if (!this.authorized(id)) {
      this.lanCandidates.delete(id);
      this.rememberedCandidates.delete(id);
    }
    for (const [id, peer] of this.peers) if (!this.authorized(id) || keyHex(this.transportKey(id)!) !== peer.key) {
      this.peers.delete(id); peer.channel.close({ drain: false }); this.presence(id, false);
    }
    for (const [id, queue] of [...this.pending]) if (!this.authorized(id)) {
      this.pending.delete(id);
      this.pendingRedialAttempts.delete(id);
      this.pendingRecoveryPeers.delete(id);
      this.pendingInitialRetryPeers.delete(id);
      const neverWritten = this.neverWrittenFrames(queue);
      for (const item of queue) { this.pendingBytes -= item.bytes; this.reject(item.frame, 'DEVICE_OFFLINE', neverWritten); }
    }
    for (const id of [...this.initialDialFailures.keys()]) if (!this.authorized(id)) {
      this.initialDialFailures.delete(id);
      this.pendingInitialRetryPeers.delete(id);
    }
    this.lan?.syncPeers?.();
  }
  private dialRoster(): void {
    if (!this.ready) return;
    for (const [id, view] of this.roster) if (!this.peers.has(id)) {
      if (!this.openingRelay && !this.dialing.has(id) && !this.lanCandidates.has(id) && !(view.online && this.memberAccepted(id))) {
        this.presence(id, false);
      }
      this.dialOnline(id, view);
    }
    this.arrived();
  }
  private dialOnline(id: string, view: DeviceView): void {
    if (!view.online || this.isSelfPeer(id) || !this.memberAccepted(id)) return;
    if (!this.peers.has(id) && !this.initialDialFailures.has(id)) {
      this.initialDialFailures.set(id, 0);
    }
    if (this.deviceId < id || this.arriving) void this.dial(id).catch(() => { this.scheduleRedial(id); });
    else this.scheduleRedial(id);
  }
  private arrived(): void { if (this.uplink) this.arriving = false; }
  private receive(id: string, data: Uint8Array): void {
    if (this.receiveDatagram) this.receiveDatagram(id, data);
    else if (this.early && this.early.length < EARLY_DATAGRAMS) this.early.push({ id, data });
  }
  private memberAccepted(deviceId: string): boolean {
    return !this.peerRule.refused.has(deviceId) && (this.peerRule.allowed === null || this.peerRule.allowed.has(deviceId));
  }
  private hasRecoverableOnlinePeer(): boolean {
    for (const [id, view] of this.roster) {
      if (view.online && !this.isSelfPeer(id) && this.authorized(id)) return true;
    }
    return false;
  }
  private clearRecoveryCheck(): void {
    if (!this.recoveryCheck) return;
    clearTimeout(this.recoveryCheck);
    this.recoveryCheck = undefined;
  }
  private syncRecoveryCheck(): void {
    if (this.closed || !this.ready || !this.uplink || !this.hadConnectedPeer || this.peers.size > 0 || !this.hasRecoverableOnlinePeer()) {
      this.clearRecoveryCheck();
      return;
    }
    if (this.recoveryCheck) return;
    let waitedMs = 0;
    const arm = (delayMs: number) => {
      this.recoveryCheck = setTimeout(() => {
        this.recoveryCheck = undefined;
        if (this.closed || !this.ready || !this.uplink || !this.hadConnectedPeer || this.peers.size > 0 || !this.hasRecoverableOnlinePeer()) return;
        waitedMs += delayMs;
        const remainingMs = this.peerRecoveryWindowMs() - waitedMs;
        if (remainingMs > 0) arm(remainingMs);
        else this.close(1006);
      }, delayMs);
      unrefTimer(this.recoveryCheck);
    };
    arm(REDIAL_MAX_MS);
  }
  private peerRecoveryWindowMs(): number {
    let longestDialMs = 0;
    for (const id of this.roster.keys()) {
      if (!this.isSelfPeer(id) && this.listedOnline(id)) longestDialMs = Math.max(longestDialMs, this.relayDialBudget(id).timeoutMs);
    }
    return peerRecoveryWindowMs(longestDialMs);
  }
  private recoverPeerPaths(): void {
    if (!this.ready || !this.uplink || this.closed) return;
    for (const [id, timer] of this.redials) {
      if (this.peers.has(id) || this.dialing.has(id) || !this.roster.get(id)?.online || !this.authorized(id)) continue;
      clearTimeout(timer);
      this.redials.delete(id);
      this.redialSteps.delete(id);
      void this.dial(id).catch(() => this.scheduleRedial(id));
    }
    this.syncRecoveryCheck();
  }
  networkChanged(options?: NetworkChangedOptions): void {
    if (this.closed) return;
    this.lan?.networkChanged?.();
    this.options.client.resetMediaRoutes?.();
    this.transport?.networkChanged?.(options);
    if (!this.uplink) this.reconnectRelayNow(false);
    else {
      this.uplink.probeRelay?.();
      this.recoverPeerPaths();
      void this.refreshDirectory().catch(() => undefined);
    }
  }
  refreshLocalCandidates(): void {
    if (!this.closed) this.transport?.refreshLocalCandidates?.();
  }
  setStunServers(servers: readonly string[]): void {
    if (this.closed) return;
    this.transport?.setStunServers?.(servers);
  }
  relayStalled(deviceId?: string): void {
    if (this.closed) return;
    let peerId: string | undefined;
    if (deviceId) {
      const resolvedId = this.sessionDevice(deviceId) ?? deviceId;
      const peer = this.peers.get(resolvedId);
      if (peer?.channel.usesSharedRelay?.() === false) return;
      peerId = resolvedId;
    }
    this.transport?.relayStalled?.(peerId);
    if (this.transport?.relayRoute?.()?.via !== 'udp') this.uplink?.probeRelay?.();
  }
  directStalled(deviceId?: string): void {
    if (this.closed || !deviceId) return;
    const resolvedId = this.sessionDevice(deviceId) ?? deviceId;
    this.peers.get(resolvedId)?.channel.directStalled?.();
  }
  replaceRelayConnection(options?: NetworkChangedOptions): void {
    if (this.closed) return;
    this.lan?.networkChanged?.();
    this.retryMs = 500;
    this.options.client.resetMediaRoutes?.();
    this.transport?.networkChanged?.(options);
    const old = this.uplink;
    if (old) {
      this.uplink = null; this.lastRelayConnectMs = null; this.clearRecoveryCheck(); old.close();
      if (this.ready) this.acknowledgeHello(false);
    }
    this.reconnectRelayNow(!!old);
  }
  resetSessionsAfterSuspend(options?: NetworkChangedOptions): void {
    if (this.closed) return;
    for (const [id, peer] of [...this.peers]) {
      const key = this.sessionKeys.get(id);
      const attached = key === undefined ? undefined : this.sessions.get(key);
      if (attached?.peer === peer) attached.session.dispose('DEVICE_OFFLINE');
      this.peers.delete(id);
      this.redialSteps.delete(id);
      this.options.onPathChanged?.(id, null);
      peer.channel.close({ drain: false });
    }
    this.replaceRelayConnection(options ?? { resetWebRtcBackoff: false });
    this.dialRoster();
  }
  private resendWhenRelayBack = false;
  private reconnectRelayNow(force: boolean): void {
    this.resendWhenRelayBack = true;
    if (Date.now() < this.replacedReconnectUntil) return;
    if (!force && !this.reconnect) return;
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    const attempt = this.connectRelay(), generation = this.generation;
    void attempt.catch(() => { if (generation === this.generation && !this.uplink) this.scheduleReconnect(); });
  }
  restartRelay(): void {
    if (this.closed) return;
    const old = this.uplink;
    if (old) { this.uplink = null; this.lastRelayConnectMs = null; this.clearRecoveryCheck(); old.close(); if (this.ready) this.acknowledgeHello(false); }
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    this.generation++;
    this.resendWhenRelayBack = true;
    this.scheduleReconnect();
  }
  relayRoute(): RelayRoute | null { return this.closed ? null : this.transport?.relayRoute?.() ?? null; }
  relayConnected(): boolean { return !this.closed && this.uplink !== null; }
  setDuplicateIdentityCooldown(active: boolean): void {
    this.duplicateIdentityCooldown = active;
    if (!active) {
      this.replacementStreak = 0;
      this.replacedReconnectUntil = 0;
    }
  }
  whenInitialRelaySettled(): Promise<void> { return this.openingRelay ?? Promise.resolve(); }
  restrictPeers(rule: PeerRule): void {
    const next = peerRuleOf(rule);
    const same = (a: Set<string> | null, b: Set<string> | null) => a === b || (!!a && !!b && a.size === b.size && [...a].every((id) => b.has(id)));
    if (same(next.allowed, this.peerRule.allowed) && same(next.refused, this.peerRule.refused)) return;
    this.peerRule = next;
    this.directoryRevision++;
    this.transport?.admissionChanged?.();
    this.dropUnauthorizedPeers();
    this.dialRoster();
    this.syncRecoveryCheck();
  }
  private sanitizeRelayError(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code)) return code;
    const message = error instanceof Error ? error.message : '';
    if (/^[A-Z][A-Z0-9_]{2,80}$/.test(message)) return message;
    return 'RELAY_CONNECT_FAILED';
  }
  protected connectUplink(client: SocketClient, options: UplinkOptions): Promise<SocketUplink> { return client.connect(options); }
  protected observeShutdown(_transport: Promise<void>, _dials: Iterable<Promise<void>>): void {}
  private async connectRelay(): Promise<void> {
    if (this.closed) return;
    const generation = ++this.generation;
    const attempt = ++this.relayConnectAttempts;
    let finishConnecting!: () => void;
    const pending = new Promise<void>((resolve) => { finishConnecting = resolve; });
    this.connectingRelay = pending;
    const connectStartedAt = performance.now();
    let uplink: SocketUplink;
    try {
      const delegation = this.options.client.delegation;
      if (delegation && delegation.expiresAt <= Date.now()) {
        this.close(1006);
        throw new Error('AGENT_NET_DELEGATION_EXPIRED');
      }
      try { uplink = await this.connectUplink(this.options.client, this.uplinkOptions); }
      catch (error) {
        if (this.closed || generation !== this.generation) return;
        const message = error instanceof Error ? error.message : '';
        const guestClosed = delegation ? /^AGENT_NET_CLOSED_(4401|4403|4408|4410)$/.exec(message) : null;
        if (/^AGENT_NET_UPGRADE_(401|403)$/.test(message) || guestClosed) {
          this.options.onRelayConnectFailed?.(message, attempt, 0);
          if (delegation) {
            const closedGrant = { id: delegation.id, expiresAt: delegation.expiresAt };
            const closeCode = guestClosed ? Number(guestClosed[1]) : (message.endsWith('403') ? 4403 : 4401);
            this.options.onRelayClosed?.(closeCode, undefined, message, closedGrant);
            this.close(closeCode === 4410 ? 4410 : 1006);
            throw error;
          }
          if (this.options.verifyUpgradeRefusal) {
            const refusal = this.confirmRevocation();
            this.closeWithCode(refusal.then(code => {
              if (code === 'DEVICE_REVOKED') return this.identityRefusalCode('AGENT_NET_CLOSED_4410');
              return code === null ? 1006 : this.identityRefusalCode(message);
            }));
            const confirmedCode = await refusal;
            if (confirmedCode === 'DEVICE_REVOKED') throw Object.assign(new Error('DEVICE_REVOKED'), { code: 'DEVICE_REVOKED' });
            if (confirmedCode !== null) throw Object.assign(new Error(confirmedCode), { code: confirmedCode });
            throw new Error('AGENT_NET_UPGRADE_UNCONFIRMED', { cause: error });
          }
          this.closeOnIdentityRefusal(message);
        } else {
          const restarting = message === 'AGENT_NET_CLOSED_1012';
          const nextRetryMs = this.roster.size > 0 || (restarting && this.transport) ? this.reconnectDelay(restarting) : 0;
          if (restarting && nextRetryMs) this.scheduleReconnect(nextRetryMs);
          this.options.onRelayConnectFailed?.(this.sanitizeRelayError(error), attempt, nextRetryMs);
        }
        throw error;
      }
      if (this.closed || generation !== this.generation) { uplink.close(); return; }
      this.openingRelay = null;
      this.useUplink(uplink, delegation, connectStartedAt, attempt);
    } finally {
      if (this.connectingRelay === pending) this.connectingRelay = null;
      finishConnecting();
    }
  }
  private useUplink(uplink: SocketUplink, delegation: Delegation | undefined, startedAt: number, reconnectAttempt: number | null): void {
    this.uplink = uplink;
    if (delegation) uplink.setDatagramGuard?.(id => this.uplink === uplink && this.canSendDatagram(id));
    this.clearRecoveryCheck();
    this.lastRelayConnectMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (reconnectAttempt !== null) {
      this.abandonLongDials();
      this.initialDialFailures.clear();
      this.pendingInitialRetryPeers.clear();
    }
    this.relayConnectAttempts = 0;
    this.replacedReconnectUntil = 0;
    const connectedAt = Date.now();
    if (reconnectAttempt !== null) this.options.onRelayConnected?.(reconnectAttempt);
    if (this.resendWhenRelayBack) { this.resendWhenRelayBack = false; this.transport?.networkChanged?.({ resetWebRtcBackoff: false }); }
    this.updateDirectory(uplink.devices, true, uplink.delegations ?? []);
    this.options.onDelegationRequests?.(uplink.delegationRequests ?? []);
    this.recoverPeerPaths();
    uplink.onDatagram((id, data) => { if (this.uplink === uplink || this.retiredUplinks.has(uplink)) this.receive(id, data); });
    uplink.on('directory', () => {
      if (this.closed || this.uplink !== uplink) return;
      this.updateDirectory(uplink.devices, true, uplink.delegations ?? []);
      this.options.onDelegationRequests?.(uplink.delegationRequests ?? []);
    });
    uplink.on('reconnect', () => this.switchUplinkAfter(uplink, connectedAt + RELAY_SWITCH_SPACING_MS - Date.now()));
    uplink.once('close', (code: number, serverReason?: string, localReason?: string) => {
      const refused = [4410, 4401, 4403].includes(code) || (!!delegation && code === 4408);
      if (this.closed || (this.uplink !== uplink && !(refused && this.retiredUplinks.has(uplink)))) return;
      if (this.uplink === uplink) {
        this.uplink = null;
        this.lastRelayConnectMs = null;
        this.clearRecoveryCheck();
        if (Date.now() - connectedAt >= RELAY_STABLE_MS) this.retryMs = 500;
      }
      const closedGrant = delegation ? { id: delegation.id, expiresAt: delegation.expiresAt } : undefined;
      this.options.onRelayClosed?.(code, serverReason, localReason, closedGrant);
      if (delegation && (code === 4401 || code === 4403 || code === 4408)) { this.close(1006); return; }
      if ([4410, 4401, 4403].includes(code)) { this.closeOnIdentityRefusal('AGENT_NET_CLOSED_' + code); return; }
      const switching = this.switching?.from === uplink ? this.switching : null;
      if (switching) this.connectingRelay = switching.settled;
      if (code === 4409 && !switching) {
        this.options.onRelayReplaced?.();
        if (this.duplicateIdentityCooldown) {
          if (Date.now() - connectedAt >= 5 * 60_000) this.replacementStreak = 0;
          const floor = computeDuplicateIdentityCooldownMs({ streak: ++this.replacementStreak, baseMs: 5_000, maxMs: 60_000 });
          this.replacedReconnectUntil = Date.now() + Math.round(floor * (0.7 + Math.random() * 0.3));
        }
      }
      if (code === 1006 && !localReason) this.resendWhenRelayBack = true;
      if (this.ready) this.acknowledgeHello(false);
      if (!switching) this.scheduleReconnect(this.reconnectDelay(code === 1012));
    });
    if (this.localHello && !this.options.client.delegation) uplink.presence(this.localHello.remoteControlEnabled, this.localHello.capabilities ?? [], this.localHello);
    if (this.ready) this.acknowledgeHello(false);
    if (uplink.reconnectRequested) this.switchUplinkAfter(uplink, RELAY_SWITCH_SPACING_MS);
  }
  private switchUplinkAfter(current: SocketUplink, delayMs: number): void {
    if (this.closed || this.uplink !== current || this.switching?.from === current) return;
    clearTimeout(this.switchTimer);
    this.switchTimer = setTimeout(() => { void this.switchUplink(current); }, Math.max(0, delayMs));
    unrefTimer(this.switchTimer);
  }
  private async switchUplink(current: SocketUplink): Promise<void> {
    if (this.closed || this.uplink !== current || this.switching?.from === current) return;
    const generation = ++this.generation, { delegation } = this.options.client, startedAt = performance.now();
    let settle!: () => void;
    const switching = { from: current, settled: new Promise<void>(resolve => { settle = resolve; }) };
    this.switching = switching;
    try {
      let next: SocketUplink | null = null;
      try { next = await this.connectUplink(this.options.client, this.uplinkOptions); } catch { next = null; }
      if (this.switching === switching) this.switching = null;
      if (this.closed || generation !== this.generation) { next?.close(); return; }
      const uninterrupted = this.uplink === current;
      if (next) {
        if (uninterrupted) this.retireUplink(current);
        this.useUplink(next, delegation, startedAt, uninterrupted ? null : ++this.relayConnectAttempts);
      } else if (uninterrupted) this.switchUplinkAfter(current, RELAY_SWITCH_RETRY_MS);
      else this.scheduleReconnect(this.reconnectDelay(true));
    } finally {
      if (this.connectingRelay === switching.settled) this.connectingRelay = null;
      settle();
    }
  }
  private retireUplink(uplink: SocketUplink): void {
    const timer = setTimeout(() => { this.retiredUplinks.delete(uplink); uplink.close(); }, RELAY_SWITCH_GRACE_MS);
    unrefTimer(timer);
    this.retiredUplinks.set(uplink, timer);
  }
  private closeRetiredUplinks(): void {
    const retired = [...this.retiredUplinks];
    this.retiredUplinks.clear();
    for (const [uplink, timer] of retired) { clearTimeout(timer); uplink.close(); }
  }
  private lastAckCapabilitiesKey: string | null = null;
  private acknowledgeHello(force = true): void {
    const capabilities = [
      ...(this.uplink?.notifications && this.options.bindings.notify ? [SERVER_CAPABILITY_NOTIFY] : []),
      ...(this.options.scoped || this.options.client.delegation?.scope ? [SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_SHARE_RELAY_CAPABILITY] : []),
    ];
    const key = capabilities.join(',');
    if (!force && this.lastAckCapabilitiesKey === key) return;
    this.lastAckCapabilitiesKey = key;
    this.deliver({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
      serverProtocolVersion: PROTOCOL_VERSION, deviceId: this.deviceId, userId: this.options.userId,
      capabilities,
    } });
  }
  private reconnectDelay(restarting = false): number {
    const jitter = restarting ? Math.floor(Math.random() * (RESTART_JITTER_MS + 1)) : 0;
    return Math.max(this.retryMs - jitter, this.replacedReconnectUntil - Date.now());
  }
  private scheduleReconnect(delay = this.reconnectDelay()): void {
    if (this.closed || this.reconnect || this.uplink) return;
    this.reconnect = setTimeout(() => {
      this.reconnect = null;
      if (this.uplink) return;
      void this.connectRelay().catch(() => this.scheduleReconnect());
    }, delay);
    unrefTimer(this.reconnect); this.retryMs = Math.min(15_000, this.retryMs * 2);
  }
  send(text: string, handoffOnClose = false): void {
    this.sendFrame(text, undefined, handoffOnClose);
  }
  sendGuarded(text: string, wireGuard: WsWireGuard): void {
    this.sendFrame(text, wireGuard);
  }
  scrubUnauthorizedPending(): void {
    if (this.closed) return;
    for (const [id, queue] of [...this.pending]) {
      for (let i = 0; i < queue.length;) {
        const item = queue[i]!;
        if (item.wireGuard && !isWsWireGuardAuthorized(item.wireGuard)) {
          this.pendingBytes -= item.bytes;
          if (item.wireGuard.replacement !== null) {
            try {
              const replacement = JSON.parse(item.wireGuard.replacement) as Envelope;
              const nextBytes = utf8(item.wireGuard.replacement).length;
              queue[i] = { frame: replacement, bytes: nextBytes, ...(item.resend ? { resend: true } : {}), handoffOnClose: true };
              this.pendingBytes += nextBytes;
              i += 1;
              continue;
            } catch {
            }
          }
          queue.splice(i, 1);
          continue;
        }
        i += 1;
      }
      if (queue.length === 0) this.pending.delete(id);
    }
    for (const peer of this.peers.values()) peer.channel.scrubPendingGuarded?.();
    for (const [channel, timer] of this.drainingChannels) {
      channel.scrubPendingGuarded?.();
      if ((channel.bufferedAmount ?? 0) === 0) { clearTimeout(timer); this.drainingChannels.delete(channel); }
    }
  }
  private sendFrame(text: string, wireGuard?: WsWireGuard, handoffOnClose = false): void {
    if (this.closed) throw new Error('AGENT_NET_SOCKET_CLOSED');
    if (wireGuard && !isWsWireGuardAuthorized(wireGuard)) {
      if (wireGuard.replacement === null) return;
      text = wireGuard.replacement;
      wireGuard = undefined;
      handoffOnClose = true;
    }
    if (byteLength(text) > MAX_FRAME_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
    const frame = JSON.parse(text) as Envelope;
    if (frame.v !== PROTOCOL_VERSION) throw new Error('VERSION_MISMATCH');
    if (!this.ready) {
      if (frame.kind !== 'hello') return;
      this.localHello = frame.payload as HelloPayload; this.ready = true;
      if (!this.options.client.delegation) this.uplink?.presence(this.localHello.remoteControlEnabled, this.localHello.capabilities ?? [], this.localHello);
      this.acknowledgeHello();
      for (const [id, view] of this.roster) if (!this.isSelfPeer(id)) {
        if (!this.openingRelay && !this.peers.has(id) && !this.dialing.has(id) && !this.lanCandidates.has(id) && !(view.online && this.memberAccepted(id))) {
          this.presence(id, false);
        }
        this.dialOnline(id, view);
      }
      this.arrived();
      for (const peer of this.peers.values()) {
        if (peer.info) this.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: peer.info });
        this.sendPresence(peer);
      }
      for (const id of this.lanCandidates.keys()) if (!this.peers.has(id)) {
        void this.dial(id).catch(() => { if (!this.openingRelay && !this.peers.has(id) && !this.roster.get(id)?.online) this.presence(id, false); });
      }
      this.syncRecoveryCheck();
      return;
    }
    if (frame.kind === 'ping') { this.deliver({ v: PROTOCOL_VERSION, kind: 'pong' }); return; }
    if (frame.kind === 'presence-set') {
      this.localHello = { ...this.localHello!, ...(frame.payload as object) };
      if (!this.options.client.delegation) this.uplink?.presence(this.localHello.remoteControlEnabled, this.localHello.capabilities ?? [], this.localHello);
      for (const peer of this.peers.values()) this.sendPresence(peer);
      return;
    }
    if (frame.kind === 'notify') {
      if (this.notifyQueue.length >= NOTIFY_QUEUE_LIMIT) { this.reject(frame, 'BACKPRESSURE'); return; }
      this.notifyQueue.push(frame);
      if (!this.notifying) void this.drainNotifications();
      return;
    }
    if (!ROUTED_KINDS.has(frame.kind)) return;
    this.route(frame, wireGuard, handoffOnClose);
  }
  private async drainNotifications(): Promise<void> {
    this.notifying = true;
    try {
      while (!this.closed && this.notifyQueue.length > 0) await this.notify(this.notifyQueue.shift()!);
    } finally { this.notifying = false; }
  }
  private async notify(frame: Envelope): Promise<void> {
    if (!this.uplink?.notifications || !this.options.bindings.notify) return;
    try {
      const payload = frame.payload as import('@cindy/device-link-protocol').NotifyPayload;
      if (!payload || !['session-done', 'session-error', 'session-needs-reply'].includes(payload.category)
        || typeof payload.title !== 'string' || typeof payload.deepLink !== 'string' || payload.deepLink.length > 512
        || typeof payload.collapseId !== 'string') throw new Error('INVALID_NOTIFICATION');
      const recipients = [...this.roster.values()].filter(v => v.notificationKey && this.authorized(v.certificate.deviceId)
        && (!payload.targetDeviceId || v.certificate.deviceId === payload.targetDeviceId));
      let failed = false;
      for (const recipient of recipients.slice(0, 256)) {
        this.options.assertCurrent?.();
        if (this.closed || this.notificationAbort.signal.aborted) return;
        try { await this.options.bindings.notify(recipient, payload, this.notificationAbort.signal, this.options.client); }
        catch { failed = true; }
      }
      if (failed && !this.closed) this.reject(frame, 'NOTIFICATION_DELIVERY_FAILED');
    } catch {
      if (!this.closed) this.reject(frame, 'NOTIFICATION_DELIVERY_FAILED');
    }
  }
  private route(frame: Envelope, wireGuard?: WsWireGuard, handoffOnClose = false): void {
    if (wireGuard && !isWsWireGuardAuthorized(wireGuard)) {
      if (wireGuard.replacement === null) return;
      frame = JSON.parse(wireGuard.replacement) as Envelope;
      wireGuard = undefined;
      handoffOnClose = true;
    }
    const unscoped = !this.options.client.delegation && frame.sharedTask === undefined && frame.providerShare === undefined && frame.deviceShare === undefined;
    let id = frame.dst;
    const own = this.ownDelegation;
    if (this.options.client.delegation) {
      const projected = own && scopedFrame(own, frame, 'guest', frame.dst);
      if (!projected) { this.reject(frame, 'FORBIDDEN'); return; }
      frame = projected; id = projected.dst;
    } else if (frame.sharedTask !== undefined || frame.providerShare !== undefined || frame.deviceShare !== undefined) {
      const match = [...this.delegations].find(([, d]) => this.authorized('guest:' + d.id) && frameMatchesDelegation(d, frame));
      const projected = match && scopedFrame(match[1], frame, 'host', this.deviceId);
      if (!match || !projected) { this.reject(frame, 'FORBIDDEN'); return; }
      id = match[0]; frame = projected;
    }
    if (!id || !this.authorized(id)) { this.reject(frame, 'DEVICE_OFFLINE'); return; }
    const resend = frame.kind === 'link-open' && !!frame.id && this.sentRequests.has(frame.id);
    if (frame.id && ['invoke', 'link-open'].includes(frame.kind)) {
      const now = performance.now();
      for (const [request, item] of this.sentRequests) {
        if (now - item.at <= 15 * 60_000) break;
        this.sentRequests.delete(request);
      }
      for (const [peer, last] of this.lastLinkOpens) if (!this.sentRequests.has(last.id)) this.lastLinkOpens.delete(peer);
      if (!resend) {
        const existed = this.sentRequests.delete(frame.id);
        if (!existed && this.sentRequests.size >= 10_000) { this.reject(frame, 'BACKPRESSURE'); return; }
        this.sentRequests.set(frame.id, {
          peer: id,
          at: now,
          ...(frame.dst !== undefined ? { dst: frame.dst } : {}),
          ...(frame.sharedTask !== undefined ? { sharedTask: frame.sharedTask } : {}),
          ...(frame.providerShare !== undefined ? { providerShare: frame.providerShare } : {}),
          ...(frame.deviceShare !== undefined ? { deviceShare: frame.deviceShare } : {}),
        });
      }
      if (frame.kind === 'link-open' && unscoped && this.lastLinkOpens.get(id)?.id !== frame.id) this.lastLinkOpens.set(id, { id: frame.id });
    }
    const peer = this.peers.get(id);
    if (peer) { this.write(peer, frame, resend, wireGuard, handoffOnClose); return; }
    const bytes = byteLength(JSON.stringify(frame));
    const queue = this.pending.get(id) ?? [];
    if (queue.length >= 64 || this.bufferedAmount + bytes > MAX_CHANNEL_PENDING_BYTES) { if (!resend) this.reject(frame, 'BACKPRESSURE'); return; }
    queue.push({ frame, bytes, resend, ...(wireGuard ? { wireGuard } : {}), ...(handoffOnClose ? { handoffOnClose: true } : {}) }); this.pending.set(id, queue); this.pendingBytes += bytes;
    if (this.dialing.has(id) || ((this.pendingRecoveryPeers.has(id) || this.pendingInitialRetryPeers.has(id)) && this.redials.has(id))) return;
    void this.dial(id).catch(() => undefined);
  }
  private reject(frame: Envelope, code: string, neverWritten = this.neverWrittenFrames([{ frame }])): void {
    if (frame.id && ['invoke', 'link-open'].includes(frame.kind)) this.sentRequests.delete(frame.id);
    this.deliver({ v: PROTOCOL_VERSION, kind: 'relay-error', ...(frame.id ? { id: frame.id } : {}),
      ...(frame.sharedTask ? { sharedTask: frame.sharedTask } : {}), ...(frame.providerShare ? { providerShare: frame.providerShare } : {}),
      ...(frame.deviceShare ? { deviceShare: frame.deviceShare } : {}),
      payload: { code, message: code, ...(frame.dst ? { dst: frame.dst } : {}),
        ...(neverWritten ? { neverWritten } : {}) } } as Envelope);
  }
  private tracksWrites(): boolean { return this.options.client.delegation?.kind === 'shared-task'; }
  private noteWritten(id: string): void {
    if (this.tracksWrites() && this.writtenRequests.size < MAX_WRITTEN_REQUESTS) this.writtenRequests.add(id);
  }
  private neverWrittenFrames(queue: readonly { frame: Envelope }[]): Record<string, number> | undefined {
    if (!this.tracksWrites()) return undefined;
    const frames: Record<string, number> = {};
    if (this.writtenRequests.size >= MAX_WRITTEN_REQUESTS) return frames;
    for (const { frame } of queue) {
      if (frame.kind === 'invoke' && frame.id && !this.writtenRequests.has(frame.id)) frames[frame.id] = (frames[frame.id] ?? 0) + 1;
    }
    return frames;
  }
  private trackDrainingChannel(channel: PeerChannel): void {
    if (this.closed || (channel.bufferedAmount ?? 0) === 0 || this.drainingChannels.has(channel)) return;
    const dropDraining = setTimeout(() => { this.drainingChannels.delete(channel); }, 2_500);
    this.drainingChannels.set(channel, dropDraining);
    unrefTimer(dropDraining);
  }
  private adopt(channel: PeerChannel, outbound: boolean): void {
    const deviceId = this.deviceForKey(channel.remoteId);
    if (this.closed || !deviceId) { channel.close(); return; }
    const previous = this.peers.get(deviceId);
    const preferredOutbound = this.deviceId < deviceId;
    const now = performance.now();
    const takeover = previous && !outbound && now - previous.since >= REDIAL_TAKEOVER_MS;
    const crossed = previous && previous.outbound !== outbound && outbound !== preferredOutbound && !takeover;
    const incoming = previous && !outbound && !this.options.client.delegation && !this.delegations.has(deviceId)
      && previous.channel.path?.() === 'relay' && previous.info?.remoteControlEnabled !== false
      && this.roster.get(deviceId)?.remoteControlEnabled !== false && !!this.options.shouldProbeControllerOpen;
    const confirmed = previous?.lastControllerDataAt !== undefined;
    const established = incoming && !crossed && (confirmed || now - previous.since >= 2 * REDIAL_FIRST_MS);
    const trackRedial = incoming && (confirmed || this.options.shouldProbeControllerOpen?.(deviceId));
    const repeated = previous?.declinedRedialAt !== undefined && now - previous.declinedRedialAt >= 2 * REDIAL_FIRST_MS;
    const redial = trackRedial && (previous.relayOffline || repeated || (crossed && this.controllerQuiet(previous, now)));
    const recover = established || redial ? this.controllerRedial?.(deviceId) : undefined;
    const crossedRetry = crossed && !outbound && !recover && this.canReplaceSilentRelay(previous, channel, now);
    const peerRedialed = takeover || !!recover || crossedRetry;
    const retired = crossed && !peerRedialed;
    const peer: Peer = { deviceId, key: channel.remoteId, channel, outbound, since: now, connection: ++this.connections };
    let closed = false;
    channel.onStreamReset?.((surviving) => {
      if (this.closed) return;
      const recovered: { frame: Envelope; bytes: number; resend?: boolean; wireGuard?: WsWireGuard; handoffOnClose?: boolean }[] = [];
      for (const item of surviving) {
        if (item.bytes.length <= 4) continue;
        try {
          const raw = decodeUtf8(item.bytes.subarray(4));
          const frame = JSON.parse(raw) as Envelope;
          recovered.push({
            frame,
            bytes: item.bytes.length - 4,
            ...(item.resend ? { resend: true } : {}),
            ...(item.guard?.wireGuard ? { wireGuard: item.guard.wireGuard } : {}),
            ...(item.handoffOnClose ? { handoffOnClose: true } : {}),
          });
        } catch {
        }
      }
      if (this.peers.get(deviceId) === peer) {
        this.peers.delete(deviceId);
        this.lan?.syncPeers?.();
        this.syncRecoveryCheck();
        this.initialDialFailures.set(deviceId, INITIAL_ONLINE_DIAL_RETRY_FAILURES);
        this.pendingInitialRetryPeers.delete(deviceId);
        this.presence(deviceId, false);
        this.options.onPathChanged?.(deviceId, null);
        if (performance.now() - peer.since >= REDIAL_MAX_MS) this.redialSteps.delete(deviceId);
        this.pendingRedialAttempts.delete(deviceId);
        if (recovered.length > 0) {
          if (this.authorized(deviceId)) {
            const existing = this.pending.get(deviceId) ?? [];
            let added = 0;
            for (const entry of recovered) added += entry.bytes;
            this.pending.set(deviceId, [...recovered, ...existing]);
            this.pendingBytes += added;
            this.pendingRecoveryPeers.add(deviceId);
          } else {
            for (const entry of recovered) {
              if (!entry.resend) this.reject(entry.frame, this.unavailableCode(deviceId));
            }
          }
        }
        if (this.pending.has(deviceId)) {
          if (this.dialing.has(deviceId)) {
            void this.dialing.get(deviceId)!.catch(() => {
              if (!this.closed && !this.peers.has(deviceId) && !this.pending.has(deviceId) && !this.redials.has(deviceId)) {
                this.pendingRecoveryPeers.delete(deviceId);
                this.scheduleRedial(deviceId);
              }
            });
            return;
          }
          void this.dial(deviceId).catch(() => {
            if (!this.closed && !this.peers.has(deviceId) && !this.pending.has(deviceId)) {
              this.pendingRecoveryPeers.delete(deviceId);
              if (!this.redials.has(deviceId)) this.scheduleRedial(deviceId);
            }
          });
        } else {
          this.pendingRecoveryPeers.delete(deviceId);
          this.scheduleRedial(deviceId);
        }
      } else {
        const live = this.peers.get(deviceId);
        if (live) {
          for (const entry of recovered) {
            this.write(live, entry.frame, entry.resend, entry.wireGuard, entry.handoffOnClose);
          }
        } else if (recovered.length > 0) {
          if (this.authorized(deviceId) && (this.roster.get(deviceId)?.online || this.dialing.has(deviceId))) {
            const existing = this.pending.get(deviceId) ?? [];
            let added = 0;
            for (const entry of recovered) added += entry.bytes;
            this.pending.set(deviceId, [...recovered, ...existing]);
            this.pendingBytes += added;
            this.pendingRecoveryPeers.add(deviceId);
            if (!this.dialing.has(deviceId)) {
              void this.dial(deviceId).catch(() => {
                if (!this.pending.has(deviceId)) {
                  this.pendingRecoveryPeers.delete(deviceId);
                  if (!this.redials.has(deviceId)) this.scheduleRedial(deviceId);
                }
              });
            }
          } else {
            for (const entry of recovered) {
              if (!entry.resend) this.reject(entry.frame, this.unavailableCode(deviceId));
            }
          }
        }
      }
    });
    channel.onClose(() => {
      closed = true;
      this.clearOpenCheck(peer);
      this.trackDrainingChannel(channel);
      const key = this.sessionKeys.get(deviceId), attached = key === undefined ? undefined : this.sessions.get(key);
      const replaced = this.peers.get(deviceId) !== undefined && this.peers.get(deviceId) !== peer;
      if (attached?.peer === peer) attached.session.dispose(replaced ? 'SESSION_REPLACED' : 'DEVICE_OFFLINE');
      if (this.peers.get(deviceId) !== peer) return;
      this.peers.delete(deviceId);
      this.lan?.syncPeers?.();
      this.initialDialFailures.set(deviceId, INITIAL_ONLINE_DIAL_RETRY_FAILURES);
      this.pendingInitialRetryPeers.delete(deviceId);
      this.presence(deviceId, false); this.options.onPathChanged?.(deviceId, null);
      if (performance.now() - peer.since >= REDIAL_MAX_MS) this.redialSteps.delete(deviceId);
      this.scheduleRedial(deviceId);
      this.syncRecoveryCheck();
    });
    if (!retired && !closed) {
      this.peers.set(deviceId, peer);
      this.hadConnectedPeer = true;
      this.clearRecoveryCheck();
      if (previous) {
        previous.channel.close();
        this.trackDrainingChannel(previous.channel);
      }
      const savedPreference = this.peerPathPreferences.get(deviceId);
      if (savedPreference) channel.setPathPreference?.(savedPreference);
      channel.onAdopted?.();
    }
    const framesByStream = new Map<number, Frames>();
    channel.onData((bytes, streamId = 0) => {
      const current = this.peers.get(deviceId);
      if (!current || !this.authorized(deviceId)
        || current !== peer && this.deviceForKey(peer.key) !== deviceId) { channel.close(); return; }
      if (bytes.length) this.notePeerReceived(peer);
      let frames = framesByStream.get(streamId);
      if (!frames) {
        if (framesByStream.size >= 16) {
          const oldest = framesByStream.keys().next().value;
          if (oldest !== undefined) framesByStream.delete(oldest);
        }
        frames = new Frames();
        framesByStream.set(streamId, frames);
      }
      try { frames.push(bytes, (frame) => {
        if (this.peers.get(deviceId) !== peer && frame.kind === 'presence-changed') return;
        this.fromPeer(peer, frame);
      }); } catch { channel.close(); }
    });
    if (closed) {
      if (outbound && !this.peers.has(deviceId)) throw new Error('CONNECTION_CLOSED');
      return;
    }
    if (retired) {
      if (!outbound && (trackRedial || this.servingController(previous))) previous.declinedRedialAt ??= now;
      channel.close();
      return;
    }
    channel.onDrain?.(() => {
      if (this.peers.get(deviceId) !== peer || !this.drainArmed || this.bufferedAmount > DRAIN_LOW_WATER_BYTES) return;
      this.drainArmed = false;
      this.emit('drain');
    });
    this.pendingRedialAttempts.delete(deviceId);
    this.pendingRecoveryPeers.delete(deviceId);
    this.initialDialFailures.delete(deviceId);
    this.pendingInitialRetryPeers.delete(deviceId);
    this.dialFailures.delete(deviceId);
    this.attachSession(deviceId, peer);
    if (recover) queueMicrotask(() => {
      if (!this.closed && this.peers.get(deviceId) === peer && this.authorized(deviceId)
        && this.roster.get(deviceId)?.remoteControlEnabled !== false && peer.info?.remoteControlEnabled !== false
        && (established || confirmed || this.options.shouldProbeControllerOpen?.(deviceId))) recover();
    });
    this.sendPresence(peer);
    for (const item of this.pending.get(deviceId) ?? []) {
      this.pendingBytes -= item.bytes;
      this.write(peer, item.frame, item.resend, item.wireGuard, item.handoffOnClose);
    }
    this.pending.delete(deviceId);
    if (previous && !outbound && (peerRedialed || !previous.outbound || previous.info || previous.confirmedLinkOpen)) {
      this.reportLostLinkOpen(deviceId, (connection) => connection === previous.connection);
    } else if (!previous) {
      this.reportLostLinkOpen(deviceId, (connection) => connection !== peer.connection);
    }
    const direct = channel.directAddress?.();
    if (direct) this.options.onDirectAddress?.(deviceId, direct);
    this.options.onPathChanged?.(deviceId, channel.path?.() ?? null);
    this.lan?.syncPeers?.();
    channel.onPathChange?.((path) => {
      if (this.peers.get(deviceId) !== peer) return;
      this.lan?.syncPeers?.();
      const updated = channel.directAddress?.();
      if (updated) this.options.onDirectAddress?.(deviceId, updated);
      this.options.onPathChanged?.(deviceId, path);
    });
  }
  private presenceRoute(peer: Peer): 'session' | 'frame' | 'wait' {
    if (peer.presenceFrames || !this.sessionConfig || !peer.channel.declareSessions || this.sessionScope(peer.deviceId)?.role !== 'both') return 'frame';
    const key = this.sessionKeys.get(peer.deviceId), attached = key === undefined ? undefined : this.sessions.get(key);
    if (attached?.peer === peer) return peer.channel.sessionFeatures?.().includes(SESSION_PRESENCE_FEATURE) ? 'session' : 'frame';
    return 'wait';
  }
  private sendPresence(peer: Peer): void {
    const route = this.presenceRoute(peer);
    if (route === 'wait') {
      if (peer.presenceWait) return;
      peer.presenceWait = setTimeout(() => {
        peer.presenceWait = undefined;
        if (this.closed || this.peers.get(peer.deviceId) !== peer) return;
        if (this.presenceRoute(peer) === 'wait') peer.presenceFrames = true;
        this.sendPresence(peer);
      }, PRESENCE_DECLARATION_WAIT_MS);
      unrefTimer(peer.presenceWait);
      return;
    }
    if (route === 'session') {
      try { this.sessions.get(this.sessionKeys.get(peer.deviceId)!)!.session.presence(this.info()); }
      catch { }
      return;
    }
    this.write(peer, { v: PROTOCOL_VERSION, kind: 'presence-changed', payload: this.info() });
  }
  private peerPresence(peer: Peer, value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const reported = value as PresenceSnapshot, view = this.roster.get(peer.deviceId);
    peer.info = { ...reported, deviceName: view?.name ?? reported.deviceName, selfName: reported.selfName ?? reported.deviceName,
      deviceId: peer.deviceId, online: true, lastSeenAt: Date.now() };
    this.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: peer.info });
  }
  private write(peer: Peer, frame: Envelope, resend = false, wireGuard?: WsWireGuard, handoffOnClose = false): void {
    if (wireGuard && !isWsWireGuardAuthorized(wireGuard)) {
      if (wireGuard.replacement === null) return;
      try { frame = JSON.parse(wireGuard.replacement) as Envelope; }
      catch { return; }
      wireGuard = undefined;
      handoffOnClose = true;
    }
    const d = this.options.client.delegation ? this.ownDelegation : this.delegations.get(peer.deviceId);
    if (this.options.client.delegation && !d) return;
    const encodeFramed = (candidate: Envelope): Uint8Array | null => {
      if (d) {
        const projected = scopedFrame(d, candidate, this.options.client.delegation ? 'guest' : 'host', this.options.client.delegation ? peer.deviceId : this.deviceId);
        if (!projected) return null;
        candidate = projected;
      }
      const encoded = utf8(JSON.stringify(candidate));
      if (encoded.length > MAX_FRAME_BYTES) return null;
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, encoded.length, false);
      return concatBytes([len, encoded]);
    };
    if (d) {
      const projected = scopedFrame(d, frame, this.options.client.delegation ? 'guest' : 'host', this.options.client.delegation ? peer.deviceId : this.deviceId);
      if (!projected) return;
      frame = projected;
    }
    const body = utf8(JSON.stringify(frame));
    if (body.length > MAX_FRAME_BYTES) { this.reject(frame, 'PAYLOAD_TOO_LARGE'); return; }
    if (this.bufferedAmount + body.length + 4 > MAX_CHANNEL_PENDING_BYTES) {
      if (resend) return;
      if (frame.id) this.sentRequests.delete(frame.id);
      this.reject(frame, 'BACKPRESSURE'); return;
    }
    const prefix = new Uint8Array(4); new DataView(prefix.buffer).setUint32(0, body.length, false);
    let channelGuard: PeerChannelSendGuard | undefined;
    if (wireGuard) {
      let replacementBytes: Uint8Array | null = null;
      if (wireGuard.replacement !== null) {
        try {
          replacementBytes = encodeFramed(JSON.parse(wireGuard.replacement) as Envelope);
        } catch {
          replacementBytes = null;
        }
      }
      channelGuard = createChannelSendGuard(wireGuard, replacementBytes);
    }
    if (frame.kind === 'invoke' && frame.id) this.noteWritten(frame.id);
    try {
      if (channelGuard || resend || handoffOnClose) peer.channel.send(concatBytes([prefix, body]), channelGuard, resend, handoffOnClose);
      else peer.channel.send(concatBytes([prefix, body]));
      if (frame.kind === 'link-open') this.noteLinkOpenWrite(frame, peer);
      if (this.bufferedAmount > DRAIN_LOW_WATER_BYTES) this.drainArmed = true;
    }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BACKPRESSURE')) throw error;
      if (resend) return;
      if (frame.id) this.sentRequests.delete(frame.id);
      this.reject(frame, 'BACKPRESSURE');
    }
  }
  private reportLostLinkOpen(deviceId: string, lost: (connection: number) => boolean): void {
    const last = this.lastLinkOpens.get(deviceId);
    if (!last || last.via === undefined || !lost(last.via) || !this.sentRequests.has(last.id)) return;
    this.lastLinkOpens.delete(deviceId);
    this.deliver({ v: PROTOCOL_VERSION, kind: 'relay-error', id: last.id,
      payload: { code: LINK_OPEN_LOST, message: 'link-open written to a replaced connection', dst: deviceId } } as Envelope);
  }
  private servingController(peer: Peer): boolean {
    return this.localHello?.remoteControlEnabled === true && peer.info?.remoteControlEnabled === false;
  }
  private canReplaceSilentRelay(peer: Peer, channel: PeerChannel, now: number): boolean {
    const id = peer.deviceId;
    if (peer.declinedRedialAt === undefined || this.options.client.delegation || this.delegations.has(id)
      || peer.channel.path?.() !== 'relay' || channel.path?.() !== 'relay' || !this.authorized(id)
      || peer.channel.usesSharedRelay?.() === false || channel.usesSharedRelay?.() === false) return false;
    const last = this.lastLinkOpens.get(id);
    const waiting = last?.via === peer.connection && this.sentRequests.get(last.id)?.peer === id;
    const opening = (waiting || peer.openAnsweredElsewhere) && peer.lastControllerDataAt === undefined
      && this.options.shouldProbeControllerOpen?.(id)
      && peer.info?.remoteControlEnabled !== false && this.roster.get(id)?.remoteControlEnabled !== false;
    if (!opening && !this.servingController(peer)) return false;
    const rtt = this.peerSnapshot(id, 'passive')?.rttMs;
    const quietMs = rtt != null && rtt > 0 ? Math.max(REDIAL_FIRST_MS, 4 * rtt) : 2 * REDIAL_FIRST_MS;
    return now - peer.declinedRedialAt >= quietMs;
  }
  private controllerQuiet(peer: Peer, now: number): boolean {
    if (peer.lastControllerDataAt === undefined) return false;
    const rtt = this.peerSnapshot(peer.deviceId, 'passive')?.rttMs;
    return rtt != null && rtt > 0 && now - peer.lastControllerDataAt >= Math.max(REDIAL_FIRST_MS, 4 * rtt);
  }
  private notePeerReceived(peer: Peer): void {
    if (peer.lastControllerDataAt !== undefined) peer.lastControllerDataAt = performance.now();
    if (peer.openAnsweredElsewhere) peer.openAnsweredElsewhere = false;
    if (peer.relayOffline) peer.relayOffline = false;
    if (peer.declinedRedialAt !== undefined) peer.declinedRedialAt = undefined;
    if (!peer.controllerWait) return;
    peer.controllerWait = undefined;
    this.clearOpenCheck(peer);
  }
  private clearOpenCheck(peer?: Peer): void {
    if (!this.openCheck || (peer && this.openCheck.peer !== peer)) return;
    clearTimeout(this.openCheck.timer);
    this.openCheck = undefined;
  }
  private noteLinkOpenWrite(frame: Envelope, peer: Peer): void {
    const id = peer.deviceId, last = this.lastLinkOpens.get(id);
    if (!last || last.id !== frame.id || last.via === peer.connection) return;
    last.via = peer.connection;
    peer.openAnsweredElsewhere = false;
    if (!this.options.shouldProbeControllerOpen || !this.uplink || peer.channel.path?.() !== 'relay'
      || peer.channel.usesSharedRelay?.() === false) return;
    peer.controllerWait = { start: performance.now(), generation: this.generation };
    this.checkControllerOpen(id);
  }
  checkControllerOpen(id: string): void {
    const peer = this.peers.get(id), last = this.lastLinkOpens.get(id), uplink = this.uplink;
    const wait = peer?.controllerWait;
    if (!peer || !last || !uplink || !wait || wait.generation !== this.generation || last.via !== peer.connection
      || !this.options.shouldProbeControllerOpen?.(id) || performance.now() - this.lastControllerProbe < 30_000) return;
    const { start } = wait;
    this.clearOpenCheck();
    const rtt = () => Math.max(this.peerSnapshot(id, 'passive')?.rttMs ?? 0, uplink.relayRttMs ?? 0);
    const current = () => peer.controllerWait === wait && !this.closed && this.uplink === uplink && this.peers.get(id) === peer
      && this.lastLinkOpens.get(id) === last && this.sentRequests.has(last.id) && this.authorized(id)
      && peer.channel.path?.() === 'relay' && peer.channel.usesSharedRelay?.() !== false
      && this.options.shouldProbeControllerOpen?.(id) === true && performance.now() - start < 15_000;
    const check = () => {
      if (this.openCheck?.peer !== peer) return;
      this.clearOpenCheck();
      if (!current() || performance.now() - this.lastControllerProbe < 30_000) return;
      const remaining = Math.max(4000, 4 * rtt()) - (performance.now() - start);
      if (remaining > 0) { arm(remaining); return; }
      if (this.transport?.relayRoute?.()?.via === 'udp') return;
      uplink.probeRelay?.({
        rttMs: rtt(),
        allowRecovery: () => current() && performance.now() - start >= 4 * rtt()
          && this.peers.size === 1 && this.sentRequests.size === 1
          && !this.pending.size && !this.dialing.size && !this.bufferedAmount && !this.sessionKeys.has(id)
          && this.transport?.relayRoute?.()?.via !== 'udp',
        onResult: result => {
          if (result === 'started') this.lastControllerProbe = performance.now();
          this.options.onControllerProbe?.(result, Math.round(performance.now() - start));
        },
      });
    };
    const arm = (ms: number) => {
      if (ms + performance.now() - start >= 15_000) return;
      const timer = setTimeout(check, Math.ceil(ms));
      this.openCheck = { peer, timer };
      unrefTimer(timer);
    };
    arm(Math.max(0, Math.max(4000, 4 * rtt()) - (performance.now() - start)));
  }
  private info(): PresenceSnapshot {
    return { ...this.localHello, deviceId: this.deviceId, deviceName: this.localHello?.deviceName ?? '',
      platform: this.localHello?.platform ?? '', appVersion: this.localHello?.appVersion ?? '', online: true,
      remoteControlEnabled: this.localHello?.remoteControlEnabled ?? false, busy: this.localHello?.busy ?? false, lastSeenAt: Date.now() };
  }
  private presence(deviceId: string, online: boolean): void {
    if (this.options.client.delegation || this.delegations.has(deviceId) || deviceId.startsWith('guest:')) return;
    if (deviceId === this.deviceId) return;
    const view = this.roster.get(deviceId);
    this.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId, deviceName: view?.name ?? '', selfName: view?.selfName,
      online, remoteControlEnabled: online && (view?.remoteControlEnabled ?? false),
      ...(online && typeof view?.remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled: view.remoteDesktopEnabled } : {}),
      platform: view?.platform ?? '', app: view?.app,
      appVersion: view?.appVersion ?? '', busy: online && !!view?.busy, lastSeenAt: view?.lastSeenAt ?? Date.now() } });
  }
  private fromPeer(peer: Peer, frame: Envelope): void {
    const d = this.options.client.delegation ? this.ownDelegation : this.delegations.get(peer.deviceId);
    if (this.options.client.delegation && !d) return;
    if (d && frame.kind === 'presence-changed') return;
    if (frame.kind === 'presence-changed') {
      const reported = frame.payload as PresenceSnapshot, view = this.roster.get(peer.deviceId);
      peer.info = { ...reported, app: reported.app ?? view?.app ?? peer.info?.app,
        deviceName: view?.name ?? reported.deviceName, selfName: reported.selfName ?? reported.deviceName,
        deviceId: peer.deviceId, online: true, lastSeenAt: Date.now() };
      this.deliver({ ...frame, payload: peer.info });
      return;
    }
    if (frame.kind === 'relay-error') {
      const request = frame.id ? this.sentRequests.get(frame.id) : undefined;
      if (!frame.id || !request || request.peer !== peer.deviceId) return;
      this.sentRequests.delete(frame.id);
      this.deliver({ ...frame, sharedTask: request.sharedTask, providerShare: request.providerShare, deviceShare: request.deviceShare,
        src: peer.deviceId, payload: { ...(frame.payload as object), dst: request.dst } }); return;
    }
    if (d) {
      const projected = scopedFrame(d, frame, this.options.client.delegation ? 'host' : 'guest', this.options.client.delegation ? peer.deviceId : this.deviceId);
      if (!projected) return;
      if (frame.id && ['invoke-result', 'link-accept'].includes(frame.kind)) this.sentRequests.delete(frame.id);
      this.deliver(projected); return;
    }
    if (frame.sharedTask !== undefined || frame.providerShare !== undefined || frame.deviceShare !== undefined) return;
    if (!ROUTED_KINDS.has(frame.kind) || frame.dst !== this.deviceId) return;
    if (CONTROL_KINDS.has(frame.kind) && !this.localHello?.remoteControlEnabled) {
      this.route({ v: PROTOCOL_VERSION, kind: 'relay-error', id: frame.id, dst: peer.deviceId, payload: {
        code: 'REMOTE_DISABLED', message: 'REMOTE_DISABLED', dst: this.deviceId,
      } } as Envelope); return;
    }
    if (frame.kind === 'link-accept' && frame.id && this.sentRequests.get(frame.id)?.peer === peer.deviceId) {
      const last = this.lastLinkOpens.get(peer.deviceId);
      const current = this.peers.get(peer.deviceId);
      if (last?.id === frame.id && current && last.via === current.connection) {
        if (current === peer) {
          peer.confirmedLinkOpen = true;
          if (this.options.shouldProbeControllerOpen) peer.lastControllerDataAt = performance.now();
        } else if (this.options.shouldProbeControllerOpen) {
          current.openAnsweredElsewhere = true;
        }
      }
    }
    if (frame.id && ['invoke-result', 'link-accept'].includes(frame.kind)) this.sentRequests.delete(frame.id);
    this.deliver({ ...frame, src: peer.deviceId });
  }
  private deliver(frame: Envelope): void {
    if (this.closed || !this.ready) return;
    if (frame.kind === 'presence-changed') {
      const { deviceId, online } = frame.payload as PresenceSnapshot;
      this.announcedPresence.set(deviceId, online);
    }
    this.emit('message', { toString: () => JSON.stringify(frame) });
  }
  private closeOnIdentityRefusal(reason: string): void {
    this.close(this.identityRefusalCode(reason));
  }
  private identityRefusalCode(reason: string): number {
    const handled = this.options.onIdentityRefused?.(reason) === true;
    return reason === 'AGENT_NET_CLOSED_4410' && !handled ? 4410 : 1006;
  }
  private async confirmRevocation(): Promise<'DEVICE_REVOKED' | 'PROOF_INVALID' | 'CERTIFICATE_INVALID' | 'DEVICE_UNKNOWN' | null> {
    try { await this.options.client.directory?.(AbortSignal.timeout(3_000)); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'DEVICE_REVOKED' || code === 'PROOF_INVALID' || code === 'CERTIFICATE_INVALID' || code === 'DEVICE_UNKNOWN') {
        return code;
      }
      return null;
    }
    return null;
  }
  close(code = 1000): void { this.closeWithCode(code); }
  private closeWithCode(code: number | Promise<number>): void {
    if (this.closed) return;
    this.closed = true; this.generation++;
    this.clearRecoveryCheck();
    clearTimeout(this.openTimer);
    clearTimeout(this.executorExpiry);
    for (const timer of this.drainingChannels.values()) clearTimeout(timer);
    this.notificationAbort.abort(); this.notifyQueue = [];
    for (const timer of this.redials.values()) clearTimeout(timer);
    this.redials.clear();
    this.clearOpenCheck();
    this.lan?.close(); this.lan = null; this.lanCandidates.clear(); this.rememberedCandidates.clear(); this.openingRelay = null; this.connectingRelay = null;
    if (this.directoryRefresh) clearInterval(this.directoryRefresh); this.directoryRefresh = undefined;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null; this.relayConnectAttempts = 0; this.lastRelayConnectMs = null; this.uplink?.close(); this.uplink = null;
    clearTimeout(this.switchTimer);
    this.closeRetiredUplinks();
    for (const peer of this.peers.values()) { if (peer.presenceWait) clearTimeout(peer.presenceWait); peer.channel.close(); }
    this.peers.clear(); this.drainingChannels.clear(); this.pending.clear(); this.pendingRedialAttempts.clear(); this.pendingRecoveryPeers.clear(); this.initialDialFailures.clear(); this.pendingInitialRetryPeers.clear(); this.pendingBytes = 0; this.sentRequests.clear(); this.writtenRequests.clear();
    const transportClosed = this.transport?.close() ?? Promise.resolve();
    this.observeShutdown(transportClosed, this.dialing.values());
    void Promise.all([transportClosed.catch(() => undefined), code]).then(([, status]) => this.emit('close', status, ''));
  }
  terminate(): void { this.close(1006); }
}
