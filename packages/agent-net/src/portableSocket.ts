import { SocketEvents } from './socketEvents.js';
import { concatBytes, decodeUtf8, keyHex, utf8 } from './portableBytes.js';
import type { PeerRule, PortableSocketOptions, SocketClient, SocketDiscovery, SocketUplink } from './socketPorts.js';
import {
  CONTROL_KINDS, MAX_FRAME_BYTES, PROTOCOL_VERSION, ROUTED_KINDS, SERVER_CAPABILITY_NOTIFY,
  SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY,
  type Envelope, type HelloPayload, type PresenceSnapshot,
} from '@cindy/device-link-protocol';
import { computeDuplicateIdentityCooldownMs, LINK_OPEN_LOST, type WsLike, type WsWireGuard } from '@cindy/device-link';
import { CERT_LIFETIME_MS, delegationEndpointCertificate, delegationVisibleTo, type Delegation, type DeviceView } from '@cindy/agent-net-protocol';
import { frameMatchesDelegation, scopedFrame, delegatedPeerKey, delegatedPeerTarget, type ScopedPeerTarget } from './scopedRoutes.js';
import { AGENT_NET_SESSION_V2, DRAIN_LOW_WATER_BYTES, MAX_CHANNEL_PENDING_BYTES, type PathPreference, type PeerChannel, type PeerChannelSendGuard, type RelayRoute, type RosterEntry, type SessionWire, type Transport } from './types.js';
import { SessionPeer, type SessionConfig, type SessionRole } from './session/peer.js';
export type { SessionHandlers } from './session/peer.js';

/**
 * `since`: monotonic time this connection was adopted; `connection`: its number among this socket's adopted connections.
 * `presenceWait`: our presence is held back until the peer declares (or not) session support; `presenceFrames`: this peer
 * gets presence as Device Link frames (it did not read it on a session).
 */
interface Peer { deviceId: string; key: string; channel: PeerChannel; outbound: boolean; since: number; connection: number; info?: PresenceSnapshot;
  presenceWait?: ReturnType<typeof setTimeout>; presenceFrames?: boolean; }

/** Simultaneous dials settle within the transport's 3s handshake budget; a redial after this is a new peer endpoint. */
const REDIAL_TAKEOVER_MS = 10_000;
/**
 * A connection to a device of this account ended while the directory still has it online (path lost, NAT rebinding): the
 * dialing side (the lower id, as on a directory update) dials it again after this long, doubling per failed try up to
 * REDIAL_MAX_MS while it stays online. Before (2026-11-17 review) only the next call or directory update dialed: the peer
 * showed offline meanwhile, and with 「仅使用 Agent-Net」 an idle account could stay so.
 */
const REDIAL_FIRST_MS = 1_000;
const REDIAL_MAX_MS = 30_000;
/**
 * A relay connection that lasted this long starts the reconnect backoff over (0.5 s); one that ends sooner keeps doubling it
 * up to 15 s. Before 2026-11-25 every accepted connection started it over, so a relay connection ended right after it opened
 * (a frame this side refuses, a relay that drops it at once) would come back every half second for as long as that lasts.
 */
const RELAY_STABLE_MS = 10_000;
/**
 * The side that does not dial from the directory (the higher id) dials after all when the other side's dial has not
 * arrived this long after it was due, doubling like the redial. The other side dials within a moment of seeing this device
 * online, unless it still holds its end of a connection this device no longer has: this device was killed or restarted
 * without its close reaching the peer, the peer believes it is connected, and a core older than 2026-11-21 never declares
 * an idle connection dead (a newer one does after 30 s of unanswered probes). It then never dials, and neither did this side. The dial from here is what tells it: it takes the new connection over once
 * its own is older than REDIAL_TAKEOVER_MS (`adopt`), and until then drops it, which schedules the next try here.
 * 2026-11-21, a phone killed and started again: the relay-only computer with the lower id stayed offline on the phone for
 * 20 seconds to 15 minutes; the computers with higher ids, which the phone dials, were back at once.
 * A socket that has only just opened does not wait at all: see `arriving`.
 */
const LATE_DIAL_MS = 1_000;
/**
 * Datagrams kept from before the transport existed (`receive`). A dial is a few packets; anything beyond this is traffic of a
 * connection the previous process had, which the new transport would drop anyway.
 */
const EARLY_DATAGRAMS = 32;
/**
 * Budget for dialing a direct UDP address remembered from the previous socket before falling back to the relay. A live LAN
 * peer answers in a few ms (or ~220 ms if the first packet drops); a restarted peer whose port changed falls back quickly
 * instead of waiting out the full 3 s handshake deadline.
 */
const REMEMBERED_CANDIDATE_DIAL_MS = 350;
/**
 * Relayed peer Noise handshake timeout ladder: stays at the transport default (3 s) on normal networks,
 * widening to 6 s and 10 s across redials or when relay RTT is already >= 500 ms (e.g. flight/satellite Wi-Fi).
 */
const RELAY_DIAL_TIMEOUT_LADDER_MS = [3_000, 6_000, 10_000] as const;
const RELAY_DIAL_HIGH_RTT_MS = 500;
/** Declared with session support between devices of one account: presence travels on the session (`presence` message). */
const SESSION_PRESENCE_FEATURE = 'presence-v1';
/**
 * How long a new connection's first presence waits for the peer to declare session support (one round trip, usually far less).
 * A peer that never declares (an older node) then gets the Device Link frame; until then it sees this node as connecting.
 */
const PRESENCE_DECLARATION_WAIT_MS = 1500;
/**
 * Phone pushes waiting while one is being delivered (one recipient at a time). Beyond this the newest is refused BACKPRESSURE.
 * 2026-11-17 review: with no queue a second push made during the first one's HTTP round trips was refused and nobody retried
 * it (the Desktop's dedupe had already counted it as sent); Device Link takes both.
 */
const NOTIFY_QUEUE_LIMIT = 32;

/** Only string device ids count; anything else in a rule from the host is ignored. */
function peerRuleOf(rule: PeerRule): { allowed: Set<string> | null; refused: Set<string> } {
  const ids = (list: readonly unknown[]) => new Set(list.filter((id): id is string => typeof id === 'string'));
  return { allowed: Array.isArray(rule.allowed) ? ids(rule.allowed) : null, refused: Array.isArray(rule.refused) ? ids(rule.refused) : new Set() };
}

/** Node timers can release the event loop; React Native timers are numeric ids. */
function unrefTimer(timer: number | { unref?: () => void }): void {
  if (typeof timer !== 'number') timer.unref?.();
}

/** A bounded length-prefixed stream parser. A malformed peer closes only its own channel. */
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

