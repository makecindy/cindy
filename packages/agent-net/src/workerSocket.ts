import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import WebSocket from 'ws';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { delegationVisibleTo, extractDateHeader, type DeviceCertificate, type DeviceView, type Delegation } from '@cindy/agent-net-protocol';
import { DatagramSendQueue, verifyDelegation } from '@cindy/agent-net-relay';
import { delegatedPeerTarget, type ScopedPeerTarget } from './scopedRoutes.js';
import { MAX_CONTROL_BYTES } from '@cindy/agent-net-protocol';
import { PEER_RECOVERY_CLOSE_REASON, shortDeviceRef, type WsWireGuard } from '@cindy/device-link';
import { isWsWireGuardAuthorized } from './portableSocket.js';
import type { AgentNetSocketOptions } from './socket.js';
import { formatPeerDialReport, shouldLogPeerDial } from './peerDialLog.js';
import type { PeerDialReport, PeerRule } from './socketPorts.js';
import { DRAIN_LOW_WATER_BYTES, type PathPreference, type RelayRoute, type UdpRebindReason } from './types.js';
import type { SessionConfig, SessionHandle } from './session/peer.js';
import { WorkerSessions } from './session/workerSessions.js';
import { createAgentNetRtcHost } from './webrtcBridge.js';

export type AgentNetAppSocket = Pick<import('./socket.js').AgentNetSocket,
  'send' | 'sendGuarded' | 'scrubUnauthorizedPending' | 'close' | 'terminate' | 'bufferedAmount' | 'onDrain' | 'deviceId' |
  'replaceClient' | 'supports' | 'knowsPeer' | 'certificateFor' | 'scopedPeerTarget' | 'pathTo' | 'peerSnapshot'> & {
    relayStalled?(deviceId?: string): void;
    directStalled?(deviceId?: string): void;
    on(event: string, listener: (...args: any[]) => void): void;
    once(event: string, listener: (...args: any[]) => void): void;
    removeListener(event: string, listener: (...args: any[]) => void): void;
    useSessions?(config: SessionConfig): void;
    lastKnownCertificateFor?(id: string): DeviceCertificate | undefined;
    networkChanged?(): void;
    refreshLocalCandidates?(): void;
    setStunServers?(servers: readonly string[]): void;
    relayConnected?(): boolean;
    relayEstablished?(): boolean;
    lastRelayDrop?(): RelayDropped | null;
    closing?(): boolean;
    relayRttMs?(): number | null;
    relayRoute?(): RelayRoute | null;
    session?(key: string): SessionHandle | null;
    onSession?(listener: (key: string, session: SessionHandle) => void): void;
    sessionDevice?(key: string): string | null;
    connectSession?(key: string): Promise<boolean>;
    restrictPeers?(rule: PeerRule): void;
    setPeerPathPreference?(deviceId: string, preference: PathPreference): void;
    refreshDirectory?(): void;
  };
export function workerClient(client: AgentNetClient) {
  return { base: client.base, identity: client.identity, certificate: client.certificate, rootPublicKey: client.rootPublicKey,
    delegation: client.delegation, ownerPinnedHttp: client.transport.ownerPinnedHttp,
    ...(typeof client.clockOffsetMs === 'function' ? { clockOffsetMs: client.clockOffsetMs() } : {}) };
}
export interface AgentNetSocketLog {
  info(message: string): void;
  warn(message: string): void;
}
export interface AgentNetUplinkKeepalive {
  intervalMs: number;
  timeoutMs: number;
}
export const AGENT_NET_UPLINK_KEEPALIVE: AgentNetUplinkKeepalive = { intervalMs: 15_000, timeoutMs: 45_000 };
export const AGENT_NET_NETWORK_CHANGE_PROBE_MS = 15_000;
export const AGENT_NET_SEND_QUEUE_STALL_RECONNECT_MS = 6_000;
export const PATH_MOVE_LOG_INTERVAL_MS = 30_000;
export const AGENT_NET_RELAY_STUCK_MS = 90_000;
const DELEGATION_CLOCK_SKEW_MS = 30_000;
const RELAY_SERVER_REASONS = ['network moved', 'service restart', 'replica leaving', 'heartbeat timeout'] as const;
export type RelayLocalReason = 'heartbeat-lost' | 'network-probe' | 'send-queue-stalled' | 'local-restart';
export interface RelayDropped {
  closeCode: number | null;
  localReason: RelayLocalReason | null;
  serverReason: (typeof RELAY_SERVER_REASONS)[number] | null;
  onlineForMs: number;
  agoMs: number;
}

function freezeDelegationSnapshot(delegation: Delegation): Delegation {
  Object.freeze(delegation.issuerCertificate);
  if (delegation.scope) Object.freeze(delegation.scope);
  if (delegation.executors) {
    for (const executor of delegation.executors) {
      Object.freeze(executor.certificate);
      Object.freeze(executor);
    }
    Object.freeze(delegation.executors);
  }
  return Object.freeze(delegation);
}

const RELAY_SEND_BUFFER_CAP_BYTES = 1024 * 1024;
export type AgentNetWorkerSocketOptions = Omit<AgentNetSocketOptions, 'hasRoute'> & {
  hasRoute?: never;
  observeUdpTraffic?(read: () => { sent: number; received: number }): () => void;
  log?: AgentNetSocketLog;
  uplinkKeepalive?: AgentNetUplinkKeepalive;
  uplinkMaxQueueDelayMs?: number;
  uplinkStallReconnectMs?: number;
  networkChangeProbeMs?: number;
  pathMoveLogIntervalMs?: number;
  relayStuckMs?: number;
};

interface PeerStatus {
  available: boolean;
  path: 'direct' | 'relay' | null;
  rttMs: number | null;
  directRttMs?: number | null;
  relayRttMs?: number | null;
  pathPreference?: PathPreference;
  peerRelayVia?: 'udp' | 'websocket' | 'webrtc' | null;
  directTransport?: 'udp' | 'webrtc';
  usesSharedRelay?: boolean;
  dialing: boolean;
}

function peerRoute(status: PeerStatus | undefined): 'direct' | 'relay' | 'connecting' | null {
  if (status?.available && status.path) return status.path;
  return status?.dialing ? 'connecting' : null;
}

function peerRoutesChanged(previous: ReadonlyMap<string, PeerStatus>, next: ReadonlyMap<string, PeerStatus>): boolean {
  for (const [id, status] of next) {
    const prev = previous.get(id);
    if (peerRoute(status) !== peerRoute(prev)) return true;
    if ((status.pathPreference ?? 'auto') !== (prev?.pathPreference ?? 'auto')) return true;
    if ((status.directRttMs != null) !== (prev?.directRttMs != null)) return true;
    if ((status.relayRttMs != null) !== (prev?.relayRttMs != null)) return true;
    if ((status.peerRelayVia ?? null) !== (prev?.peerRelayVia ?? null)) return true;
    if ((status.directTransport ?? null) !== (prev?.directTransport ?? null)) return true;
  }
  for (const [id, status] of previous) if (!next.has(id) && peerRoute(status)) return true;
  return false;
}

const UDP_REBIND_REASONS: ReadonlySet<UdpRebindReason> = new Set(['network-changed', 'send-errors', 'udp-blackhole']);
function isUdpRebindReason(value: unknown): value is UdpRebindReason {
  return typeof value === 'string' && UDP_REBIND_REASONS.has(value as UdpRebindReason);
}

const TERMINATE_DRAIN_MS = 500;
const GRACEFUL_WS_CLOSE_TIMEOUT_MS = 1_500;

function closeWebSocketGracefully(ws: WebSocket, code = 1000, reason = 'client_close', timeoutMs = GRACEFUL_WS_CLOSE_TIMEOUT_MS): void {
  if (ws.readyState === WebSocket.OPEN && typeof ws.close === 'function') {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off?.('close', finish);
      ws.off?.('error', finish);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      finish();
      try { ws.terminate(); } catch { }
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    ws.once?.('close', finish);
    ws.once?.('error', finish);
    try {
      ws.close(code, reason);
      return;
    } catch {
      finish();
    }
  }
  ws.terminate();
}

export class AgentNetWorkerSocket extends EventEmitter implements AgentNetAppSocket {
  private worker!: Worker;
  private finishExecutor!: () => void;
  private refuseExecutor!: (error: unknown) => void;
  readonly executorClosed = new Promise<void>((resolve, reject) => {
    this.finishExecutor = resolve;
    this.refuseExecutor = reject;
  });
  private terminating = false;
  private readonly parentTransports = new Set<Promise<void>>();

  private monitorTransport(receipt: Promise<void>) {
    this.parentTransports.add(receipt);
    void receipt.then(() => this.parentTransports.delete(receipt), error => {
      this.parentTransports.delete(receipt);
      this.refuseExecutor(error);
    });
  }

  private async terminateExecutor() {
    if (this.terminating) return;
    this.terminating = true;
    try {
      await this.worker.terminate();
      await Promise.all(this.parentTransports);
      this.finishExecutor();
    } catch (error) { this.refuseExecutor(error); }
  }