/** Existing DeviceLinkClient business protocol over authenticated, encrypted Rust streams. */
export class AgentNetSocket extends SocketEvents implements WsLike {
  /**
   * `send()` writes into peer channels backed by async native/WASM transport queues and
   * cannot re-check Main-thread send authorization at an undeferrable commit boundary.
   */
  readonly asyncQueuedSend = true;
  private transport!: Transport;
  private uplink: SocketUplink | null = null;
  private receiveDatagram: ((id: string, data: Uint8Array) => void) | null = null;
  private early: { id: string; data: Uint8Array }[] | null = [];
  private roster = new Map<string, DeviceView>();
  /** Which members of this account's directory this node accepts (restrictPeers); null: all of them. */
  private peerRule: { allowed: Set<string> | null; refused: Set<string> } = { allowed: null, refused: new Set() };
  private delegations = new Map<string, Delegation>();
  private ownDelegation: Delegation | null = null;
  private knownV2 = new Set<string>();
  private peers = new Map<string, Peer>();
  private drainingChannels = new Set<PeerChannel>();
  private dialing = new Map<string, Promise<void>>();
  private readonly redials = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly redialSteps = new Map<string, number>();
  private readonly pendingRedialAttempts = new Map<string, number>();
  private readonly pendingRecoveryPeers = new Set<string>();
  /** Frames waiting for a connection; `resend`: a link-open Device Link wrote again (see write). */
  private pending = new Map<string, { frame: Envelope; bytes: number; resend?: boolean; wireGuard?: WsWireGuard; handoffOnClose?: boolean }[]>();
  private pendingBytes = 0;
  private sentRequests = new Map<string, { peer: string; at: number; frame: Envelope }>();
  /** Per peer, the newest unscoped link-open and the connection it was last written to (reportLostLinkOpen). */
  private lastLinkOpens = new Map<string, { id: string; via?: number }>();
  private connections = 0;
  private closed = false;
  private ready = false;
  /**
   * From opening until this socket has dialed from its first live directory. A socket that has just opened is the one side
   * that knows there is no connection: the process started, or the phone came back and opened a new socket. The devices
   * already there may still hold their end of the connection the previous socket had (LATE_DIAL_MS) and then do not dial,
   * so this side dials every device the directory has online, whatever the ids, and waits for nobody. 2026-11-21, a phone
   * whose id is higher than every computer's: not one of seven computers dialed it within the 0.8 to 1.2 seconds it then
   * waited, on any cold start or return to the foreground; the same phone with a lower id was connected 0.9 seconds sooner.
   * A device that is dialing this one at the same moment ends up on one connection as any simultaneous dial does (`adopt`).
   */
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
  private directoryRevision = 0;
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
    // A cached online bit is not current liveness. Wait for authenticated
    // discovery instead of occupying the first cold-start dial with a dead relay.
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
        relay: { deviceId: options.client.identity.deviceId, uplink: {
          kind: 'agent-net', send: (id, data) => { if (socket.authorized(id)) socket.uplink?.send(id, data); },
          onDatagram: (receive) => { socket.receiveDatagram = receive; }, close: () => undefined,
        }, udpCredentials: () => socket.uplink?.udp ?? null },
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
        onIncoming: (channel) => socket.adopt(channel, false),
      });
      socket.uplink?.onDatagram((id, data) => socket.receive(id, data));
      const early = socket.early ?? []; socket.early = null;
      for (const { id, data } of early) socket.receiveDatagram?.(id, data);
      const dial = socket.transport.dial as { udp?: { port: number } };
      if (options.bindings.createDiscovery && options.lanDiscovery !== false && dial.udp && !options.client.delegation) {
        socket.lan = options.bindings.createDiscovery({ networkId: options.client.certificate.networkId, port: dial.udp.port,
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
        if (relayError !== undefined && socket.closed) { socket.close(); throw relayError; }
        for (const id of socket.lanCandidates.keys()) {
          if (!socket.peers.has(id)) void socket.dial(id).catch(() => {
            if (!socket.openingRelay && !socket.peers.has(id) && !socket.roster.get(id)?.online) socket.presence(id, false);
          });
        }
      }
      socket.directoryRefresh = setInterval(() => { void socket.refreshDirectory().catch(() => undefined); }, 6 * 60 * 60_000);
      unrefTimer(socket.directoryRefresh);
      setTimeout(() => { if (!socket.closed) socket.emit('open'); }, 0);
      return socket;
    } catch (error) { socket.close(); throw error; }
  }
  get bufferedAmount(): number {
    let bytes = this.pendingBytes;
    for (const peer of this.peers.values()) bytes += peer.channel.bufferedAmount ?? 0;
    return bytes;
  }
  /**
   * `bufferedAmount` fell back to {@link DRAIN_LOW_WATER_BYTES} or below after having been above it: an upper layer that
   * stops writing above a watermark can resume right away instead of polling. Once per crossing, not per core write:
   * per-write events cost the shared Main thread more than they saved (2026-11-14 bench, downloads 2.6x slower).
   */
  onDrain(listener: () => void): void { this.on('drain', listener); }
  private drainArmed = false;
  /**
   * Agent-Net sessions (docs/agent-net-session-plan.md §10.1), the independent upper layer that replaces Device Link
   * frames between two new nodes. Off until `useSessions` is called. A session exists while the peer's encrypted
   * connection does and the peer declared support. Between devices of one account it is keyed by the device; inside a
   * delegation (a guest admitted to a shared task or provider share) by the scoped peer the delegation names, and one-way
   * (`sessionScope`). Every message in either direction re-checks that the peer is still authorized for that same scope.
   * Device Link frames on this socket are unaffected either way.
   */
  private sessionConfig: SessionConfig | null = null;
  /** By session key (see `SessionConfig.handlers`); `deviceId` is the connection it runs on. */
  private readonly sessions = new Map<string, { peer: Peer; session: SessionPeer; deviceId: string }>();
  /** Connection (directory or delegation id) → the key of the session on it. */
  private readonly sessionKeys = new Map<string, string>();
  useSessions(config: SessionConfig): void {
    this.sessionConfig = config;
    for (const [deviceId, peer] of this.peers) this.attachSession(deviceId, peer);
  }
  /** The live session for this key, if both sides support sessions and the connection is up. */
  session(key: string): SessionPeer | null { return this.sessions.get(key)?.session ?? null; }
  /** The connection a session key's live session runs on. */
  sessionDevice(key: string): string | null { return this.sessions.get(key)?.deviceId ?? null; }
  onSession(listener: (key: string, session: SessionPeer, deviceId: string) => void): void { this.on('session', listener); }
  /**
   * Connects to the peer a session key names, for a caller that wants its session before the first message: a guest dials
   * the resource's computer on demand; a device of this account is dialed when the directory says it is online now (only
   * one side of a pair dials from the directory by itself, and a message to an unconnected peer would otherwise go out as a
   * Device Link frame before the session exists). Resolves true once the connection is up (its session follows if the peer
   * supports sessions), false if there is no such peer to dial from here, it is not online, or the dial failed. The
   * resource's side never dials a guest.
   */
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
  /**
   * Whom a session on this connection is for, and which end of the control link this side may be. Between devices of one
   * account: the device, both ends. Inside a delegation: the scoped peer it names (`delegatedPeerKey`); the guest only
   * calls, the resource's computers only serve, as with scoped Device Link frames. Null: no session here (a delegation
   * without a member scope, or `delegatedOnly` and not a delegation).
   */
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
    // Between devices of one account presence travels on the session too, so nothing on the connection is a Device Link frame.
    // Session v2 (large messages on body streams of their own) whenever this channel reads body streams.
    peer.channel.declareSessions?.([...(scope.role === 'both' ? [SESSION_PRESENCE_FEATURE] : []), ...(peer.channel.sessionBodies ? [AGENT_NET_SESSION_V2] : [])]);
    peer.channel.onSessionCapable?.(() => {
      const config = this.sessionConfig, wire = peer.channel.sessionWire?.();
      if (!config || !wire || this.closed || this.peers.get(deviceId) !== peer || this.sessions.has(scope.key)
        || this.sessionScope(deviceId)?.key !== scope.key) return;
      const handlers = config.handlers(scope.key);
      let session: SessionPeer;
      // Still authorized, on this connection, for the same resource and member: what `route` and `fromPeer` check for
      // every Device Link frame. A revoked, expired or changed delegation ends the session at its next message.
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
        onData: (handler) => wire.onData(handler),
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
        ...(wire.onBody ? { onBody: (handler: Parameters<NonNullable<SessionWire['onBody']>>[0]) => wire.onBody!(handler) } : {}),
        ...(wire.onDrain ? { onDrain: (handler: () => void) => wire.onDrain!(handler) } : {}),
      };
      // Session v2 only when both ends declared it: an older node closes the connection on a body stream.
      const bodies = !!wire.openBody && peer.channel.sessionBodies === true
        && peer.channel.sessionFeatures?.().includes(AGENT_NET_SESSION_V2) === true;
      session = new SessionPeer({
        wire: checked, role: scope.role, laneFor: config.laneFor, bodies,
        onOpen: guard(handlers.onOpen), onClose: guard(handlers.onClose), onRequest: guard(handlers.onRequest),
        onPush: guard(handlers.onPush),
        onDrain: guard(handlers.onDrain),
        // This socket keeps presence for its Device Link client: a peer's session presence becomes the same local event as its frame.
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
      // Presence held back for this peer's declaration goes now: on the session, or as a frame if the peer does not read it there.
      if (scope.role === 'both' && peer.presenceWait) {
        clearTimeout(peer.presenceWait); peer.presenceWait = undefined;
        this.sendPresence(peer);
      }
    });
  }
  get deviceId(): string { return this.options.client.identity.deviceId; }
  /** A REST response cannot overwrite a newer WebSocket directory event. */
  async refreshDirectory(): Promise<void> {
    const client = this.options.client, revision = this.directoryRevision, generation = this.generation;
    if (this.closed || !this.uplink || this.refreshingDirectory || (!client.directorySnapshot && !client.directory)) return;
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
  /** Renew only the relay credential; existing authenticated direct streams keep running. */
  async replaceClient(next: SocketClient): Promise<void> {
    const previous = this.options.client;
    if (this.closed || next.base !== previous.base || next.rootPublicKey !== previous.rootPublicKey
      || next.certificate.networkId !== previous.certificate.networkId || next.certificate.subject !== previous.certificate.subject
      || next.identity.deviceId !== previous.identity.deviceId || next.identity.signingKey !== previous.identity.signingKey
      || next.identity.transportKey !== previous.identity.transportKey) throw new Error('AGENT_NET_IDENTITY_CHANGED');
    this.options.client = next;
    const old = this.uplink; this.uplink = null; old?.close();
    if (this.ready) this.acknowledgeHello();
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    try { await this.connectRelay(); } catch (error) { if (!this.closed) this.scheduleReconnect(); throw error; }
  }
  supports(deviceId: string): boolean {
    return this.authorized(deviceId) && (this.peers.has(deviceId) || this.roster.get(deviceId)?.online === true);
  }
  /** True while `connectSession` has an active or pending V2 path to try (connected, online, dialing/LAN candidate, or relay handshake in flight). */
  canConnectSession(deviceId: string): boolean {
    return this.supports(deviceId) || (this.authorized(deviceId)
      && (this.dialing.has(deviceId) || this.lanCandidates.has(deviceId)
        || ((this.openingRelay !== null || this.connectingRelay !== null) && this.roster.has(deviceId))));
  }
  /** A previously certified V2 peer must not silently downgrade when its relay session disappears. */
  knowsPeer(deviceId: string): boolean { return this.knownV2.has(deviceId); }
  /**
   * Every device `knowsPeer` is true for. The worker mirrors it to the thread that asks (`worker.ts` `snapshot`): a device
   * left out of the directory for sharing a transport key (`supersedes`) reaches that thread in no directory or path event.
   */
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
  /** `deviceId`: a device, or a session key (its session's connection). */
  pathTo(deviceId: string): 'direct' | 'relay' | null { return this.peers.get(this.sessionDevice(deviceId) ?? deviceId)?.channel.path?.() ?? null; }
  /** A local dial can be in progress even when the cached directory marks the peer offline. */
  isDialing(deviceId: string): boolean { return this.dialing.has(deviceId) && this.authorized(deviceId); }
  peerSnapshot(deviceId: string, mode?: 'passive'): {
    path: 'direct' | 'relay'; rttMs: number | null; directRttMs?: number | null; relayRttMs?: number | null; pathPreference?: PathPreference;
    /** How the peer's datagrams reach the relay, as it said (pathRouter.ts `relayVia`), or `'webrtc'` for TURN; null until known. */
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
    if (preference === 'auto') this.peerPathPreferences.delete(deviceId);
    else this.peerPathPreferences.set(deviceId, preference);
    this.peers.get(deviceId)?.channel.setPathPreference?.(preference);
  }
  private relayDialTimeoutMs(deviceId: string): number | undefined {
    const step = this.redialSteps.get(deviceId) ?? 0;
    const rtt = this.transport?.relayUdpRttMs?.() ?? this.transport?.relayRoute?.()?.rttMs;
    const highRtt = typeof rtt === 'number' && rtt >= RELAY_DIAL_HIGH_RTT_MS;
    const tier = Math.min(RELAY_DIAL_TIMEOUT_LADDER_MS.length - 1, step + (highRtt ? 1 : 0));
    return tier === 0 ? undefined : RELAY_DIAL_TIMEOUT_LADDER_MS[tier];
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
    const relayTimeoutMs = this.relayDialTimeoutMs(deviceId);
    const entry: RosterEntry = { id: keyHex(key), dial: { relayId: deviceId,
      ...(lan
        ? { udp: lan, preferUdp: true, ...(remembered ? { timeoutMs: REMEMBERED_CANDIDATE_DIAL_MS } : {}) }
        : (relayTimeoutMs !== undefined ? { timeoutMs: relayTimeoutMs } : {})) } };
    const connect = async () => {
      try { return await this.transport.connect(entry); }
      catch (error) {
        if (lan && this.lanCandidates.get(deviceId) === lan) {
          this.lanCandidates.delete(deviceId);
          this.rememberedCandidates.delete(deviceId);
        }
        if (lan && !this.uplink && this.openingRelay) await this.openingRelay;
        if (!lan || !this.uplink || !this.authorized(deviceId) || keyHex(this.transportKey(deviceId)!) !== entry.id) throw error;
        // A remembered LAN address may belong to the previous network. Retire
        // only that candidate and retry this peer through its authenticated relay.
        return this.transport.connect({ id: entry.id, dial: { relayId: deviceId,
          ...(relayTimeoutMs !== undefined ? { timeoutMs: relayTimeoutMs } : {}) } });
      }
    };
    const uplink = this.uplink;
    const dialing = connect()
      .then(
        (channel) => this.adopt(channel, true),
        (error) => {
          // A lost relay may prevent even the first session. Only test the original
          // socket, once per probe window; an offline peer alone cannot close it.
          // When relayed handshakes are currently routed over Relay UDP, also report
          // the stall to the engine so a blackholed UDP path can probe/suspend and
          // fall back to WebSocket instead of timing out every peer dial.
          if (!this.closed && uplink === this.uplink && this.roster.get(deviceId)?.online && !this.peers.has(deviceId)) {
            if (this.transport?.relayRoute?.()?.via === 'udp') this.transport.relayStalled?.();
            else uplink?.probeRelay?.();
          }
          throw error;
        },
      )
      .catch((error) => {
        // The dial itself is the single owner for settling pending frames (whether started by
        // LAN auto-dial, route(), onStreamReset, or scheduleRedial) — including when connect()
        // resolves with a channel that closed before admission (`adopt()` throws CONNECTION_CLOSED).
        if (!this.closed && !this.peers.has(deviceId) && this.pending.has(deviceId)) {
          if (this.pendingRecoveryPeers.has(deviceId)) this.onPendingDialFailure(deviceId);
          else this.failPending(deviceId);
        }
        throw error;
      });
    this.dialing.set(deviceId, dialing);
    try { await dialing; } finally { if (this.dialing.get(deviceId) === dialing) this.dialing.delete(deviceId); }
  }
  private failPending(deviceId: string, code = 'DEVICE_OFFLINE'): void {
    this.pendingRedialAttempts.delete(deviceId);
    this.pendingRecoveryPeers.delete(deviceId);
    const queue = this.pending.get(deviceId);
    if (!queue) return;
    this.pending.delete(deviceId);
    for (const item of queue) {
      this.pendingBytes -= item.bytes;
      if (!item.resend) this.reject(item.frame, code);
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
  /**
   * See REDIAL_FIRST_MS and LATE_DIAL_MS: the dialing side (the lower id) dials again, the other side dials when that dial
   * does not come. Only devices of this account the directory has online; delegations dial on demand.
   */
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
    if (!this.options.client.delegation || grant?.kind !== 'provider-share' || !grant.scope || !this.delegationValid(grant)) return true;

    const endpoint = delegationEndpointCertificate(grant, deviceId);
    const identity = this.options.client.identity;
    // Windows can give the guest and an authorized owner or executor the same ID.
    return !endpoint || endpoint.signingKey === identity.signingKey || endpoint.transportKey === identity.transportKey;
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
  /**
   * Signature checks are cached per certificate / delegation object. `authorized` runs for every datagram and every chunk
   * read (one Ed25519 verify is ~50–100 µs, which capped loopback throughput); roster and grant objects are only replaced
   * on directory updates, and a verified object stays valid until its own expiry, after which it is checked again.
   * Only successes are cached, so a not-yet-valid certificate is re-checked.
   */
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
  /**
   * Transport key (hex) → the ids carrying it, in `peerIds` order, and each id's key. The phone's engine asks for every
   * connection on every poll and once per admitted peer: going through the directory and converting every key each time
   * was O(N²) per poll, most of a poll's cost with a few dozen devices (2026-11-20 on a phone, polls every 8 ms took
   * 55–60% of the JS thread before, 22–33% after). Rebuilt whenever the directory changes; who is authorized is still
   * checked on every lookup.
   */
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
  /** This peer's transport key in hex (see `keys`). */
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
    // One transport key is one device. A device that enrolled again under another device id keeps its key, and its earlier
    // certificate stays in the directory: the same device twice. Only the certificate that supersedes the others is this
    // account's device; the rest are left out here, as a device no longer listed is: not admitted, not dialed, shown
    // offline. They stay in `knownV2` like any device this socket has seen on Agent-Net, so being left out opens no way
    // around it over Device Link; `worker.ts` and `AgentNetWorkerSocket` keep their own add-only copy of that set, filled
    // from the directory they are handed, so the worker also copies this one over (`knownPeers`; 2026-11-21 reviews).
    // Kept in the directory, a connection made with that key was filed under whichever id came first, and
    // the phone's engine, which admits by key, refused the whole list (DUPLICATE_PEER): on 2026-11-21 one such pair in
    // an account of 26 devices kept every phone of the account from opening Agent-Net at all.
    // This device's own key under another device id is this device as it was: never a peer. (The key of `identity`: a
    // guest's `certificate` is the one of the computer it was let in to.)
    const holders = new Map<string, DeviceView>(), ownKey = this.options.client.identity.transportKey;
    for (const view of next.values()) {
      const held = holders.get(view.certificate.transportKey);
      if (!held || this.supersedes(view.certificate, held.certificate)) holders.set(view.certificate.transportKey, view);
    }
    for (const [id, view] of [...next]) {
      const c = view.certificate;
      if (holders.get(c.transportKey) !== view || c.transportKey === ownKey && id !== this.deviceId) next.delete(id);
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
      // Resource channels must have distinct transport keys. Ambiguity cannot
      // turn one resource's Noise connection into another resource or a member.
      const keys = new Map<string, string[]>();
      for (const id of this.peerIds()) { const k = this.transportKey(id)!; keys.set(k, [...(keys.get(k) ?? []), id]); }
      for (const ids of keys.values()) if (ids.length > 1) for (const id of ids) this.delegations.delete(id);
      this.keyIndex = null;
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
    if (live) this.options.onDirectory?.([...next.values()]);
    this.dialRoster();
  }
  /** Of two certificates of this account with one transport key: this device's own, else the one issued later (then the higher device id, so every device picks the same one). */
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
    // Frames still waiting for a dial to a member no longer accepted fail now, as a send to it would; kept, they were sent
    // once it was let back in, long after the caller had given up on them (2026-11-17 review).
    for (const [id, queue] of [...this.pending]) if (!this.authorized(id)) {
      this.pending.delete(id);
      this.pendingRedialAttempts.delete(id);
      this.pendingRecoveryPeers.delete(id);
      for (const item of queue) { this.pendingBytes -= item.bytes; this.reject(item.frame, 'DEVICE_OFFLINE'); }
    }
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
  /**
   * A device the directory has online and this side is not connected to: the lower id dials now, the other side if that
   * dial does not come (LATE_DIAL_MS). A socket that has just opened dials now whatever the ids (`arriving`).
   */
  private dialOnline(id: string, view: DeviceView): void {
    if (!view.online || this.isSelfPeer(id) || !this.memberAccepted(id)) return;
    const offlineIfUnconnected = () => { if (!this.peers.has(id)) this.presence(id, false); };
    if (this.deviceId < id || this.arriving) void this.dial(id).catch(() => { offlineIfUnconnected(); this.scheduleRedial(id); });
    else this.scheduleRedial(id);
  }
  /** The directory just dialed from was the relay's, not the cached one a socket opens with while the relay is unreachable. */
  private arrived(): void { if (this.uplink) this.arriving = false; }
  /**
   * A datagram from the relay. The relay announces this device to the others as soon as its connection is up, which is
   * before the transport exists (about 50 ms on a phone): a device that dials on that announcement has its first handshake
   * packet here by then. Dropped, as before 2026-11-21, its dial waited for the core to send the packet again (200 ms).
   */
  private receive(id: string, data: Uint8Array): void {
    if (this.receiveDatagram) this.receiveDatagram(id, data);
    else if (this.early && this.early.length < EARLY_DATAGRAMS) this.early.push({ id, data });
  }
  private memberAccepted(deviceId: string): boolean {
    return !this.peerRule.refused.has(deviceId) && (this.peerRule.allowed === null || this.peerRule.allowed.has(deviceId));
  }
  /**
   * See Transport.networkChanged (the Desktop's network watcher, through the worker; the phone's network events). Without a
   * relay connection, the reconnect may be waiting out a backoff that grew while the old network went away (0.5 s doubling
   * to 15 s): it starts now, as Device Link's client does on a network hint, and an attempt already in flight is kept.
   * Once the relay is back the transport is told again, so what it sent while the relay was down goes out at once.
   */
  networkChanged(): void {
    if (this.closed) return;
    this.transport?.networkChanged?.();
    if (!this.uplink) this.reconnectRelayNow(false);
    else this.uplink.probeRelay?.();
  }
  /** Updates the STUN server list (e.g. peer official region STUN discovered asynchronously). */
  setStunServers(servers: readonly string[]): void {
    if (this.closed) return;
    this.transport?.setStunServers?.(servers);
  }
  /** Session requests to a relayed peer timed out (see Transport.relayStalled). */
  relayStalled(deviceId?: string): void {
    if (this.closed) return;
    if (deviceId) {
      const resolvedId = this.sessionDevice(deviceId) ?? deviceId;
      const peer = this.peers.get(resolvedId);
      if (peer?.channel.usesSharedRelay?.() === false) return;
    }
    this.transport?.relayStalled?.();
    if (this.transport?.relayRoute?.()?.via !== 'udp') this.uplink?.probeRelay?.();
  }
  /**
   * This device's own route changed (the phone: Wi-Fi ↔ cellular, lost and back). Besides `networkChanged`, the relay
   * connection is replaced: it may sit half-open on the old route without ever erroring (React Native's WebSocket cannot
   * ping, and this socket answers Device Link's pings itself), while the encrypted connections and their sessions move by
   * themselves and stay. Device Link replaces its own connections on the same evidence. An attempt in flight is kept.
   */
  replaceRelayConnection(): void {
    if (this.closed) return;
    this.retryMs = 500;
    this.transport?.networkChanged?.();
    const old = this.uplink;
    if (old) {
      this.uplink = null; old.close();
      if (this.ready) this.acknowledgeHello();
    }
    this.reconnectRelayNow(!!old);
  }
  private resendWhenRelayBack = false;
  /** Connects the relay now instead of after the backoff; without `force` an attempt already in flight is kept. */
  private reconnectRelayNow(force: boolean): void {
    this.resendWhenRelayBack = true;
    if (Date.now() < this.replacedReconnectUntil) return;
    if (!force && !this.reconnect) return;
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    const attempt = this.connectRelay(), generation = this.generation;
    // A newer attempt (another network change) takes over from this one, failures included.
    void attempt.catch(() => { if (generation === this.generation && !this.uplink) this.scheduleReconnect(); });
  }
  /**
   * The host holds no relay connection for this socket and has seen no attempt to make one for a long time (the Desktop's
   * watchdog, AGENT_NET_RELAY_STUCK_MS): whatever this socket still takes for its relay connection is dropped, an attempt
   * that never settled no longer counts, and a new one is scheduled. Peer connections stay. 2026-11-25: an uplink ended
   * without its close arriving here; this socket kept it as its relay connection and never reconnected until a restart.
   */
  restartRelay(): void {
    if (this.closed) return;
    const old = this.uplink;
    if (old) { this.uplink = null; old.close(); if (this.ready) this.acknowledgeHello(); }
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null; }
    this.generation++;
    this.resendWhenRelayBack = true;
    this.scheduleReconnect();
  }
  /** See Transport.relayRoute (the worker reports it to the Desktop with each status snapshot). */
  relayRoute(): RelayRoute | null { return this.closed ? null : this.transport?.relayRoute?.() ?? null; }
  /** Whether the relay WebSocket is currently up; false while offline or after an upgrade rejection fell back to cached directory. */
  relayConnected(): boolean { return !this.closed && this.uplink !== null; }
  setDuplicateIdentityCooldown(active: boolean): void {
    this.duplicateIdentityCooldown = active;
    if (!active) {
      this.replacementStreak = 0;
      this.replacedReconnectUntil = 0;
    }
  }
  /** Resolves once the background initial relay connection attempt (`deferRelay`) finishes. */
  whenInitialRelaySettled(): Promise<void> { return this.openingRelay ?? Promise.resolve(); }
  /**
   * Which members of this account's directory to accept although their certificates are valid: the host's own membership
   * rule on top of the relay's (the Desktop accepts only devices in the account's Device Link device list, so a device
   * removed there is refused until it signs in again). `allowed` null accepts every member except `refused`. The rule
   * applies as each directory arrives, so a refused device is never dialed or accepted, not even briefly; connections open
   * now that it refuses are closed, and members let back in are dialed again if they are online. Delegated (cross-account)
   * peers are not affected.
   */
  restrictPeers(rule: PeerRule): void {
    const next = peerRuleOf(rule);
    const same = (a: Set<string> | null, b: Set<string> | null) => a === b || (!!a && !!b && a.size === b.size && [...a].every((id) => b.has(id)));
    if (same(next.allowed, this.peerRule.allowed) && same(next.refused, this.peerRule.refused)) return;
    this.peerRule = next;
    // Admission changed: the transport forgets handshakes it refused under the old rule (admissionVersion), so a member
    // let back in connects now instead of after the remembered refusal expires.
    this.directoryRevision++;
    this.transport?.admissionChanged?.();
    this.dropUnauthorizedPeers();
    this.dialRoster();
  }
  private sanitizeRelayError(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code)) return code;
    const message = error instanceof Error ? error.message : '';
    if (/^[A-Z][A-Z0-9_]{2,80}$/.test(message)) return message;
    return 'RELAY_CONNECT_FAILED';
  }
  private async connectRelay(): Promise<void> {
    const generation = ++this.generation;
    const attempt = ++this.relayConnectAttempts;
    let finishConnecting!: () => void;
    const pending = new Promise<void>((resolve) => { finishConnecting = resolve; });
    this.connectingRelay = pending;
    let uplink: SocketUplink;
    try {
      try { uplink = await this.options.client.connect(); }
      catch (error) {
        if (this.closed || generation !== this.generation) return;
        const message = error instanceof Error ? error.message : '';
        if (/^AGENT_NET_UPGRADE_(401|403)$/.test(message)) {
          this.options.onRelayConnectFailed?.(message, attempt, 0);
          this.closeOnIdentityRefusal(message);
        } else {
          const nextRetryMs = this.roster.size > 0 ? Math.max(this.retryMs, this.replacedReconnectUntil - Date.now()) : 0;
          this.options.onRelayConnectFailed?.(this.sanitizeRelayError(error), attempt, nextRetryMs);
        }
        throw error;
      }
      if (this.closed || generation !== this.generation) { uplink.close(); return; }
      this.openingRelay = null;
      this.uplink = uplink;
      this.relayConnectAttempts = 0;
      this.replacedReconnectUntil = 0;
      const connectedAt = Date.now();
      this.options.onRelayConnected?.(attempt);
      if (this.resendWhenRelayBack) { this.resendWhenRelayBack = false; this.transport?.networkChanged?.(); }
      this.updateDirectory(uplink.devices, true, uplink.delegations ?? []);
      this.options.onDelegationRequests?.(uplink.delegationRequests ?? []);
      uplink.onDatagram((id, data) => this.receive(id, data));
      uplink.on('directory', () => {
        this.updateDirectory(uplink.devices, true, uplink.delegations ?? []);
        this.options.onDelegationRequests?.(uplink.delegationRequests ?? []);
      });
      uplink.once('close', (code: number, serverReason?: string, localReason?: string) => {
        if (this.uplink !== uplink || this.closed) return;
        this.uplink = null;
        if (Date.now() - connectedAt >= RELAY_STABLE_MS) this.retryMs = 500;
        this.options.onRelayClosed?.(code, serverReason, localReason);
        if ([4410, 4401, 4403].includes(code)) { this.closeOnIdentityRefusal('AGENT_NET_CLOSED_' + code); return; }
        if (code === 4409) {
          this.options.onRelayReplaced?.();
          if (this.duplicateIdentityCooldown) {
            if (Date.now() - connectedAt >= 5 * 60_000) this.replacementStreak = 0;
            const floor = computeDuplicateIdentityCooldownMs({ streak: ++this.replacementStreak, baseMs: 5_000, maxMs: 60_000 });
            this.replacedReconnectUntil = Date.now() + Math.round(floor * (0.7 + Math.random() * 0.3));
          }
        }
        // Unexpected 1006 closure (not ended by this side) commonly accompanies a transparent proxy / VPN toggle or route
        // drop: notify the transport once the relay reconnects so it can rebind a stale UDP socket and re-probe direct/UDP.
        if (code === 1006 && !localReason) this.resendWhenRelayBack = true;
        this.acknowledgeHello();
        // Existing direct connections remain alive; loss of one relay does not tear down the app socket.
        this.scheduleReconnect();
      });
      if (this.localHello && !this.options.client.delegation) uplink.presence(this.localHello.remoteControlEnabled, this.localHello.capabilities ?? [], this.localHello);
      if (this.ready) this.acknowledgeHello();
    } finally {
      if (this.connectingRelay === pending) this.connectingRelay = null;
      finishConnecting();
    }
  }
  /** DeviceLinkClient accepts repeated acknowledgements to update capabilities
   * on the same application socket, without resetting authenticated peers. */
  private acknowledgeHello(): void {
    this.deliver({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
      serverProtocolVersion: PROTOCOL_VERSION, deviceId: this.deviceId, userId: this.options.userId,
      capabilities: [
        ...(this.uplink?.notifications && this.options.bindings.notify ? [SERVER_CAPABILITY_NOTIFY] : []),
        ...(this.options.scoped || this.options.client.delegation?.scope ? [SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY] : []),
      ],
    } });
  }
  private scheduleReconnect(): void {
    if (this.closed || this.reconnect || this.uplink) return;
    this.reconnect = setTimeout(() => {
      this.reconnect = null;
      // Another attempt (a network change) may have connected meanwhile.
      if (this.uplink) return;
      void this.connectRelay().catch(() => this.scheduleReconnect());
    }, Math.max(this.retryMs, this.replacedReconnectUntil - Date.now()));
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
              // Drop malformed replacement fail-closed.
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
    for (const channel of [...this.drainingChannels]) {
      channel.scrubPendingGuarded?.();
      if ((channel.bufferedAmount ?? 0) === 0) this.drainingChannels.delete(channel);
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
    if (utf8(text).length > MAX_FRAME_BYTES) throw new Error('PAYLOAD_TOO_LARGE');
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
  /** Delivers queued pushes in order, one at a time (the relay's push pool is shared by every account). */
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
      // Bound work and use sequential delivery; one account cannot monopolize the relay's push pool.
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
    const unscoped = !this.options.client.delegation && frame.sharedTask === undefined && frame.providerShare === undefined;
    let id = frame.dst;
    const own = this.ownDelegation;
    if (this.options.client.delegation) {
      const projected = own && scopedFrame(own, frame, 'guest', frame.dst);
      if (!projected) { this.reject(frame, 'FORBIDDEN'); return; }
      frame = projected; id = projected.dst;
    } else if (frame.sharedTask !== undefined || frame.providerShare !== undefined) {
      const match = [...this.delegations].find(([, d]) => this.authorized('guest:' + d.id) && frameMatchesDelegation(d, frame));
      const projected = match && scopedFrame(match[1], frame, 'host', this.deviceId);
      if (!match || !projected) { this.reject(frame, 'FORBIDDEN'); return; }
      id = match[0]; frame = projected;
    }
    if (!id || !this.authorized(id)) { this.reject(frame, 'DEVICE_OFFLINE'); return; }
    // Device Link writing a link-open again with its id (after reportLostLinkOpen): a failed copy leaves the request waiting.
    const resend = frame.kind === 'link-open' && !!frame.id && this.sentRequests.has(frame.id);
    if (frame.id && ['invoke', 'link-open'].includes(frame.kind)) {
      for (const [request, item] of this.sentRequests) if (performance.now() - item.at > 15 * 60_000) this.sentRequests.delete(request);
      for (const [peer, last] of this.lastLinkOpens) if (!this.sentRequests.has(last.id)) this.lastLinkOpens.delete(peer);
      if (!resend) {
        if (this.sentRequests.size >= 10_000) { this.reject(frame, 'BACKPRESSURE'); return; }
        this.sentRequests.set(frame.id, { peer: id, at: performance.now(), frame });
      }
      if (frame.kind === 'link-open' && unscoped) this.lastLinkOpens.set(id, { id: frame.id });
    }
    const peer = this.peers.get(id);
    if (peer) { this.noteLinkOpenWrite(frame, peer); this.write(peer, frame, resend, wireGuard, handoffOnClose); return; }
    const bytes = utf8(JSON.stringify(frame)).length;
    const queue = this.pending.get(id) ?? [];
    if (queue.length >= 64 || this.bufferedAmount + bytes > MAX_CHANNEL_PENDING_BYTES) { if (!resend) this.reject(frame, 'BACKPRESSURE'); return; }
    queue.push({ frame, bytes, resend, ...(wireGuard ? { wireGuard } : {}), ...(handoffOnClose ? { handoffOnClose: true } : {}) }); this.pending.set(id, queue); this.pendingBytes += bytes;
    // A running dial already owns failure settlement for this peer's pending queue; during recovery
    // backoff only enqueue and let the scheduled retry drive the next dial.
    if (this.dialing.has(id) || (this.pendingRecoveryPeers.has(id) && this.redials.has(id))) return;
    void this.dial(id).catch(() => undefined);
  }
  private reject(frame: Envelope, code: string): void {
    if (frame.id && ['invoke', 'link-open'].includes(frame.kind)) this.sentRequests.delete(frame.id);
    this.deliver({ v: PROTOCOL_VERSION, kind: 'relay-error', ...(frame.id ? { id: frame.id } : {}),
      ...(frame.sharedTask ? { sharedTask: frame.sharedTask } : {}), ...(frame.providerShare ? { providerShare: frame.providerShare } : {}),
      payload: { code, message: code, ...(frame.dst ? { dst: frame.dst } : {}) } } as Envelope);
  }
  private trackDrainingChannel(channel: PeerChannel): void {
    if (this.closed || (channel.bufferedAmount ?? 0) === 0 || this.drainingChannels.has(channel)) return;
    this.drainingChannels.add(channel);
    const dropDraining = setTimeout(() => { this.drainingChannels.delete(channel); }, 2_500);
    unrefTimer(dropDraining);
  }
  private adopt(channel: PeerChannel, outbound: boolean): void {
    const deviceId = this.deviceForKey(channel.remoteId);
    if (this.closed || !deviceId) { channel.close(); return; }
    const previous = this.peers.get(deviceId);
    const preferredOutbound = this.deviceId < deviceId;
    // While opposite-direction dials are settling, both peers must choose the same channel.
    // A later inbound redial indicates the remote no longer holds its end of the previous channel.
    const now = performance.now();
    const peerRedialed = previous && !outbound && now - previous.since >= REDIAL_TAKEOVER_MS;
    const retired = previous && previous.outbound !== outbound && outbound !== preferredOutbound && !peerRedialed;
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
          // Malformed framed item cannot be recovered; drop fail-closed.
        }
      }
      if (this.peers.get(deviceId) === peer) {
        this.peers.delete(deviceId);
        this.presence(deviceId, false);
        this.options.onPathChanged?.(deviceId, null);
        // A connection that lasted starts the backoff over; one that keeps dropping right away does not.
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
              if (!entry.resend) this.reject(entry.frame, 'DEVICE_OFFLINE');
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
              if (!entry.resend) this.reject(entry.frame, 'DEVICE_OFFLINE');
            }
          }
        }
      }
    });
    channel.onClose(() => {
      closed = true;
      // Track ANY closing channel (both replacement-closed and self-closed on peer DATA FIN) that
      // still buffers unnegotiated guarded frames so proactive `scrubUnauthorizedPending()` reaches it.
      this.trackDrainingChannel(channel);
      const key = this.sessionKeys.get(deviceId), attached = key === undefined ? undefined : this.sessions.get(key);
      const replaced = this.peers.get(deviceId) !== undefined && this.peers.get(deviceId) !== peer;
      if (attached?.peer === peer) attached.session.dispose(replaced ? 'SESSION_REPLACED' : 'DEVICE_OFFLINE');
      if (this.peers.get(deviceId) !== peer) return;
      this.peers.delete(deviceId); this.presence(deviceId, false); this.options.onPathChanged?.(deviceId, null);
      // A connection that lasted starts the backoff over; one that keeps dropping right away does not.
      if (performance.now() - peer.since >= REDIAL_MAX_MS) this.redialSteps.delete(deviceId);
      this.scheduleRedial(deviceId);
    });
    // A completed asynchronous dial can close before its result is admitted.
    // Do not replace a live peer or flush pending RPCs into its silent send().
    // It may still hold authenticated bytes that can reply on the live peer.
    if (!retired && !closed) {
      this.peers.set(deviceId, peer);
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
      // The replaced, authenticated channel still drains already-written RPCs.
      // Dropping its first link-open strands the caller without a link-accept.
      // Recheck the current key/authorization; retired channels cannot refresh
      // presence or revive a revoked/rotated identity.
      const current = this.peers.get(deviceId);
      if (!current || !this.authorized(deviceId)
        || current !== peer && this.deviceForKey(peer.key) !== deviceId) { channel.close(); return; }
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
      // Preserve an existing live route, but do not report a dead first dial as
      // successful: route() must reject and clear its still-unsent requests.
      if (outbound && !this.peers.has(deviceId)) throw new Error('CONNECTION_CLOSED');
      return;
    }
    if (retired) {
      // The preferred handshake can finish before this other one. Its peer
      // may already have written link-open here: read those authenticated bytes
      // and drain the channel, just as for a channel replaced above. Replies use
      // the selected connection; this one never publishes presence or sessions.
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
    // A replaced connection took its session with it (its onClose); this one gets a fresh session once the peer declares support.
    this.attachSession(deviceId, peer);
    this.sendPresence(peer);
    for (const item of this.pending.get(deviceId) ?? []) {
      this.pendingBytes -= item.bytes;
      this.noteLinkOpenWrite(item.frame, peer);
      this.write(peer, item.frame, item.resend, item.wireGuard, item.handoffOnClose);
    }
    this.pending.delete(deviceId);
    // The peer dialed again, after the simultaneous-dial window or to replace its own earlier dial: it no longer holds the
    // connection this one replaced.
    if (previous && !outbound && (peerRedialed || !previous.outbound)) {
      this.reportLostLinkOpen(deviceId, (connection) => connection === previous.connection);
    } else if (!previous) {
      // No connection to replace: the one the last link-open was written to has already closed (its onClose reported the
      // peer offline before this redial, in either direction). A link-open queued meanwhile was just written here, not lost.
      this.reportLostLinkOpen(deviceId, (connection) => connection !== peer.connection);
    }
    const direct = channel.directAddress?.();
    if (direct) this.options.onDirectAddress?.(deviceId, direct);
    this.options.onPathChanged?.(deviceId, channel.path?.() ?? null);
    channel.onPathChange?.((path) => {
      if (this.peers.get(deviceId) !== peer) return;
      const updated = channel.directAddress?.();
      if (updated) this.options.onDirectAddress?.(deviceId, updated);
      this.options.onPathChanged?.(deviceId, path);
    });
  }
  /**
   * Where this node's presence goes to a peer: on its session when both declared `SESSION_PRESENCE_FEATURE` (then nothing
   * on this connection is a Device Link frame), otherwise as the Device Link `presence-changed` frame. A peer that may still
   * declare sessions is waited for (`wait`) instead of being sent the frame first.
   */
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
      // An older peer never declares sessions: after the wait it gets the frame, and every later update too.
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
      catch { /* The session is closing; its connection goes with it. */ }
      return;
    }
    this.write(peer, { v: PROTOCOL_VERSION, kind: 'presence-changed', payload: this.info() });
  }
  /** A peer's own presence, from its Device Link frame or its session; names come from the signed directory. */
  private peerPresence(peer: Peer, value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const reported = value as PresenceSnapshot, view = this.roster.get(peer.deviceId);
    peer.info = { ...reported, deviceName: view?.name ?? reported.deviceName, selfName: reported.selfName ?? reported.deviceName,
      deviceId: peer.deviceId, online: true, lastSeenAt: Date.now() };
    this.deliver({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: peer.info });
  }
  /** `resend`: a copy of a request already written; failing to write it leaves the request to its caller. */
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
    try {
      if (channelGuard || resend || handoffOnClose) peer.channel.send(concatBytes([prefix, body]), channelGuard, resend, handoffOnClose);
      else peer.channel.send(concatBytes([prefix, body]));
      if (this.bufferedAmount > DRAIN_LOW_WATER_BYTES) this.drainArmed = true;
    }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BACKPRESSURE')) throw error;
      if (resend) return;
      if (frame.id) this.sentRequests.delete(frame.id);
      this.reject(frame, 'BACKPRESSURE');
    }
  }
  /**
   * The peer no longer holds the connection `lost`: a link-open written there and not yet answered was lost with it, and
   * nothing else sends it again (Device Link resends only reliable frames). 2026-12-01: a phone back from suspension wrote
   * its link-open to the connection its computer had dropped; the computer dialed again and then dropped every reliable
   * frame as arriving before the link, until the request timed out 30 s later. Tell Device Link (LINK_OPEN_LOST), which
   * knows whether its caller still waits and writes the link-open again with its id. Invokes are not reported: they may
   * have run. 2026-12-02 (Nara iOS resume): the same loss when that connection closed first and the peer dialed again
   * afterwards; `lost` says which earlier connections count.
   */
  private reportLostLinkOpen(deviceId: string, lost: (connection: number) => boolean): void {
    const last = this.lastLinkOpens.get(deviceId);
    if (!last || last.via === undefined || !lost(last.via) || !this.sentRequests.has(last.id)) return;
    this.lastLinkOpens.delete(deviceId);
    this.deliver({ v: PROTOCOL_VERSION, kind: 'relay-error', id: last.id,
      payload: { code: LINK_OPEN_LOST, message: 'link-open written to a replaced connection', dst: deviceId } } as Envelope);
  }
  private noteLinkOpenWrite(frame: Envelope, peer: Peer): void {
    const last = this.lastLinkOpens.get(peer.deviceId);
    if (last && frame.kind === 'link-open' && frame.id === last.id) last.via = peer.connection;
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
      const request = frame.id && this.sentRequests.get(frame.id);
      if (!request || request.peer !== peer.deviceId) return;
      this.deliver({ ...frame, sharedTask: request.frame.sharedTask, providerShare: request.frame.providerShare,
        src: peer.deviceId, payload: { ...(frame.payload as object), dst: request.frame.dst } }); return;
    }
    if (d) {
      const projected = scopedFrame(d, frame, this.options.client.delegation ? 'host' : 'guest', this.options.client.delegation ? peer.deviceId : this.deviceId);
      if (!projected) return;
      if (frame.id && ['invoke-result', 'link-accept'].includes(frame.kind)) this.sentRequests.delete(frame.id);
      this.deliver(projected); return;
    }
    if (frame.sharedTask !== undefined || frame.providerShare !== undefined) return;
    if (!ROUTED_KINDS.has(frame.kind) || frame.dst !== this.deviceId) return;
    if (CONTROL_KINDS.has(frame.kind) && !this.localHello?.remoteControlEnabled) {
      this.route({ v: PROTOCOL_VERSION, kind: 'relay-error', id: frame.id, dst: peer.deviceId, payload: {
        code: 'REMOTE_DISABLED', message: 'REMOTE_DISABLED', dst: this.deviceId,
      } } as Envelope); return;
    }
    if (frame.id && ['invoke-result', 'link-accept'].includes(frame.kind)) this.sentRequests.delete(frame.id);
    this.deliver({ ...frame, src: peer.deviceId });
  }
  private deliver(frame: Envelope): void {
    if (!this.closed && this.ready) this.emit('message', { toString: () => JSON.stringify(frame) });
  }
  private closeOnIdentityRefusal(reason: string): void {
    const fallback = this.options.onIdentityRefused?.(reason) === true;
    this.close(fallback ? 1006 : 4410);
  }
  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true; this.generation++;
    this.notificationAbort.abort(); this.notifyQueue = [];
    for (const timer of this.redials.values()) clearTimeout(timer);
    this.redials.clear();
    this.lan?.close(); this.lan = null; this.lanCandidates.clear(); this.rememberedCandidates.clear(); this.openingRelay = null; this.connectingRelay = null;
    if (this.directoryRefresh) clearInterval(this.directoryRefresh); this.directoryRefresh = undefined;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null; this.relayConnectAttempts = 0; this.uplink?.close(); this.uplink = null;
    for (const peer of this.peers.values()) { if (peer.presenceWait) clearTimeout(peer.presenceWait); peer.channel.close(); }
    this.peers.clear(); this.drainingChannels.clear(); this.pending.clear(); this.pendingRedialAttempts.clear(); this.pendingRecoveryPeers.clear(); this.pendingBytes = 0; this.sentRequests.clear();
    // 关闭包发出去以后才报告关闭：worker 里的连接收到关闭事件后线程就会被结束，早了包就发不出去，直连的对端要等约 30 秒才知道。
    const transportClosed = this.transport?.close().catch(() => undefined) ?? Promise.resolve();
    void transportClosed.then(() => this.emit('close', code, ''));
  }
  terminate(): void { this.close(1006); }
}