  private readonly network = new Map<number, WebSocket>();
  private readonly http = new Map<number, AbortController>();
  private readonly known = new Set<string>();
  private directory = new Map<string, DeviceCertificate>();
  private lastCertificates = new Map<string, DeviceCertificate>();
  private delegations: Delegation[] = [];
  private status = new Map<string, PeerStatus>();
  private queued = 0;
  private remoteQueued = 0;
  private closed = false;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private renewalRefusal: { id: number; grantKey: string | null; wsIds: Set<number>; code: string | null } | null = null;
  private request = 0;
  private readonly renewals = new Map<number, { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly loggedPaths = new Map<string, 'direct' | 'relay' | null>();
  private readonly pathMovedAt = new Map<string, number>();
  private readonly seenPaths = new Map<string, 'direct' | 'relay' | null>();
  private readonly unloggedMoves = new Map<string, number>();
  private readonly relayQueues = new WeakMap<WebSocket, DatagramSendQueue>();
  private readonly sessions = new WorkerSessions((message) => { if (!this.closed) this.worker.postMessage(message); },
    (deviceId, session) => this.emit('session', deviceId, session));
  private rtcHost: ReturnType<typeof createAgentNetRtcHost> | null = null;
  private constructor(private readonly options: AgentNetWorkerSocketOptions, private client: AgentNetClient) { super(); void this.executorClosed.catch(() => {}); }
  static async open(options: AgentNetWorkerSocketOptions & { workerFile: string | URL }): Promise<AgentNetWorkerSocket> {
    options.assertCurrent?.();
    const socket = new AgentNetWorkerSocket(options, options.client);
    socket.worker = new Worker(options.workerFile, {
      name: 'cindy-agentNet',
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('AGENT_NET_WORKER_START_TIMEOUT')), 15_000); timer.unref();
      const finish = (error?: Error) => { clearTimeout(timer); if (error) reject(error); else resolve(); };
      socket.worker.on('message', (message) => {
        try {
        options.assertCurrent?.();
        if (message.type === 'ready') { finish(); return; }
        if (message.type === 'failed') {
          const error = new Error(message.code);
          const confirmed =
            message.code === 'DEVICE_REVOKED' ||
            message.code === 'PROOF_INVALID' ||
            message.code === 'CERTIFICATE_INVALID' ||
            message.code === 'DEVICE_UNKNOWN';
          finish(confirmed ? Object.assign(error, { code: message.code }) : error);
          socket.dispose(
            message.code === 'DEVICE_REVOKED' || message.code === 'AGENT_NET_CLOSED_4410' ? 4410 : 1006,
          );
          return;
        }
        socket.receive(message);
        } catch { finish(new Error('AGENT_NET_OWNER_CHANGED')); socket.terminate(); }
      });
      socket.worker.once('error', () => { finish(new Error('AGENT_NET_WORKER_FAILED')); socket.dispose(1006); });
      socket.worker.once('exit', () => { finish(new Error('AGENT_NET_WORKER_EXITED')); socket.dispose(1006); });
    });
    const { onDirectory: _directory, onDelegationRequests: _requests, onDelegations: _grants, onPathChanged: _path, onPeerDial: _peerDial, onPeerDialSlow: _peerDialSlow, onRelayReplaced, tap: _tap, client: _client, workerFile: _file, assertCurrent: _guard,
      log: _log, onLog: _onLog, uplinkKeepalive: _keepalive, uplinkMaxQueueDelayMs: _queueDelay, networkChangeProbeMs: _probe, pathMoveLogIntervalMs: _moveLog,
      relayStuckMs: _stuck, onRelayClosed: _relayClosed, onUdpRebound: _udpRebound, hasRoute: _hasRoute,
      observeUdpTraffic, native, webrtcRuntime, webrtcRole, ...portable } = options;
    if (webrtcRuntime) {
      socket.rtcHost = createAgentNetRtcHost({ create(id, events) {
        let peer;
        try { peer = webrtcRuntime.create(id, events); }
        catch (error) { socket.refuseExecutor(error); throw error; }
        const receipt = (peer as { executorClosed?: Promise<void> }).executorClosed;
        if (receipt && typeof receipt.then === 'function') socket.monitorTransport(receipt);
        else socket.refuseExecutor(new Error('DISCONNECT_UNVERIFIED'));
        return peer;
      } }, (event) => {
        if (!socket.closed) socket.worker.postMessage({ type: 'rtc-event', event });
      });
    }
    if (observeUdpTraffic) {
      const bytes = new BigUint64Array(new SharedArrayBuffer(2 * BigUint64Array.BYTES_PER_ELEMENT));
      portable.udpTraffic = bytes;
      const stop = observeUdpTraffic(() => ({ sent: Number(Atomics.load(bytes, 0)), received: Number(Atomics.load(bytes, 1)) }));
      socket.worker.once('exit', stop);
    }
    socket.worker.postMessage({ type: 'init', options: portable, client: workerClient(options.client), tap: !!options.tap,
      reportRelayReplacements: !!onRelayReplaced,
      webrtcEnabled: Boolean(webrtcRuntime),
      ...(webrtcRole ? { webrtcRole } : {}),
      nativeBinding: typeof native?.binding === 'string' ? native.binding : undefined });
    try { await ready; socket.watchRelayRestart(); setImmediate(() => { if (!socket.closed) socket.emit('open'); }); return socket; }
    catch (error) { socket.dispose(1006); throw error; }
  }
  get deviceId() { return this.client.identity.deviceId; }
  useSessions(config: SessionConfig): void { if (!this.closed) this.sessions.use(config); }
  session(key: string): SessionHandle | null { return this.closed ? null : this.sessions.session(key); }
  onSession(listener: (key: string, session: SessionHandle) => void): void { this.on('session', listener); }
  sessionDevice(key: string): string | null { return this.closed ? null : this.sessions.device(key); }
  connectSession(key: string): Promise<boolean> { return this.closed ? Promise.resolve(false) : this.sessions.connect(key); }
  networkChanged(): void {
    if (this.closed) return;
    this.client.resetMediaRoutes?.();
    for (const ws of this.network.values()) this.probeRelayConnection(ws, 'a network change');
    this.worker.postMessage({ type: 'network-changed' });
  }
  refreshLocalCandidates(): void {
    if (!this.closed) this.worker.postMessage({ type: 'refresh-local-candidates' });
  }
  setStunServers(servers: readonly string[]): void {
    if (this.closed) return;
    this.worker.postMessage({ type: 'set-stun-servers', servers: [...servers] });
  }
  relayStalled(deviceId?: string): void {
    if (this.closed) return;
    if (deviceId && this.status.get(deviceId)?.usesSharedRelay === false) return;
    if (this.relayVia === 'websocket') {
      for (const ws of this.network.values()) this.probeRelayConnection(ws, 'a relayed request timeout');
    }
    this.worker.postMessage({ type: 'relay-stalled', ...(deviceId ? { deviceId } : {}) });
  }
  directStalled(deviceId?: string): void {
    if (this.closed || !deviceId) return;
    this.worker.postMessage({ type: 'direct-stalled', deviceId });
  }
  private lastDirectoryRefreshAt = -Infinity;
  refreshDirectory(): void {
    if (this.closed) return;
    const now = performance.now();
    if (now - this.lastDirectoryRefreshAt < 1_500) return;
    this.lastDirectoryRefreshAt = now;
    this.worker.postMessage({ type: 'refresh-directory' });
  }
  private readonly probing = new WeakSet<WebSocket>();
  private relayOpen = 0;
  relayConnected(): boolean { return this.relayOpen > 0; }
  private confirmedRelay = 0;
  relayEstablished(): boolean { return this.network.get(this.confirmedRelay)?.readyState === WebSocket.OPEN; }
  private relayDrop: Omit<RelayDropped, 'agoMs'> & { at: number } | null = null;
  private readonly unconfirmedRelayDrops = new Map<number, NonNullable<AgentNetWorkerSocket['relayDrop']>>();
  lastRelayDrop(): RelayDropped | null {
    if (!this.relayDrop) return null;
    const { at, ...drop } = this.relayDrop;
    return { ...drop, agoMs: Math.round(performance.now() - at) };
  }
  closing(): boolean { return this.closed || this.closeTimer !== undefined; }
  setDuplicateIdentityCooldown(active: boolean): void {
    if (!this.closed) this.worker.postMessage({ type: 'duplicate-identity-cooldown', active });
  }
  relayRttMs(): number | null { return this.relayOpen > 0 ? this.relayRtt : null; }
  private relayRtt: number | null = null;
  private relayVia: RelayRoute['via'] = 'websocket';
  private relayUdpRtt: number | null = null;
  relayRoute(): RelayRoute | null {
    if (this.closed || this.relayOpen === 0) return null;
    return this.relayVia === 'udp' ? { via: 'udp', rttMs: this.relayUdpRtt } : { via: 'websocket', rttMs: this.relayRtt };
  }
  private noteRelayRoute(route: unknown): void {
    const reported = route && typeof route === 'object' ? route as Partial<RelayRoute> : null;
    const via: RelayRoute['via'] = reported?.via === 'udp' ? 'udp' : 'websocket';
    const rtt = via === 'udp' ? reported?.rttMs : null;
    this.relayUdpRtt = typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 ? rtt : null;
    if (via === this.relayVia) return;
    this.relayVia = via;
    const suspension = via === 'websocket' ? reported?.udpSuspension : undefined;
    const cause = suspension?.reason === 'probe-failed' ? 'failed full-size UDP probe'
      : suspension?.reason === 'data-silence' ? 'carried no data back'
        : suspension?.reason === 'request-timeouts' ? 'session requests over it timed out'
          : suspension?.reason === 'unacked-sends' ? 'packets sent over it went unacknowledged' : null;
    const why = cause && typeof suspension?.cooldownMs === 'number'
      ? ` (relay UDP answered registrations but ${cause}; retrying UDP in ${Math.round(suspension.cooldownMs / 1000)}s)`
      : '';
    this.options.log?.info(`agent-net relayed datagrams now go over the relay ${via === 'udp' ? 'UDP port' : 'WebSocket'}${why}`);
    this.emit('relay-route', via);
  }
  private engine: 'native' | 'wasm' | null = null;
  engineInUse(): 'native' | 'wasm' | null { return this.engine; }
  private noteEngine(engine: unknown, code: unknown): void {
    if (engine !== 'native' && engine !== 'wasm') return;
    this.engine = engine;
    const reason = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : null;
    if (engine === 'native') this.options.log?.info('agent-net transport runs on the native engine');
    else if (reason) {
      this.options.log?.warn(`agent-net native engine unavailable (${reason}); the transport runs on WASM`);
      this.options.native?.onFallback?.(reason);
    }
  }
  private readonly pingSentAt = new WeakMap<WebSocket, number>();
  private pingRelay(ws: WebSocket): void {
    this.pingSentAt.set(ws, performance.now());
    ws.ping();
  }
  private relayCounted(delta: 1 | -1): void {
    const before = this.relayOpen > 0;
    this.relayOpen = Math.max(0, this.relayOpen + delta);
    if (this.relayOpen > 0) this.stopRelayWatch();
    else {
      if (before) this.relayAttemptAt = performance.now();
      this.watchRelayRestart();
    }
    if (!this.closed && before !== this.relayOpen > 0) this.emit('relay', this.relayOpen > 0);
  }
  private relayAttemptAt = performance.now();
  private relayWatch: ReturnType<typeof setTimeout> | null = null;
  private stopRelayWatch(): void { if (this.relayWatch) { clearTimeout(this.relayWatch); this.relayWatch = null; } }
  private watchRelayRestart(): void {
    if (this.closed || this.relayOpen > 0 || this.relayWatch) return;
    const stuckMs = this.options.relayStuckMs ?? AGENT_NET_RELAY_STUCK_MS;
    const wait = Math.max(0, stuckMs - (performance.now() - this.relayAttemptAt)), due = performance.now() + wait;
    this.relayWatch = setTimeout(() => {
      this.relayWatch = null;
      if (this.closed || this.relayOpen > 0) return;
      const now = performance.now();
      if (now - due > stuckMs) this.relayAttemptAt = now;
      else if (now - this.relayAttemptAt >= stuckMs) {
        this.options.log?.warn(`agent-net relay connection is down and no reconnect was attempted for ${Math.round((now - this.relayAttemptAt) / 1000)}s; restarting it`);
        this.relayAttemptAt = now;
        this.worker.postMessage({ type: 'relay-restart' });
      }
      this.watchRelayRestart();
    }, wait);
    (this.relayWatch as { unref?: () => void }).unref?.();
  }
  private probeRelayConnection(ws: WebSocket, reason: string): void {
    if (typeof ws.ping !== 'function' || ws.readyState !== WebSocket.OPEN || this.probing.has(ws)) return;
    this.probing.add(ws);
    let answered = false;
    const pong = () => { answered = true; };
    ws.once('pong', pong);
    const timer = setTimeout(() => {
      this.probing.delete(ws); ws.off('pong', pong);
      if (answered || this.closed || ws.readyState !== WebSocket.OPEN) return;
      this.options.log?.warn(`agent-net relay connection did not answer after ${reason}; reconnecting`);
      this.noteLocalRelayEnd(ws, 'network-probe');
      ws.terminate();
    }, this.options.networkChangeProbeMs ?? AGENT_NET_NETWORK_CHANGE_PROBE_MS);
    (timer as { unref?: () => void }).unref?.();
    try { this.pingRelay(ws); } catch { }
  }
  restrictPeers(rule: PeerRule): void {
    if (!this.closed) this.worker.postMessage({ type: 'restrict', rule: { allowed: rule.allowed && [...rule.allowed], refused: [...rule.refused] } });
  }
  setPeerPathPreference(deviceId: string, preference: PathPreference): void {
    if (!this.closed) this.worker.postMessage({ type: 'set-peer-path-preference', deviceId, preference });
  }
  get bufferedAmount() { return this.queued + this.remoteQueued; }
  onDrain(listener: () => void): void { this.on('drain', listener); }
  private drainArmed = false;
  private drained(): void {
    if (!this.drainArmed || this.closed || this.bufferedAmount > DRAIN_LOW_WATER_BYTES) return;
    this.drainArmed = false;
    this.emit('drain');
  }
  private setRemoteQueued(queued: number): void {
    const before = this.remoteQueued;
    this.remoteQueued = queued;
    if (queued < before) this.drained();
  }
  knowsPeer(id: string) { return this.known.has(id); }
  supports(id: string) { return !this.closed && this.status.get(id)?.available === true; }
  certificateFor(id: string) { return this.directory.get(id); }
  lastKnownCertificateFor(id: string) { return this.directory.get(id) ?? this.lastCertificates.get(id); }
  private verifiedDelegations = new WeakMap<Delegation, { rootPublicKey: string; notBefore: number; expiresAt: number }>();
  private rememberVerifiedDelegation(delegation: Delegation): void {
    const notBefore = Math.max(delegation.issuedAt, delegation.issuerCertificate.issuedAt) - DELEGATION_CLOCK_SKEW_MS;
    const expiresAt = Math.min(delegation.expiresAt, delegation.issuerCertificate.expiresAt);
    this.verifiedDelegations.set(delegation, { rootPublicKey: this.client.rootPublicKey, notBefore, expiresAt });
  }
  private delegationValid(delegation: Delegation, now = Date.now()): boolean {
    const cached = this.verifiedDelegations.get(delegation);
    if (cached && cached.rootPublicKey === this.client.rootPublicKey
      && now >= cached.notBefore && now < cached.expiresAt) {
      return true;
    }
    if (!verifyDelegation(this.client.rootPublicKey, delegation, now)) {
      this.verifiedDelegations.delete(delegation);
      return false;
    }
    this.rememberVerifiedDelegation(delegation);
    return true;
  }
  scopedPeerTarget(peer: string): ScopedPeerTarget | null {
    this.options.assertCurrent?.();
    if (this.closed || this.closeTimer) return null;
    if (this.client.delegation) {
      const own = this.delegations.find(d => delegationVisibleTo(d, this.client.identity, this.client.delegation));
      const target = own ? delegatedPeerTarget(own, peer, 'guest') : null;
      return target && this.delegationValid(own!) ? target : null;
    }
    for (const delegation of this.delegations) {
      const target = delegatedPeerTarget(delegation, peer, 'host');
      if (target && delegationVisibleTo(delegation, this.client.identity)
        && this.delegationValid(delegation)) return target;
    }
    return null;
  }
  pathTo(id: string) { return this.status.get(this.sessions.device(id) ?? id)?.path ?? null; }
  peerSnapshot(id: string) {
    const status = this.status.get(this.sessions.device(id) ?? id);
    return status?.path ? {
      path: status.path,
      rttMs: status.rttMs,
      ...(status.directRttMs !== undefined ? { directRttMs: status.directRttMs } : {}),
      ...(status.relayRttMs !== undefined ? { relayRttMs: status.relayRttMs } : {}),
      ...(status.pathPreference !== undefined ? { pathPreference: status.pathPreference } : {}),
    } : null;
  }
  peerRoutes(): Array<{
    deviceId: string;
    path: 'direct' | 'relay' | 'connecting';
    rttMs: number | null;
    directRttMs?: number | null;
    relayRttMs?: number | null;
    pathPreference?: PathPreference;
    peerRelayVia?: 'udp' | 'websocket' | 'webrtc';
    directTransport?: 'udp' | 'webrtc';
  }> {
    if (this.closed || this.closeTimer) return [];
    const routes = [];
    for (const [deviceId, status] of this.status) {
      if (deviceId === this.deviceId || !this.directory.has(deviceId)) continue;
      const path = peerRoute(status);
      if (path) {
        routes.push({
          deviceId,
          path,
          rttMs: status.rttMs,
          ...(status.directRttMs !== undefined ? { directRttMs: status.directRttMs } : {}),
          ...(status.relayRttMs !== undefined ? { relayRttMs: status.relayRttMs } : {}),
          ...(status.pathPreference !== undefined ? { pathPreference: status.pathPreference } : {}),
          ...(status.peerRelayVia ? { peerRelayVia: status.peerRelayVia } : {}),
          ...(status.directTransport ? { directTransport: status.directTransport } : {}),
        });
      }
    }
    return routes;
  }
  send(frame: string): void {
    this.postFrame(frame);
  }
  sendGuarded(frame: string, wireGuard: WsWireGuard): void {
    this.postFrame(frame, wireGuard);
  }
  scrubUnauthorizedPending(): void {
    if (this.closed) return;
    this.options.assertCurrent?.();
    this.worker.postMessage({ type: 'scrub-pending' });
  }
  private postFrame(frame: string, wireGuard?: WsWireGuard): void {
    this.options.assertCurrent?.();
    let handoffOnClose = false;
    if (wireGuard && !isWsWireGuardAuthorized(wireGuard)) {
      if (wireGuard.replacement === null) return;
      frame = wireGuard.replacement;
      wireGuard = undefined;
      handoffOnClose = true;
    }
    const bytes = Buffer.byteLength(frame);
    if (this.closed) throw new Error('AGENT_NET_SOCKET_CLOSED');
    if (bytes > 2 * 1024 * 1024 || this.queued + bytes > 8 * 1024 * 1024) throw new Error('BACKPRESSURE');
    this.queued += bytes;
    const transferGuard = wireGuard?.epochs?.length
      ? { epochs: wireGuard.epochs, replacement: wireGuard.replacement }
      : undefined;
    this.worker.postMessage({
      type: 'frame',
      frame,
      bytes,
      ...(transferGuard ? { wireGuard: transferGuard } : {}),
      ...(handoffOnClose ? { handoffOnClose: true } : {}),
    });
    if (this.bufferedAmount > DRAIN_LOW_WATER_BYTES) this.drainArmed = true;
  }
  replaceClient(next: AgentNetClient): Promise<void> {
    this.options.assertCurrent?.();
    if (this.closed || this.renewals.size) return Promise.reject(new Error('AGENT_NET_SOCKET_CLOSED'));
    const id = ++this.request;
    const grantKey = next.delegation ? `${next.delegation.id}:${next.delegation.expiresAt}` : null;
    this.renewalRefusal = { id, grantKey, wsIds: new Set(), code: null };
    return new Promise<void>((resolve, reject) => {
      const clearRefusal = () => { if (this.renewalRefusal?.id === id) this.renewalRefusal = null; };
      const timer = setTimeout(() => { this.renewals.delete(id); clearRefusal(); reject(new Error('AGENT_NET_RENEW_TIMEOUT')); }, 15_000); timer.unref();
      this.renewals.set(id, {
        resolve: () => { clearRefusal(); this.client = next; this.verifiedDelegations = new WeakMap(); resolve(); },
        reject: (error) => { clearRefusal(); reject(error); },
        timer,
      });
      this.worker.postMessage({ type: 'renew', id, client: workerClient(next) });
    });
  }
  private receive(message: any): void {
    if (this.closed) {
      if (message?.type === 'rtc-command' && (message.command?.action === 'send' || message.command?.action === 'close')) {
        void this.rtcHost?.command(message.command);
        return;
      }
      if (message?.type === 'closed') {
        this.rtcHost?.dispose();
        this.rtcHost = null;
        void this.terminateExecutor();
      }
      return;
    }
    if (this.sessions.receive(message)) return;
    if (message.type === 'rtc-command') { void this.rtcHost?.command(message.command); return; }
    if (message.type === 'http-request') { void this.controlRequest(message); return; }
    if (message.type === 'http-cancel') { this.http.get(message.id)?.abort(); return; }
    if (message.type === 'ack') { this.queued = Math.max(0, this.queued - message.bytes); this.drained(); return; }
    if (message.type === 'renewed') {
      const pending = this.renewals.get(message.id); if (!pending) return;
      this.renewals.delete(message.id); clearTimeout(pending.timer);
      if (message.code) pending.reject(new Error(message.code)); else pending.resolve(); return;
    }
    if (message.type === 'closed') { this.dispose(message.code, false, message.reason === PEER_RECOVERY_CLOSE_REASON ? PEER_RECOVERY_CLOSE_REASON : ''); return; }
    if (message.type === 'relay-connected') {
      if (message.id <= this.confirmedRelay) return;
      this.confirmedRelay = message.id;
      this.relayDrop = this.unconfirmedRelayDrops.get(message.id) ?? this.relayDrop;
      for (const id of this.unconfirmedRelayDrops.keys()) if (id <= message.id) this.unconfirmedRelayDrops.delete(id);
      return;
    }
    if (message.type === 'relay-replaced') { this.options.onRelayReplaced?.(); return; }
    if (message.type === 'relay-closed') {
      if (typeof message.localReason === 'string' && /^[A-Z0-9_]{1,80}$/.test(message.localReason)) {
        this.options.log?.warn(`agent-net relay connection was ended by this device (${message.localReason}); reconnecting`);
      }
      if ((message.localReason === 'AGENT_NET_UPGRADE_401' || message.localReason === 'AGENT_NET_UPGRADE_403')
        && (message.code === 4401 || message.code === 4403)) {
        const grant = typeof message.grant?.id === 'string' && message.grant.id.length > 0 && message.grant.id.length <= 128
          && typeof message.grant.expiresAt === 'number' && Number.isFinite(message.grant.expiresAt)
          ? { id: message.grant.id, expiresAt: message.grant.expiresAt } : undefined;
        this.options.onRelayClosed?.(message.code, undefined, message.localReason, grant);
      }
      return;
    }
    if (message.type === 'udp-rebound') {
      const reason = isUdpRebindReason(message.reason) ? message.reason : null;
      this.options.log?.info(`agent-net rebound UDP socket (reason=${reason ?? 'unknown'})`);
      if (reason) this.options.onUdpRebound?.(reason);
      return;
    }
    if (message.type === 'delegation-requests') { this.options.onDelegationRequests?.(message.requests); return; }
    if (message.type === 'delegations') {
      this.verifiedDelegations = new WeakMap();
      const verified: Delegation[] = [];
      if (Array.isArray(message.delegations)) {
        for (const d of message.delegations as unknown[]) {
          if (verifyDelegation(this.client.rootPublicKey, d)
            && d.networkId === this.client.certificate.networkId
            && delegationVisibleTo(d, this.client.identity, this.client.delegation)) {
            const frozen = freezeDelegationSnapshot(d);
            this.rememberVerifiedDelegation(frozen);
            verified.push(frozen);
          }
        }
      }
      this.delegations = verified;
      this.options.onDelegations?.(this.delegations);
      this.emit('delegations', this.delegations);
      return;
    }
    if (message.type === 'directory') {
      const directory = message.directory as DeviceView[];
      this.directory = new Map(directory.map((view) => [view.certificate.deviceId, view.certificate]));
      for (const view of directory) { this.known.add(view.certificate.deviceId); this.lastCertificates.set(view.certificate.deviceId, view.certificate); }
      if (!message.cached) this.options.onDirectory?.(directory);
      this.emit('directory', directory);
      return;
    }
    if (message.type === 'status') {
      this.setRemoteQueued(message.queued);
      const previous = this.status;
      this.status = new Map(message.peers);
      for (const id of message.known) this.known.add(id);
      this.noteRelayRoute(message.relayRoute);
      if (this.options.log) for (const [id, status] of this.status) this.logPath(id, status?.path, true);
      if (this.listenerCount('peer-routes-changed') && peerRoutesChanged(previous, this.status)) this.emit('peer-routes-changed');
      return;
    }
    if (message.type === 'buffered') { this.setRemoteQueued(message.queued); return; }
    if (message.type === 'path') { this.logPath(message.id, message.path); this.options.onPathChanged?.(message.id, message.path); return; }
    if (message.type === 'peer-dial') { this.notePeerDial(message.id, message.report); return; }
    if (message.type === 'frame-in') { this.emit('message', { toString: () => message.frame }); return; }
    if (message.type === 'log' && typeof message.message === 'string') {
      if (message.level === 'warn') this.options.log?.warn(message.message);
      else if (message.level === 'info') this.options.log?.info(message.message);
      return;
    }
    if (message.type === 'tap') { this.options.tap?.(message.data, message.via); return; }
    if (message.type === 'engine') { this.noteEngine(message.engine, message.code); return; }
    if (message.type === 'ws-open') {
      this.relayAttemptAt = performance.now();
      const grant = typeof message.grant?.id === 'string' && message.grant.id.length > 0 && message.grant.id.length <= 128
        && typeof message.grant.expiresAt === 'number' && Number.isFinite(message.grant.expiresAt)
        ? { id: message.grant.id, expiresAt: message.grant.expiresAt } : undefined;
      const expected = this.client.base.replace(/^http/, 'ws') + this.client.path('/ws');
      if (message.url !== expected || this.network.size >= 4 || this.network.has(message.id)) { this.dispose(1006); return; }
      const refusal = this.renewalRefusal;
      if (refusal && (refusal.grantKey === null || (grant !== undefined && `${grant.id}:${grant.expiresAt}` === refusal.grantKey))) {
        refusal.wsIds.add(message.id);
        refusal.code = null;
      }
      const factory = this.client.transport.createWebSocket ?? ((url: string, options: WebSocket.ClientOptions) => new WebSocket(url, options));
      let relayClosed!: () => void;
      this.monitorTransport(new Promise<void>(resolve => { relayClosed = resolve; }));
      void Promise.resolve(factory(message.url, { headers: message.headers, maxPayload: MAX_CONTROL_BYTES })).then((ws) => {
        if (ws instanceof WebSocket) {
          if (ws.readyState === WebSocket.CLOSED) relayClosed();
          else ws.once('close', relayClosed);
        } else this.refuseExecutor(new Error('DISCONNECT_UNVERIFIED'));
        const discard = () => { ws.on('error', () => {}); ws.terminate(); };
        try { this.options.assertCurrent?.(); } catch { discard(); this.terminate(); return; }
        if (this.closed) { discard(); return; }
        this.network.set(message.id, ws);
        const relay = (event: string, value?: unknown, binary?: boolean, date?: string | null) => {
          if (!this.closed) this.worker.postMessage({ type: 'ws-event', id: message.id, event, value, binary, ...(date ? { date } : {}) });
        };
        let opened = false, openedAt = 0;
        ws.once('upgrade', (response) => {
          const date = extractDateHeader(response?.headers);
          if (date) this.client.syncClockOffsetFromDate?.(date);
          relay('upgrade', undefined, undefined, date);
        });
        ws.on('open', () => {
          opened = true;
          openedAt = performance.now();
          if (this.renewalRefusal?.wsIds.has(message.id)) this.renewalRefusal.code = null;
          this.relayCounted(1);
          this.options.log?.info(`agent-net relay connection opened (${this.network.size} open)`);
          this.watchRelayConnection(ws);
          relay('open');
        });
        ws.on('message', (value, binary) => relay('message', new Uint8Array(Buffer.isBuffer(value) ? value : Buffer.from(value as ArrayBuffer)), binary));
        ws.on('error', () => relay('error'));
        ws.on('unexpected-response', (_req, response) => {
          response.resume();
          if ((response.statusCode === 401 || response.statusCode === 403) && this.renewalRefusal?.wsIds.has(message.id)) {
            this.renewalRefusal.code = 'AGENT_NET_UPGRADE_' + response.statusCode;
          }
          const date = extractDateHeader(response.headers);
          if (date) this.client.syncClockOffsetFromDate?.(date);
          this.options.log?.warn(`agent-net relay connection refused status=${response.statusCode}`);
          relay('unexpected-response', response.statusCode, undefined, date);
        });
        ws.on('close', (code, reason) => {
          const current = this.network.get(message.id) === ws;
          if (current) this.network.delete(message.id);
          if (opened) this.relayCounted(-1);
          if (!this.closed && current) {
            if ([4401, 4403, 4408, 4410].includes(code) && this.renewalRefusal?.wsIds.has(message.id)) {
              this.renewalRefusal.code = 'AGENT_NET_CLOSED_' + code;
            }
            const text = reason.toString();
            const category = ['access unavailable', 'access revoked', 'credential expired', 'network moved', 'service restart', 'heartbeat timeout'].includes(text)
              ? text : text ? 'other' : 'empty';
            this.options.log?.info(`agent-net relay connection ${opened ? 'closed' : 'failed'} code=${code} reason=${category}`);
            this.options.onRelayClosed?.(code, category, undefined, grant);
            this.emit('relay-closed', code, category);
          }
          if (opened && !this.closed && message.id >= this.confirmedRelay) {
            const localReason = this.relayLocalEnds.get(ws) ?? null;
            const at = performance.now();
            const drop = {
              closeCode: localReason ? null : code, localReason,
              serverReason: localReason ? null : RELAY_SERVER_REASONS.find(known => known === reason.toString()) ?? null,
              onlineForMs: Math.round(at - openedAt), at,
            };
            if (message.id === this.confirmedRelay) this.relayDrop = drop;
            else {
              this.unconfirmedRelayDrops.set(message.id, drop);
              if (this.unconfirmedRelayDrops.size > 4) this.unconfirmedRelayDrops.delete(this.unconfirmedRelayDrops.keys().next().value!);
            }
          }
          relay('close', code);
        });
      }).catch(() => {
        this.refuseExecutor(new Error('DISCONNECT_UNVERIFIED'));
        relayClosed();
        if (!this.closed) this.worker.postMessage({ type: 'ws-event', id: message.id, event: 'error' });
      });
      return;
    }
    const ws = this.network.get(message.id);
    if (message.type === 'ws-close') {
      this.network.delete(message.id);
      if (ws) {
        this.noteLocalRelayEnd(ws, 'local-restart');
        const validCode = typeof message.code === 'number' && Number.isInteger(message.code)
          && (message.code === 1000 || (message.code >= 3000 && message.code <= 4999));
        if (validCode) {
          const reason = typeof message.reason === 'string' && Buffer.byteLength(message.reason, 'utf8') <= 123
            ? message.reason : 'client_close';
          closeWebSocketGracefully(ws, message.code, reason);
        } else {
          ws.terminate();
        }
      }
    }
    else if (message.type === 'ws-send' && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < RELAY_SEND_BUFFER_CAP_BYTES) {
      this.sendToRelay(ws, message.data);
    }
  }
  private readonly relayStallTimers = new WeakMap<WebSocket, ReturnType<typeof setTimeout>>();

  private clearRelayStallTimer(ws: WebSocket): void {
    const timer = this.relayStallTimers.get(ws);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.relayStallTimers.delete(ws);
    }
  }

  private armRelayStallWatchdog(ws: WebSocket): void {
    if (this.relayStallTimers.has(ws)) return;
    const stallReconnectMs = this.options.uplinkStallReconnectMs ?? AGENT_NET_SEND_QUEUE_STALL_RECONNECT_MS;
    if (!Number.isFinite(stallReconnectMs) || stallReconnectMs <= 0) return;
    const timer = setTimeout(() => {
      this.relayStallTimers.delete(ws);
      if (this.closed || ws.readyState !== WebSocket.OPEN) return;
      this.options.log?.warn(
        `agent-net relay send queue remained stalled for ${Math.round(stallReconnectMs)}ms (${ws.bufferedAmount} bytes waiting); reconnecting`,
      );
      this.noteLocalRelayEnd(ws, 'send-queue-stalled');
      ws.terminate();
    }, stallReconnectMs);
    (timer as { unref?: () => void }).unref?.();
    this.relayStallTimers.set(ws, timer);
  }

  private sendToRelay(ws: WebSocket, data: string | Uint8Array): void {
    let queue = this.relayQueues.get(ws);
    if (!queue) {
      queue = new DatagramSendQueue(ws, {
        stateChanged: (stalled) => {
          if (stalled) {
            this.probeRelayConnection(ws, 'a stalled relay send queue');
            this.armRelayStallWatchdog(ws);
          } else {
            this.clearRelayStallTimer(ws);
          }
        },
        stalled: (waitedMs, bufferedBytes) => {
          this.options.log?.warn(`agent-net relay send queue has not moved for ${Math.round(waitedMs)}ms`
            + ` (${bufferedBytes} bytes waiting); dropping new datagrams until it does, the transport resends them`);
        },
        moving: (dropped, droppedBytes, bufferedBytes) => {
          if (!this.closed) this.options.log?.info(`agent-net relay send queue moving again; dropped ${dropped} datagrams`
            + ` (${Math.round(droppedBytes / 1024)} KiB, ${bufferedBytes} bytes still waiting)`);
        },
      }, this.options.uplinkMaxQueueDelayMs);
      this.relayQueues.set(ws, queue);
      ws.once('close', () => this.clearRelayStallTimer(ws));
    }
    if (typeof data === 'string') queue.sendControl(data);
    else queue.sendDatagram(Buffer.from(data));
  }
  private readonly relayLocalEnds = new WeakMap<WebSocket, RelayLocalReason>();
  private noteLocalRelayEnd(ws: WebSocket, reason: RelayLocalReason): void {
    if (ws.readyState === WebSocket.OPEN && !this.relayLocalEnds.has(ws)) this.relayLocalEnds.set(ws, reason);
  }
  private watchRelayConnection(ws: WebSocket): void {
    if (typeof ws.ping !== 'function') return;
    const { intervalMs, timeoutMs } = this.options.uplinkKeepalive ?? AGENT_NET_UPLINK_KEEPALIVE;
    let lastPongAt = performance.now(), lastTickAt = lastPongAt;
    ws.on('pong', () => {
      lastPongAt = performance.now();
      const sent = this.pingSentAt.get(ws);
      if (sent !== undefined) { this.pingSentAt.delete(ws); this.relayRtt = Math.round(lastPongAt - sent); }
    });
    try { this.pingRelay(ws); } catch { }
    const timer = setInterval(() => {
      const now = performance.now();
      if (now - lastTickAt > intervalMs * 2) lastPongAt = now;
      lastTickAt = now;
      if (this.closed || ws.readyState !== WebSocket.OPEN) { clearInterval(timer); return; }
      const silentMs = now - lastPongAt;
      if (silentMs >= timeoutMs) {
        clearInterval(timer);
        this.options.log?.warn(`agent-net relay connection is not answering (no pong for ${Math.round(silentMs)}ms,`
          + ` ${ws.bufferedAmount} bytes waiting to be sent); reconnecting`);
        this.noteLocalRelayEnd(ws, 'heartbeat-lost');
        ws.terminate();
        return;
      }
      try { this.pingRelay(ws); } catch { }
    }, intervalMs);
    timer.unref?.();
    ws.once('close', () => clearInterval(timer));
  }
  private notePeerDial(id: unknown, report: PeerDialReport): void {
    if (typeof id !== 'string') return;
    this.options.onPeerDial?.(id, report);
    if (!this.options.log || !shouldLogPeerDial(report)) return;
    const line = `agent-net dial peer=${shortDeviceRef(id)} ${formatPeerDialReport(report)}`;
    if (report.outcome === 'failed') this.options.log.warn(line); else this.options.log.info(line);
  }
  private logPath(id: unknown, path: unknown, moved = false): void {
    if (typeof id !== 'string' || !this.options.log) return;
    const next = path === 'direct' || path === 'relay' ? path : null;
    const seen = this.seenPaths.get(id) ?? null;
    this.seenPaths.set(id, next);
    if (seen && next && seen !== next) this.unloggedMoves.set(id, (this.unloggedMoves.get(id) ?? 0) + 1);
    const previous = this.loggedPaths.get(id) ?? null;
    const moves = this.unloggedMoves.get(id) ?? 0;
    let message: string;
    if (moved) {
      if (!previous || !next || (previous === next && moves === 0)) return;
      const now = performance.now(), last = this.pathMovedAt.get(id);
      if (last !== undefined && now - last < (this.options.pathMoveLogIntervalMs ?? PATH_MOVE_LOG_INTERVAL_MS)) return;
      this.pathMovedAt.set(id, now);
      message = previous === next ? `back on ${next}` : `moved from ${previous} to ${next}`;
      if (moves > 1 && last !== undefined) message += ` (${moves} moves seen in the last ${Math.round((now - last) / 1000)}s)`;
    } else {
      if (previous === next) return;
      message = next ? `connected via ${next}` : 'disconnected';
      if (!next) {
        this.pathMovedAt.delete(id);
        if (moves > 0) message += ` (${moves} ${moves === 1 ? 'move' : 'moves'} seen since the last path log)`;
      }
    }
    this.unloggedMoves.delete(id);
    this.loggedPaths.set(id, next);
    this.options.log.info(`agent-net peer ${shortDeviceRef(id)} ${message}`);
  }
  private async controlRequest(message: any): Promise<void> {
    const controller = new AbortController();
    try {
      this.options.assertCurrent?.();
      const expected = message.method === 'GET' ? [this.client.path('/directory'), '/api/agent-net/info']
        : message.method === 'POST' ? [this.client.path('/notify')] : [];
      if (!expected.some((path) => message.url === this.client.base + path) || this.http.size >= 4 || this.http.has(message.id)
        || (message.body !== undefined && (typeof message.body !== 'string' || Buffer.byteLength(message.body) > 16_384))) {
        throw new Error('AGENT_NET_INVALID_CONTROL_REQUEST');
      }
      this.http.set(message.id, controller);
      const response = await (this.client.transport.fetch ?? fetch)(message.url, { method: message.method,
        headers: message.headers, ...(message.body ? { body: message.body } : {}), redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
      const date = response.redirected ? null : extractDateHeader(response.headers);
      if (date) this.client.syncClockOffsetFromDate?.(date);
      const parts: Uint8Array[] = []; let size = 0;
      const reader = response.body?.getReader();
      try {
        if (reader) while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          size += chunk.value.length;
          if (size > MAX_CONTROL_BYTES) throw new Error('AGENT_NET_CONTROL_TOO_LARGE');
          parts.push(chunk.value);
        }
      } finally { if (reader) { await reader.cancel().catch(() => undefined); reader.releaseLock(); } }
      this.options.assertCurrent?.();
      if (!this.closed && !controller.signal.aborted) this.worker.postMessage({ type: 'http-result', id: message.id,
        status: response.status, body: new Uint8Array(Buffer.concat(parts)), ...(date ? { date } : {}) });
    } catch {
      if (!this.closed) this.worker.postMessage({ type: 'http-result', id: message.id, error: true });
    } finally { if (this.http.get(message.id) === controller) this.http.delete(message.id); }
  }
  private dispose(code: number, drainWorker = false, reason = '') {
    if (this.closed) return; this.closed = true;
    this.options.log?.info(`agent-net socket closed code=${code}`);
    this.loggedPaths.clear(); this.pathMovedAt.clear(); this.seenPaths.clear(); this.unloggedMoves.clear();
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.stopRelayWatch();
    for (const request of this.http.values()) request.abort(); this.http.clear();
    for (const ws of this.network.values()) {
      this.clearRelayStallTimer(ws);
      closeWebSocketGracefully(ws);
    }
    this.network.clear();
    const refusal = this.renewalRefusal;
    this.renewalRefusal = null;
    for (const [id, request] of this.renewals) {
      clearTimeout(request.timer);
      const reason = refusal && refusal.id === id && refusal.code ? refusal.code : 'AGENT_NET_SOCKET_CLOSED';
      request.reject(new Error(reason));
    }
    this.renewals.clear(); this.status.clear(); this.delegations = []; this.verifiedDelegations = new WeakMap(); this.queued = 0; this.remoteQueued = 0;
    this.sessions.closeAll('DEVICE_OFFLINE');
    if (drainWorker) {
      setTimeout(() => {
        this.rtcHost?.dispose();
        this.rtcHost = null;
        void this.terminateExecutor();
      }, TERMINATE_DRAIN_MS).unref();
    } else {
      this.rtcHost?.dispose();
      this.rtcHost = null;
      void this.terminateExecutor();
    }
    setImmediate(() => this.emit('close', code, reason));
  }
  close(code = 1000) { if (!this.closed && !this.closeTimer) { this.worker.postMessage({ type: 'close', code }); this.closeTimer = setTimeout(() => this.dispose(code), 2000); this.closeTimer.unref(); } }
  terminate() {
    if (this.closed) return;
    if (!this.closeTimer) this.worker.postMessage({ type: 'close', code: 1006 });
    this.dispose(1006, true);
  }
}
