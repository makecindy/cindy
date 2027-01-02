import {
  DEVICE_LINK_CAPABILITY_GITHUB_READ_V1, DeviceLinkError, HistoryViewDeltaCache, InboundInvokeTransferOptions, InvokeDeltaBases,
  InvokeResultCache, InvokeScheduler, PEER_OFFLINE_UNCONFIRMED_MESSAGE, PROTOCOL_VERSION, RemoteListingReadCoalescer, RetiredInvokeTracker, SessionMessageReuse, StallDiagnostics, acceptedPushDeflateDictionaries,
  bypassInvokeScheduling, decodeModelSpeedPayload, decodePushTransfer, decodeSessionTagCatalog, encodeInvokeResultTransfer,
  encodeModelSpeedPayload, encodePushTransfer, isEncodedPushPayload, isHistoryViewDeltaMiss, pushDeflateCapabilities,
  isMediaPlaybackRead, isFilePeerStreamRead, isFilePeerStreamTransfer, isPeerResetRetryableInvoke, isPeerResetRetryableReadChannel, isRemoteAgentBulkInvoke, isRemoteAgentUploadChunk, isScopedPeer, isSharedTaskPeer, isUnlinkedPushChannel, DL_REMOTE_TERMINAL_CHANNEL, DL_REMOTE_TERMINAL_EVENT_CHANNEL, DL_SUBSCRIBE_CHANNEL, DL_UNSUBSCRIBE_CHANNEL, DL_VOICE_CALL_CHANNEL, REMOTE_DESKTOP_CHANNEL, requestSessionTagCatalog, isLatestHistoryRead, resolveInvokePriority,
  type ListingUnderlyingControls, type DeviceLinkErrorCode, type DeviceLinkPeerLinkSnapshot, type DeviceLinkPeerRouteStateChanged, type DeviceLinkTransferCodec,
  type Envelope, type InvokePayload, type InvokeResultPayload, type LinkAcceptPayload, type LinkCloseReason, type OutboundSendGuard, type PresenceSnapshot,
  type PushPayload, diagnosticChannel, diagnosticRef, diagnosticRequestRef, isInteractionDiagnosticChannel, invokeIntendedHoldMs, shortDeviceRef,
} from '@cindy/device-link';
import { EXPIRED_BEFORE_DELIVERY, SessionError, newSessionRequestId, type SessionHandle, type SessionHandlers, type SessionRequest, type SessionResult } from './peer.js';
import type { SessionLane } from './lanes.js';
import { ReturnTrafficSummary, returnTrafficKind, type ReturnTrafficSample } from './returnTraffic.js';
import { SESSION_INVOKE_REPLAY, type PeerInvokePayload, type PeerLinkMergedMethod, type PeerLinkRoutedMethod, type PeerLinks } from './peerLinks.js';

type PushOwnerStamp = NonNullable<PushPayload['ownerStamp']>;

export function agentNetSessionLane(channel: string, background?: boolean): SessionLane {
  const priority = resolveInvokePriority(channel, background);
  return priority === 'interactive' ? 'control' : priority === 'background' ? 'background' : 'normal';
}
const REMOTE_DESKTOP_CONTROL_OPS = new Set([
  'capabilities',
  'screens',
  'permissions',
  'start',
  'offer',
  'ice',
  'heartbeat',
  'input',
  'stop',
]);
export function agentNetRequestLane(channel: string, args: unknown[] | undefined): SessionLane | undefined {
  const op = (args?.[0] as { op?: unknown } | undefined)?.op;
  return (channel === REMOTE_DESKTOP_CHANNEL && typeof op === 'string' && REMOTE_DESKTOP_CONTROL_OPS.has(op))
    || resolveInvokePriority(channel, undefined, args) === 'interactive' ? 'control' : undefined;
}
type FrameHandler = (env: Envelope) => unknown | Promise<unknown>;

const QUEUE_DEPTH_UNIT_BYTES = 32 * 1024;
const SEND_BACKLOG_LIMIT_BYTES = 32 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 15 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_GRACE_MIN_MS = 250;
const SESSION_GRACE_MAX_MS = 1500;
const RELAY_SESSION_GRACE_MAX_MS = 4000;
const MAX_TRACKED_REQUESTS = 4096;
const MAX_TRACKED_OFFERS = 16;
const SESSION_REPLACE_GRACE_MS = 5_000;
const READ_REPLACE_WAIT_MS = 5_000;
const SLOW_REQUEST_LOG_MS = 1_000;
const CONTROL_OPEN_STALL_MS = 4_000;
const READ_STALL_WINDOW_MS = 4_000;
const SINGLE_FILE_STALL_MS = 8_000;
const WATCHED_READ_CHANNELS = new Set([
  'local-db:sessions:list', 'local-db:sessions:get', 'local-db:messages:view',
  'maker:model-catalog:read', 'maker:remote-resources:list', 'maker:session-background-activity',
  'git-context:pr-status', 'git-context:mr-status',
]);
const DIRECT_NULL_RTT_STALL_MS = 3_000;
const DIRECT_STALL_REPORT_COOLDOWN_MS = 5_000;
const SUSPEND_WAKE_ELAPSED_FLOOR_MS = 60_000;
const SESSION_UNLINKED_PUSH_CHANNELS = new Set(['device-link:voice:dictionary:sync-state']);
export function isSessionUnlinkedPushChannel(channel: string): boolean {
  return isUnlinkedPushChannel(channel) || SESSION_UNLINKED_PUSH_CHANNELS.has(channel);
}
const CONNECT_WAIT_MS = 8000;
const ATTESTED_SESSION_WAIT_MS = 3000;

export interface AgentNetSessionLinksOptions {
  session(deviceId: string): SessionHandle | null;
  connectionEpoch(deviceId: string): number;
  connect?(deviceId: string): Promise<boolean>;
  agentNetPeer?(deviceId: string): 'online' | 'offline' | null;
  selfDeviceId(): string | null;
  transferCodec?: DeviceLinkTransferCodec;
  requestTimeoutMs?: number;
  path?(deviceId: string): 'direct' | 'relay' | null;
  onRelayStall?(deviceId: string): void;
  onDirectStall?(deviceId: string): void;
  onSuspendWakeDetected?(): void;
  rttMs?(deviceId: string): number | null;
  connectedAt?(deviceId: string): number | null;
  onSessionClosed?(deviceId: string): void;
  reopenLink?(deviceId: string): void;
  invokeEpoch?(deviceId: string): string | null;
  onReturnTraffic?(line: string): void;
  log: { debug(message: string, ...rest: unknown[]): void; info(message: string, ...rest: unknown[]): void; warn(message: string, ...rest: unknown[]): void;
    error(message: string, ...rest: unknown[]): void };
}

interface PeerState {
  generation: number;
  outbound: 'idle' | 'opening' | 'open';
  outboundLost: boolean;
  outboundClosed: boolean;
  inbound: boolean;
  inboundSessionToken?: symbol;
  offers: Map<string, { capabilities: string[]; resumeOnly: boolean }>;
  pushDictionary: number | undefined;
  githubRead: boolean;
  pendingInvokes: number;
  requests: Map<string, string>;
  pendingSubscriptions: Map<string, string>;
  sentAt: number | null;
  receivedAt: number | null;
  linkOnSession: boolean;
  hostInvokeEpoch: string | null;
  opening?: { session: SessionHandle; offer: string | undefined; timeout: number; result: Promise<LinkAcceptPayload> };
  refuseOpen: ((error: DeviceLinkError) => void) | null;
  pendingReplaceOffline: {
    timer: ReturnType<typeof setTimeout>;
    generation: number;
    connectionEpoch: number;
    startedAt: number;
    hadOutbound: boolean;
    hadInbound: boolean;
  } | null;
  fileWatch?: {
    session: SessionHandle;
    pending: number;
    foreground: number;
    progressAt: number;
    reported?: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  readWatch?: {
    session: SessionHandle;
    pending: Map<string, Set<{ startedAt: number }>>;
    timer?: ReturnType<typeof setTimeout>;
  };
  directStallWatch: { timer: ReturnType<typeof setTimeout>; session: SessionHandle } | null;
  lastDirectStallReportedAt: number;
}

const transportFailure: Record<string, DeviceLinkErrorCode> = {
  NOT_SENT: 'LINK_NOT_OPEN', INVOKE_TIMEOUT: 'INVOKE_TIMEOUT', LINK_TIMEOUT: 'INVOKE_TIMEOUT', DEVICE_OFFLINE: 'DEVICE_OFFLINE',
  SESSION_REPLACED: 'DEVICE_OFFLINE', PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE', UNAUTHORIZED: 'ACCESS_REVOKED',
};

function expiredBeforeDelivery(outcome: SessionResult): boolean {
  return !outcome.ok && outcome.error.code === 'INVOKE_TIMEOUT' && outcome.error.message === EXPIRED_BEFORE_DELIVERY;
}

function linkNotOpenError(message: string, inFlight = false): DeviceLinkError {
  const error = new DeviceLinkError('LINK_NOT_OPEN', message);
  error.inFlight = inFlight;
  return error;
}

function toDeviceLinkError(code: string, message: string): DeviceLinkError {
  return new DeviceLinkError(transportFailure[code] ?? (code as DeviceLinkErrorCode), message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeCapabilities(current: unknown, additions: readonly string[]): string[] {
  const result = Array.isArray(current) ? current.filter((value): value is string => typeof value === 'string') : [];
  for (const addition of additions) if (!result.includes(addition)) result.push(addition);
  return result;
}

const roughBudget = () => ({ nodes: 20_000 });

function roughBytes(value: unknown, budget = roughBudget()): number {
  if (typeof value === 'string') return value.length + 2;
  if (value === null || typeof value !== 'object') return 8;
  if (--budget.nodes < 0) return 0;
  let total = 2;
  if (Array.isArray(value)) { for (const item of value) total += roughBytes(item, budget) + 1; return total; }
  for (const key in value as Record<string, unknown>) total += key.length + 3 + roughBytes((value as Record<string, unknown>)[key], budget);
  return total;
}

interface SessionWait {
  promise: Promise<void>;
  kind: 'route' | 'dial' | 'budget';
  release(): void;
  until(ms: number): void;
}

type Attempt = { result: InvokeResultPayload; retry?: 'remaining-budget' } | { retry: 'full-timeout'; error: unknown };

export class AgentNetSessionLinks implements Pick<PeerLinks, PeerLinkRoutedMethod | PeerLinkMergedMethod> {
  private readonly peers = new Map<string, PeerState>();
  private readonly frameHandlers = new Set<FrameHandler>();
  private readonly routeHandlers = new Set<(change: DeviceLinkPeerRouteStateChanged) => void>();
  private readonly acceptedHandlers = new Set<(peer: string, streamId: string) => void>();
  private readonly releasedHandlers = new Set<(peer: string) => void>();
  private readonly progressHandlers = new Set<(peer: string) => void>();
  private readonly remoteControlDisabled = new Set<string>();
  private readonly pushDeflateRejected = new Set<string>();
  private readonly stallDiagnostics: StallDiagnostics;
  private readonly returnTraffic: ReturnTrafficSummary | undefined;
  private readonly scheduler: InvokeScheduler;
  private readonly listingReadCoalescer = new RemoteListingReadCoalescer(() => performance.now());
  private readonly retiredReadInvokes = new RetiredInvokeTracker();
  private readonly invokeResultCache: InvokeResultCache;
  private readonly inboundTransfer = new InboundInvokeTransferOptions();
  private readonly deltaBases = new InvokeDeltaBases();
  private readonly messageReuse = new SessionMessageReuse();
  private readonly historyViewDelta = new HistoryViewDeltaCache();
  private readonly sessionWaits = new Map<string, Set<SessionWait>>();
  private readonly sessionCapablePeers = new Set<string>();
  private readonly reopenWaiters = new Map<string, Set<() => void>>();
  private readonly streamIds = new WeakMap<SessionHandle, string>();
  private streamCounter = 0;
  private diagnosticCounter = 0;
  private stopped = false;

  constructor(private readonly options: AgentNetSessionLinksOptions) {
    this.stallDiagnostics = new StallDiagnostics(message => options.log.info(message));
    this.returnTraffic = options.onReturnTraffic && new ReturnTrafficSummary(line => options.onReturnTraffic?.(line));
    this.scheduler = new InvokeScheduler(
      (peer) => (this.live(peer)?.bufferedAmount ?? 0) > SEND_BACKLOG_LIMIT_BYTES / 4,
      (dst, reason, snapshot) => {
        const peer = this.peers.get(dst);
        if (peer) this.maybeWatchDirectNullRtt(dst, peer);
        this.stallDiagnostics.record('admission', {
          dst: diagnosticRef(dst),
          reason,
          ...snapshot,
          transport: {
            session: this.sessionStreamId(dst),
            path: this.options.path?.(dst) ?? null,
            rttMs: this.options.rttMs?.(dst) ?? null,
            bufferedBytes: this.live(dst)?.bufferedAmount ?? 0,
          },
        });
      },
    );
    this.invokeResultCache = new InvokeResultCache(options.transferCodec);
  }

  available(deviceId: string): boolean { return !this.stopped && !!this.live(deviceId); }
  peerRttMs(deviceId: string): number | null { return this.options.rttMs?.(deviceId) ?? null; }
  sessionStreamId(deviceId: string): string | null {
    const session = this.stopped ? null : this.live(deviceId);
    return session && this.streamIdFor(session);
  }
  ownsOutbound(deviceId: string): boolean { return this.peers.get(deviceId)?.outbound !== undefined && this.peers.get(deviceId)!.outbound !== 'idle'; }
  ownsInbound(deviceId: string): boolean { const peer = this.peers.get(deviceId); return !!peer && (peer.inbound || peer.offers.size > 0); }
  getInboundSessionToken(deviceId: string): symbol | undefined { const peer = this.peers.get(deviceId); return peer?.inbound ? peer.inboundSessionToken : undefined; }
  hasInboundReplaceGrace(deviceId: string): boolean { return this.peers.get(deviceId)?.pendingReplaceOffline?.hadInbound === true; }
  ownsLinkOpen(deviceId: string, requestId: string): boolean { return this.peers.get(deviceId)?.offers.has(requestId) === true; }
  ownsRequest(deviceId: string, requestId: string): boolean { return this.peers.get(deviceId)?.requests.has(requestId) === true; }
  knows(deviceId: string): boolean { return this.ownsOutbound(deviceId) || this.ownsInbound(deviceId) || this.peers.get(deviceId)?.outboundLost === true; }
  involves(deviceId: string): boolean { return this.knows(deviceId) || this.options.agentNetPeer?.(deviceId) != null; }
  knowsOutbound(deviceId: string): boolean {
    const peer = this.peers.get(deviceId);
    return this.ownsOutbound(deviceId) || peer?.outboundLost === true || peer?.outboundClosed === true;
  }
  ownsGeneration(deviceId: string): boolean {
    return this.ownsOutbound(deviceId) || this.ownsInbound(deviceId) || this.peers.get(deviceId)?.linkOnSession === true;
  }
  noteDeviceLinkLink(deviceId: string, direction: 'outbound' | 'inbound'): void {
    const peer = this.peers.get(deviceId);
    if (!peer) return;
    this.clearReplaceGrace(peer);
    peer.linkOnSession = false;
    if (direction === 'inbound') peer.inboundSessionToken = undefined;
    if (direction === 'outbound') {
      peer.pendingSubscriptions.clear();
      peer.outboundLost = false;
      peer.outboundClosed = false;
      this.notifyReopen(deviceId);
    }
  }

  sessionPendingMs(deviceId: string): number {
    if (this.stopped || this.available(deviceId)) return 0;
    const connectedAt = this.options.connectedAt?.(deviceId);
    if (connectedAt == null) return 0;
    const relayed = this.options.path?.(deviceId) === 'relay';
    const rtt = this.options.rttMs?.(deviceId);
    const grace = relayed
      ? RELAY_SESSION_GRACE_MAX_MS
      : rtt == null ? SESSION_GRACE_MAX_MS : Math.min(SESSION_GRACE_MAX_MS, SESSION_GRACE_MIN_MS + 4 * rtt);
    return Math.max(0, grace - (performance.now() - connectedAt));
  }

  sessionWait(deviceId: string): Promise<void> | null {
    if (this.stopped || this.available(deviceId)) return null;
    if (isScopedPeer(deviceId)) return this.options.agentNetPeer?.(deviceId) ? this.prepareSession(deviceId) : null;
    const pendingMs = this.sessionPendingMs(deviceId);
    if (pendingMs > 0) return this.routeWait(deviceId, pendingMs).promise;
    if (this.options.connectedAt?.(deviceId) != null) return null;
    return this.options.agentNetPeer?.(deviceId) === 'online' && this.options.connect ? this.connectFirst(deviceId) : null;
  }

  async openAttested(
    dst: string,
    payload: unknown,
    timeoutMs: number | undefined,
    primary: () => Promise<LinkAcceptPayload>,
    options?: { preSend?: () => void; beforeDispatch?: () => void },
  ): Promise<LinkAcceptPayload> {
    options?.preSend?.();
    if (this.stopped) return primary();
    if (isScopedPeer(dst)) {
      const waitMs = this.options.path?.(dst) === 'relay' ? RELAY_SESSION_GRACE_MAX_MS : ATTESTED_SESSION_WAIT_MS;
      const deadline = performance.now() + waitMs;
      while (!this.stopped && !this.available(dst) && performance.now() < deadline) {
        if (this.options.agentNetPeer?.(dst) !== 'online') break;
        if (this.options.connectedAt?.(dst) != null && this.sessionPendingMs(dst) === 0) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        if (this.options.connect && this.options.connectedAt?.(dst) == null) {
          await this.prepareSession(dst, Math.min(CONNECT_WAIT_MS, remaining), remaining);
          options?.preSend?.();
          if (this.available(dst) || this.stopped) break;
          if (this.options.connectedAt?.(dst) != null && this.sessionPendingMs(dst) === 0) break;
          const afterConnect = deadline - performance.now();
          if (afterConnect > 0) {
            await this.awaitSession(dst, Math.min(150, afterConnect));
            options?.preSend?.();
          }
        } else {
          await this.awaitSession(dst, Math.min(100, remaining));
          options?.preSend?.();
        }
      }
      options?.preSend?.();
      if (!this.available(dst)) return primary();
      this.options.log.debug(`agent-net session took the attested re-open peer=${shortDeviceRef(dst)}`);
      return this.openLink(dst, payload, timeoutMs, options);
    }
    const waitMs = this.options.path?.(dst) === 'relay' ? RELAY_SESSION_GRACE_MAX_MS : ATTESTED_SESSION_WAIT_MS;
    const deadline = performance.now() + waitMs;
    let connectTriggered = false;
    while (!this.stopped && !this.available(dst) && performance.now() < deadline) {
      if (this.options.connectedAt?.(dst) != null && this.sessionPendingMs(dst) === 0) break;
      if (!connectTriggered && this.options.connect && this.options.connectedAt?.(dst) == null) {
        connectTriggered = true;
        try { void this.options.connect(dst).catch(() => false); } catch { }
      }
      await this.awaitSession(dst, Math.min(100, deadline - performance.now()));
      options?.preSend?.();
    }
    options?.preSend?.();
    if (!this.available(dst)) return primary();
    this.options.log.debug(`agent-net session took the attested re-open peer=${shortDeviceRef(dst)}`);
    return this.openLink(dst, payload, timeoutMs, options);
  }

  private connectFirst(deviceId: string): Promise<void> {
    const initialGraceMs = this.sessionCapablePeers.has(deviceId) || this.options.path?.(deviceId) !== 'direct'
      ? RELAY_SESSION_GRACE_MAX_MS
      : SESSION_GRACE_MAX_MS;
    const deadline = performance.now() + initialGraceMs;
    const current = this.routeWait(deviceId, initialGraceMs);
    if (current.kind === 'dial') return current.promise;
    current.kind = 'dial';
    void this.options.connect!(deviceId).then((connected) => {
      if (!this.sessionWaits.get(deviceId)?.has(current)) return;
      if (!connected || this.available(deviceId)) {
        current.release();
        return;
      }
      if (this.options.connectedAt?.(deviceId) == null) return;
      const pending = Math.min(this.sessionPendingMs(deviceId), Math.max(0, deadline - performance.now()));
      if (pending > 0) current.until(pending); else current.release();
    }, current.release);
    return current.promise;
  }

  async prepareSession(deviceId: string, connectWaitMs = CONNECT_WAIT_MS, totalBudgetMs?: number): Promise<void> {
    if (this.stopped || this.available(deviceId) || !this.options.connect) return;
    const deadline = totalBudgetMs === undefined ? undefined : performance.now() + Math.max(0, totalBudgetMs);
    const dialBudget = deadline === undefined ? connectWaitMs : Math.min(connectWaitMs, Math.max(0, deadline - performance.now()));
    if (dialBudget <= 0) return;
    let connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      connected = await Promise.race([this.options.connect(deviceId),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, dialBudget));
          (timer as { unref?: () => void }).unref?.();
        })]);
    } catch { return; } finally { clearTimeout(timer); }
    if (!connected || this.stopped || this.available(deviceId)) return;
    const pending = this.sessionPendingMs(deviceId);
    const wait = deadline === undefined ? pending : Math.min(pending, Math.max(0, deadline - performance.now()));
    if (wait > 0) await this.awaitSession(deviceId, wait);
  }

  awaitSession(deviceId: string, timeoutMs: number): Promise<void> {
    return this.createSessionWait(deviceId, timeoutMs, 'budget').promise;
  }

  private routeWait(deviceId: string, timeoutMs: number): SessionWait {
    const waits = this.sessionWaits.get(deviceId);
    if (waits) for (const wait of waits) if (wait.kind !== 'budget') return wait;
    return this.createSessionWait(deviceId, timeoutMs, 'route');
  }

  private createSessionWait(deviceId: string, timeoutMs: number, kind: SessionWait['kind']): SessionWait {
    const waits = this.sessionWaits.get(deviceId) ?? new Set<SessionWait>();
    let resolve!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<void>((done) => { resolve = done; });
    const wait = {
      promise, kind,
      release: () => {
        if (!waits.delete(wait)) return;
        clearTimeout(timer);
        if (!waits.size) this.sessionWaits.delete(deviceId);
        resolve();
      },
      until: (ms: number) => { clearTimeout(timer); timer = setTimeout(wait.release, Math.ceil(Math.max(0, ms))); },
    };
    wait.until(timeoutMs);
    waits.add(wait);
    this.sessionWaits.set(deviceId, waits);
    return wait;
  }

  handlers(deviceId: string): SessionHandlers {
    this.sessionCapablePeers.add(deviceId);
    this.options.log.info(`agent-net session ready peer=${shortDeviceRef(deviceId)}`);
    const waiting = this.sessionWaits.get(deviceId);
    if (waiting) for (const wait of waiting) queueMicrotask(wait.release);
    const lost = this.peers.get(deviceId);
    if (lost?.outboundLost && lost.outbound === 'idle' && this.options.reopenLink) {
      queueMicrotask(() => {
        const peer = this.peers.get(deviceId);
        if (this.stopped || !peer?.outboundLost || peer.outbound !== 'idle' || !this.live(deviceId)) return;
        try { this.options.reopenLink?.(deviceId); } catch (error) { this.options.log.error('session link reopen threw', error); }
      });
    }
    queueMicrotask(() => {
      if (!this.stopped && this.live(deviceId)) this.emitPeerSendProgress(deviceId);
    });
    return {
      onOpen: (id, payload) => this.receiveOpen(deviceId, id, payload),
      onRequest: (request) => this.receiveRequest(deviceId, request),
      onPush: (channel, payload) => this.receivePush(deviceId, channel, payload),
      onClose: (reason) => this.receiveClose(deviceId, reason),
      onDrain: () => this.emitPeerSendProgress(deviceId),
      onResultDropped: (id) => this.returnTraffic?.unsent(deviceId, id),
      onBroken: (code) => this.broken(deviceId, code),
    };
  }

  async openLink(
    dst: string,
    payload: unknown,
    timeoutMs?: number,
    options?: { preSend?: () => void; beforeDispatch?: () => void },
  ): Promise<LinkAcceptPayload> {
    options?.preSend?.();
    if (this.remoteControlDisabled.has(dst)) throw new DeviceLinkError('REMOTE_DISABLED', 'remote control is disabled by the target');
    this.requireSession(dst);
    const peer = this.peer(dst);
    const offer = this.withLocalCapabilities(dst, payload);
    const key = JSON.stringify(offer);
    const timeout = timeoutMs ?? this.requestTimeout();
    const deadline = performance.now() + timeout;
    for (;;) {
      options?.preSend?.();
      options?.beforeDispatch?.();
      const remaining = Math.round(deadline - performance.now());
      if (remaining <= 0) throw new DeviceLinkError('INVOKE_TIMEOUT', 'no answer to session open');
      const session = this.requireSession(dst);
      const current = peer.opening;
      if (peer.outbound === 'opening' && current?.session === session && current.offer === key) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const accepted = await Promise.race([
            current.result,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new DeviceLinkError('INVOKE_TIMEOUT', 'no answer to session open')), remaining);
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
          options?.preSend?.();
          return accepted;
        } catch (error) {
          if (error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT'
            && peer.opening !== current && performance.now() < deadline && this.live(dst) === session) {
            continue;
          }
          throw error;
        } finally { clearTimeout(timer); }
      }
      options?.preSend?.();
      peer.refuseOpen?.(new DeviceLinkError('LINK_NOT_OPEN', 'control handshake superseded'));
      const result = this.openOnSession(dst, peer, session, offer, remaining);
      void result.catch(() => undefined);
      peer.opening = { session, offer: key, timeout: remaining, result };
      try { return await result; }
      finally { if (peer.opening?.result === result) delete peer.opening; }
    }
  }

  private async openOnSession(dst: string, peer: PeerState, session: SessionHandle, offer: unknown, timeout: number): Promise<LinkAcceptPayload> {
    peer.outboundClosed = false;
    peer.outbound = 'opening';
    const openStartedAt = performance.now();
    let refuse: (error: DeviceLinkError) => void = () => undefined;
    const refused = new Promise<never>((_resolve, reject) => { refuse = reject; });
    peer.refuseOpen = refuse;
    const receivedAt = peer.receivedAt;
    const initialPath = this.options.path?.(dst);
    let check: ReturnType<typeof setTimeout> | undefined;
    try {
      if (timeout > CONTROL_OPEN_STALL_MS && initialPath === 'relay' && this.options.onRelayStall && !isScopedPeer(dst)) {
        check = setTimeout(() => {
          const elapsed = performance.now() - openStartedAt;
          if (this.stopped || peer.outbound !== 'opening' || peer.refuseOpen !== refuse || this.live(dst) !== session
            || peer.receivedAt !== receivedAt || this.options.path?.(dst) !== initialPath
            || elapsed >= Math.min(timeout, 2 * CONTROL_OPEN_STALL_MS)) return;
          this.options.log.info(`agent-net session control handshake stalled peer=${shortDeviceRef(dst)} path=relay elapsed=${Math.round(elapsed)}ms`);
          this.options.onRelayStall?.(dst);
        }, CONTROL_OPEN_STALL_MS);
        (check as { unref?: () => void }).unref?.();
      }
      const accepted = await Promise.race([session.open(offer, timeout), refused]);
      if (this.live(dst) !== session || peer.outbound !== 'opening' || peer.refuseOpen !== refuse) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'session closed while opening the control link');
      }
      const accept = (isRecord(accepted) ? accepted : {}) as unknown as LinkAcceptPayload;
      peer.outbound = 'open';
      peer.outboundLost = false;
      peer.generation += 1;
      peer.linkOnSession = true;
      this.clearReplaceGrace(peer);
      peer.githubRead = Array.isArray(accept.capabilities) && accept.capabilities.includes(DEVICE_LINK_CAPABILITY_GITHUB_READ_V1);
      const resume = accepted as { agentNetInvokeEpoch?: unknown; agentNetResumeOnly?: unknown } | null;
      const epoch = resume?.agentNetInvokeEpoch;
      peer.hostInvokeEpoch = resume?.agentNetResumeOnly === true && typeof epoch === 'string' && epoch.length <= 128 ? epoch : null;
      this.options.log.info(`agent-net session control link open peer=${shortDeviceRef(dst)} generation=${peer.generation}`
        + ` path=${initialPath ?? 'unknown'} elapsed=${Math.round(performance.now() - openStartedAt)}ms`);
      this.notifyReopen(dst);
      peer.receivedAt = performance.now();
      const streamId = this.streamIdFor(session);
      for (const cb of this.acceptedHandlers) {
        try { cb(dst, streamId); } catch (error) { this.options.log.error('peer stream accepted handler threw', error); }
      }
      return accept;
    } catch (error) {
      if (peer.refuseOpen === refuse && peer.outbound === 'opening') peer.outbound = 'idle';
      const failure = error instanceof DeviceLinkError ? error
        : error instanceof SessionError ? toDeviceLinkError(error.code, error.message) : null;
      this.options.log.debug(`agent-net session link open failed dst=${shortDeviceRef(dst)} code=${failure?.code ?? 'UNKNOWN'}`
        + ` elapsed=${Math.round(performance.now() - openStartedAt)}ms`);
      throw failure ?? error;
    } finally {
      clearTimeout(check);
      if (peer.refuseOpen === refuse) peer.refuseOpen = null;
    }
  }

  closeLink(dst: string, reason: LinkCloseReason, direction: 'outbound' | 'inbound' = 'outbound'): void {
    const peer = this.peers.get(dst);
    if (!peer) return;
    this.dischargeReplaceGrace(peer, direction);
    if (direction === 'inbound') {
      peer.inbound = false;
      peer.offers.clear();
      peer.requests.clear();
      if (reason !== 'transport-timeout') this.releaseInboundPeer(dst);
    } else {
      peer.outbound = 'idle';
      peer.outboundLost = false;
      peer.outboundClosed = true;
      peer.pendingSubscriptions.clear();
      this.clearAllReadWatches(peer);
      const closeError = new DeviceLinkError('LINK_NOT_OPEN', `control link closed locally (${reason})`);
      this.listingReadCoalescer.cancelPeer(dst, closeError);
      this.retiredReadInvokes.clear(dst);
      this.scheduler.cancel(dst, closeError);
      this.notifyReopen(dst);
      if (reason === 'user' && peer.inbound && !isScopedPeer(dst)) return;
    }
    try { this.live(dst)?.close(reason); }
    catch (error) { this.options.log.debug('agent-net session link-close notification failed', error); }
  }

  async invoke(dst: string, payload: InvokePayload, timeoutMs?: number,
    options?: { preSend?: () => void; beforeDispatch?: () => void; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main' | 'mobile';
      cancelWhileQueued?: AbortSignal; playbackDemand?: () => boolean; onRequestWritten?: () => void; singleHistoryRead?: boolean; requireConnected?: boolean; onResultProgress?: () => void }): Promise<InvokeResultPayload> {
    if (this.remoteControlDisabled.has(dst)) throw new DeviceLinkError('REMOTE_DISABLED', 'remote control is disabled by the target');
    if (!this.live(dst)) throw linkNotOpenError('no Agent-Net session with the target');
    const queuedAt = performance.now();
    const priority = resolveInvokePriority(payload.channel, options?.background, payload.args);
    const effectiveTimeoutMs = timeoutMs ?? this.requestTimeout();
    const slotBudgetMs = Math.min(effectiveTimeoutMs, 30_000);
    const executeWire = async (
      wirePayload: InvokePayload,
      wireTimeoutMs: number | undefined,
      checkBeforeSend: () => void,
      checkBeforeRetry: () => void,
      checkBeforeResend: () => void,
      setUnderlyingControls?: (controls: ListingUnderlyingControls) => void,
    ): Promise<InvokeResultPayload> => {
      if (this.remoteControlDisabled.has(dst)) throw new DeviceLinkError('REMOTE_DISABLED', 'remote control is disabled by the target');
      checkBeforeSend();
      const peer = this.peer(dst);
      if (wirePayload.channel === 'git-context:github-read' && !peer.githubRead) {
        return { ok: false, error: { code: 'IPC_ERROR', message: 'GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries' } };
      }
      const effectiveSlotBudgetMs = Math.min(wireTimeoutMs ?? this.requestTimeout(), 30_000);
      const sentAt = performance.now();
      let admissionMs = Math.max(0, Math.round(sentAt - queuedAt));
      let requestWritten = false;
      const noteRequestWritten = () => {
        if (requestWritten) return;
        requestWritten = true;
        try { options?.onRequestWritten?.(); } catch (error) { this.options.log.debug('agent-net session onRequestWritten callback failed', error); }
      };
      const scoped = isScopedPeer(dst);
      const attempt = async (fullHistory: boolean, timeout: number | undefined): Promise<Attempt> => {
        const reuse = this.messageReuse.prepare(dst, wirePayload);
        const delta = scoped ? null : this.historyViewDelta.prepare(dst, reuse.payload, fullHistory);
        const tagged = requestSessionTagCatalog(delta?.payload ?? reuse.payload);
        const fileBlock = isFilePeerStreamRead(tagged)
          || (isFilePeerStreamTransfer(tagged) && (tagged.args?.[0] as { body?: unknown } | undefined)?.body !== undefined);
        const transfer = scoped || fileBlock ? null : this.invokeResultCache.prepare(dst, tagged, options?.noResultCache);
        const retired = scoped || fileBlock ? undefined : this.retiredReadInvokes.peek(dst);
        let outboundPayload = transfer?.payload ?? tagged;
        if (retired && retired.length > 0) {
          outboundPayload = {
            ...outboundPayload,
            transfer: { ...outboundPayload.transfer, retired },
          };
        }
        const playbackDemand = !scoped && options?.diagnosticSource === 'mobile' && isMediaPlaybackRead(tagged)
          && (options.background === false || (options.background === undefined && options.playbackDemand?.()));
        const backgroundLane = (fileBlock && !playbackDemand) || isRemoteAgentUploadChunk(tagged);
        if (options?.requireConnected && this.live(dst)?.canStartRequest?.() === false) {
          const error = new DeviceLinkError('NOT_CONNECTED', 'session relay disconnected before dispatch');
          error.inFlight = false;
          throw error;
        }
        const raw = await this.request(
          dst,
          outboundPayload,
          timeout,
          checkBeforeResend,
          priority === 'background' || backgroundLane,
          retired && retired.length > 0 ? () => this.retiredReadInvokes.acknowledge(dst, retired) : undefined,
          setUnderlyingControls,
          noteRequestWritten,
          isMediaPlaybackRead(tagged) ? !!playbackDemand : options?.background !== true,
          admissionMs,
          options?.singleHistoryRead,
          options?.onResultProgress,
        );
        admissionMs = 0;
        const result = transfer ? await transfer.decode(raw) : raw;
        if (transfer?.retryWithoutBase()) return { result, retry: 'remaining-budget' };
        if (!result.ok) return { result };
        const restored = reuse.decode(decodeModelSpeedPayload(wirePayload.channel, decodeSessionTagCatalog(wirePayload.channel, result.result)));
        try {
          return { result: { ...result, result: delta ? delta.decode(restored) : restored } };
        } catch (error) {
          if (!isHistoryViewDeltaMiss(error)) throw error;
          this.options.log.debug(`agent-net session history delta miss dst=${dst.slice(0, 8)}: ${error.message}`);
          return { retry: 'full-timeout', error };
        }
      };
      let outcome = await attempt(options?.singleHistoryRead === true, wireTimeoutMs);
      if (outcome.retry && !options?.singleHistoryRead) {
        const remainingMs = effectiveSlotBudgetMs - Math.round(performance.now() - sentAt);
        if (outcome.retry === 'full-timeout' || remainingMs >= 100) {
          checkBeforeRetry();
          outcome = await attempt(outcome.retry === 'full-timeout', outcome.retry === 'full-timeout' ? wireTimeoutMs : remainingMs);
        }
      }
      if (!('result' in outcome)) throw outcome.error;
      return outcome.result;
    };
    const logAdmissionError = (error: unknown): never => {
      if (error instanceof DeviceLinkError && error.code === 'BACKPRESSURE' && !error.inFlight) {
        this.options.log.debug(`agent-net session invoke admission failed dst=${shortDeviceRef(dst)} channel=${diagnosticChannel(payload.channel)} priority=${priority} elapsedMs=${Math.round(performance.now() - queuedAt)} reason=${error.message}`);
      }
      throw error;
    };
    const diagnosticRequest = this.nextDiagnosticRequestId();
    if (!bypassInvokeScheduling(payload)) {
      const scopeKey = this.sessionStreamId(dst) ?? 'session';
      const coalesced = this.listingReadCoalescer.run(
        scopeKey,
        dst,
        payload,
        priority,
        effectiveTimeoutMs,
        options,
        (flightPriority, flightSlotBudgetMs, exec) => this.scheduler.run(
          dst,
          flightPriority,
          flightSlotBudgetMs,
          exec,
          { channel: payload.channel, request: diagnosticRequest, source: options?.diagnosticSource ?? 'client' },
        ),
        (ctx) => executeWire(ctx.payload, ctx.timeoutMs, () => {}, ctx.recheckBeforeRetry,
          () => ctx.recheckBeforeRetry({ preSendOnly: true }), ctx.setUnderlyingControls),
      );
      if (coalesced) {
        return coalesced
          .catch(logAdmissionError)
          .finally(() => this.listingReadCoalescer.onInvokeSettled(dst, payload.channel, payload.args));
      }
    }
    const directGuards = () => {
      options?.preSend?.();
      options?.beforeDispatch?.();
    };
    const send = () => executeWire(payload, timeoutMs, directGuards, directGuards, () => options?.preSend?.());
    return (bypassInvokeScheduling(payload) ? send() : this.scheduler.run(dst, priority, slotBudgetMs, send,
      {
        channel: payload.channel,
        latestHistory: isLatestHistoryRead(payload),
        playbackRead: isMediaPlaybackRead(payload),
        remoteAgentBulk: isRemoteAgentBulkInvoke(payload.channel, payload.args),
        request: diagnosticRequest,
        source: options?.diagnosticSource ?? 'client',
      },
      options?.cancelWhileQueued, typeof payload.args?.[0] === 'string' ? payload.args[0] : undefined))
      .catch(logAdmissionError)
      .finally(() => this.listingReadCoalescer.onInvokeSettled(dst, payload.channel, payload.args));
  }

  isLinkReady(dst: string): boolean { return this.peers.get(dst)?.outbound === 'open' && !!this.live(dst); }
  needsLinkRecovery(dst: string): boolean { const peer = this.peers.get(dst); return !!peer && peer.outboundLost && peer.outbound !== 'open'; }
  hasPendingRequestsTo(dst: string): boolean { return (this.peers.get(dst)?.pendingInvokes ?? 0) > 0; }
  isOutboundExplicitlyClosed(dst: string): boolean { return this.peers.get(dst)?.outboundClosed === true; }
  getPeerLinkGeneration(dst: string): number { return this.peers.get(dst)?.generation ?? 0; }
  getReliableSendQueueDepth(dst: string): number { return Math.ceil((this.live(dst)?.bufferedAmount ?? 0) / QUEUE_DEPTH_UNIT_BYTES); }
  hasReliableSendProgress(_dst: string): boolean { return false; }
  canSendPush(dst: string): boolean { return !!this.live(dst); }

  sendLinkAccept(dst: string, requestId: string, payload: LinkAcceptPayload): boolean {
    const session = this.requireSession(dst);
    const peer = this.peer(dst);
    const offer = peer.offers.get(requestId) ?? null;
    peer.offers.delete(requestId);
    const epoch = this.options.invokeEpoch?.(dst) ?? null;
    session.accept(requestId, epoch && offer?.resumeOnly ? { ...payload, agentNetInvokeEpoch: epoch, agentNetResumeOnly: true } : payload);
    peer.generation += 1;
    peer.linkOnSession = true;
    peer.inbound = true;
    peer.inboundSessionToken = Symbol();
    this.clearReplaceGrace(peer);
    const accepted = offer && !isScopedPeer(dst) && !this.pushDeflateRejected.has(dst) ? acceptedPushDeflateDictionaries(offer.capabilities) : [];
    peer.pushDictionary = accepted.length > 0 ? Math.max(...accepted) : undefined;
    peer.sentAt = performance.now();
    return false;
  }

  sendInvokeResult(
    dst: string,
    requestId: string,
    payload: InvokeResultPayload,
    sendGuard?: OutboundSendGuard,
  ): void {
    if (sendGuard && !sendGuard.isAuthorized()) {
      if (!sendGuard.revokedPayload) return;
      payload = sendGuard.revokedPayload;
    }
    const session = this.requireSession(dst);
    const transfer = this.options.transferCodec ? this.inboundTransfer.get(dst, requestId) : undefined;
    if (transfer) payload = encodeInvokeResultTransfer(transfer, payload, this.options.transferCodec!, { src: dst, bases: this.deltaBases });
    const budget = roughBudget();
    const approxBytes = roughBytes(payload, budget);
    if (approxBytes > MAX_MESSAGE_BYTES) throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'invoke result too large for an Agent-Net session message');
    const peer = this.peers.get(dst), channel = peer?.requests.get(requestId);
    const waitingBytes = this.admitReturn(session, dst, channel);
    session.respond(requestId, { ok: true, result: payload });
    this.countReturn(dst, () => ({
      channel, kind: returnTrafficKind(payload), approxBytes, sizeTruncated: budget.nodes < 0, waitingBytes, bufferedBytes: session.bufferedAmount, requestId,
    }));
    peer?.requests.delete(requestId);
    if (peer) peer.sentAt = performance.now();
  }

  sendPush(
    dst: string,
    channel: string,
    payload: unknown,
    ownerStamp?: PushOwnerStamp,
    sendGuard?: OutboundSendGuard,
  ): void {
    if (channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) return;
    if (sendGuard && !sendGuard.isAuthorized()) return;
    const session = this.live(dst);
    if (!session) return;
    let push: PushPayload = { channel, payload: encodeModelSpeedPayload(channel, payload), ...(ownerStamp ? { ownerStamp } : {}) };
    const peer = this.peers.get(dst);
    const codec = this.options.transferCodec;
    if (codec?.deflateRawBase64 && peer?.pushDictionary !== undefined) push = encodePushTransfer(push, codec, peer.pushDictionary);
    const budget = roughBudget();
    const approxBytes = roughBytes(push, budget);
    if (approxBytes > MAX_MESSAGE_BYTES) throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'push too large for an Agent-Net session message');
    const waitingBytes = this.admitReturn(session, dst, channel);
    session.push(channel, push);
    this.countReturn(dst, () => ({
      channel, kind: 'push', approxBytes, sizeTruncated: budget.nodes < 0, waitingBytes, bufferedBytes: session.bufferedAmount,
    }));
    if (peer) peer.sentAt = performance.now();
  }

  private admitReturn(session: SessionHandle, dst: string, channel: string | undefined): number {
    const waitingBytes = session.bufferedAmount;
    if (waitingBytes > SEND_BACKLOG_LIMIT_BYTES) {
      this.countReturn(dst, () => ({ channel, kind: 'refused', approxBytes: 0, sizeTruncated: false, waitingBytes, bufferedBytes: waitingBytes }));
      throw new DeviceLinkError('BACKPRESSURE', 'Agent-Net session send backlog is full');
    }
    return waitingBytes;
  }

  private countReturn(dst: string, sample: () => Omit<ReturnTrafficSample, 'dst' | 'path'>): void {
    if (!this.returnTraffic || this.stopped) return;
    try { this.returnTraffic.record({ ...sample(), dst, path: this.options.path?.(dst) }); }
    catch { }
  }

  onFrame(cb: FrameHandler): () => void { this.frameHandlers.add(cb); return () => this.frameHandlers.delete(cb); }
  onPeerRouteStateChanged(cb: (change: DeviceLinkPeerRouteStateChanged) => void): () => void { this.routeHandlers.add(cb); return () => this.routeHandlers.delete(cb); }
  onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void { this.acceptedHandlers.add(cb); return () => this.acceptedHandlers.delete(cb); }
  onInboundPeerReleased(cb: (peer: string) => void): () => void { this.releasedHandlers.add(cb); return () => this.releasedHandlers.delete(cb); }
  onPeerSendProgress(cb: (peer: string) => void): () => void { this.progressHandlers.add(cb); return () => this.progressHandlers.delete(cb); }

  private emitPeerSendProgress(deviceId: string): void {
    for (const cb of this.progressHandlers) {
      try { cb(deviceId); } catch (error) { this.options.log.error('peer send progress handler threw', error); }
    }
  }

  notePresence(snapshot: PresenceSnapshot): void {
    if (snapshot.online !== true) return;
    if (snapshot.remoteControlEnabled === false) this.noteRemoteControlDisabled(snapshot.deviceId);
    else this.remoteControlDisabled.delete(snapshot.deviceId);
  }
  noteRemoteControlDisabled(deviceId: string): void {
    this.remoteControlDisabled.add(deviceId);
    this.peers.get(deviceId)?.pendingSubscriptions.clear();
  }
  noteRemoteControlEnabled(deviceId: string): void { this.remoteControlDisabled.delete(deviceId); }

  getPeerLinkSnapshots(): DeviceLinkPeerLinkSnapshot[] {
    const now = performance.now();
    const ago = (at: number | null) => (at === null ? null : Math.max(0, Math.round(now - at)));
    const out: DeviceLinkPeerLinkSnapshot[] = [];
    for (const [deviceId, peer] of this.peers) {
      if (peer.outbound === 'idle' && !peer.inbound) continue;
      const path = this.options.path?.(deviceId);
      out.push({ deviceId, path: path === 'direct' ? 'direct' : 'relay', rttMs: this.options.rttMs?.(deviceId) ?? null,
        open: this.isLinkReady(deviceId) || peer.inbound, sentAgoMs: ago(peer.sentAt), receivedAgoMs: ago(peer.receivedAt) });
    }
    return out;
  }

  start(): void { this.stopped = false; }

  stop(options?: { retainResultCache?: boolean }): void {
    this.stopped = true;
    this.stallDiagnostics.flush();
    this.returnTraffic?.flush();
    for (const waits of this.sessionWaits.values()) for (const wait of waits) wait.release();
    const stoppedError = new DeviceLinkError('NOT_CONNECTED', 'Agent-Net sessions stopped');
    this.listingReadCoalescer.clear(stoppedError);
    this.retiredReadInvokes.clear();
    this.scheduler.clear(stoppedError);
    if (options?.retainResultCache) {
      this.invokeResultCache.fence();
      this.messageReuse.fence();
      this.historyViewDelta.fence();
    } else {
      this.invokeResultCache.clear();
      this.messageReuse.clear();
      this.historyViewDelta.clear();
    }
    this.inboundTransfer.clear();
    this.deltaBases.clear();
    for (const peer of this.peers.values()) {
      this.clearReplaceGrace(peer);
      this.clearAllReadWatches(peer);
      this.clearDirectStallWatch(peer);
    }
    this.peers.clear();
    this.sessionCapablePeers.clear();
    for (const dst of [...this.reopenWaiters.keys()]) this.notifyReopen(dst);
  }

  private receiveOpen(src: string, id: string, payload: unknown): void | Promise<void> {
    const peer = this.peer(src);
    const capabilities = isRecord(payload) && Array.isArray(payload.capabilities)
      ? payload.capabilities.filter((value): value is string => typeof value === 'string') : [];
    peer.offers.set(id, { capabilities, resumeOnly: isRecord(payload) && payload.agentNetResumeOnly === true });
    if (peer.offers.size > MAX_TRACKED_OFFERS) peer.offers.delete(peer.offers.keys().next().value!);
    peer.receivedAt = performance.now();
    return this.emit({ v: PROTOCOL_VERSION, kind: 'link-open', id, src, dst: this.options.selfDeviceId() ?? undefined, payload } as Envelope);
  }

  private receiveRequest(src: string, request: SessionRequest): void | Promise<void> {
    if (request.channel === DL_REMOTE_TERMINAL_CHANNEL) {
      const session = this.live(src);
      try {
        session?.respond(request.id, {
          ok: true,
          result: {
            ok: false,
            error: {
              code: 'CHANNEL_NOT_ALLOWED',
              message: 'remote terminal requires Device Link transport',
            },
          },
        });
      } catch { }
      return;
    }
    const peer = this.peer(src);
    peer.requests.set(request.id, request.channel);
    if (peer.requests.size > MAX_TRACKED_REQUESTS) peer.requests.delete(peer.requests.keys().next().value!);
    peer.receivedAt = performance.now();
    const { agentNetResumeOnly: resumeOnly, ...extra } = request.extra ?? {};
    const payload: PeerInvokePayload = { ...extra, channel: request.channel, args: request.args };
    if (resumeOnly === true) payload[SESSION_INVOKE_REPLAY] = true;
    if (!isScopedPeer(src)) this.inboundTransfer.record(src, request.id, payload);
    return this.emit({ v: PROTOCOL_VERSION, kind: 'invoke', id: request.id, src, dst: this.options.selfDeviceId() ?? undefined, payload } as Envelope);
  }

  private receivePush(src: string, channel: string, raw: unknown): void | Promise<void> {
    if (channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) return;
    let push: PushPayload = isRecord(raw) && typeof raw.channel === 'string' ? raw as unknown as PushPayload : { channel, payload: raw };
    if (push.channel !== channel) return;
    const owner = this.peers.get(src)?.outbound;
    if (owner !== 'open' && owner !== 'opening' && !isSessionUnlinkedPushChannel(push.channel)) {
      this.options.log.debug(`agent-net session dropped a push without a control link src=${shortDeviceRef(src)}`);
      return;
    }
    if (isEncodedPushPayload(push)) {
      const decoded = decodePushTransfer(push, this.options.transferCodec);
      if (!decoded.ok) {
        this.pushDeflateRejected.add(src);
        this.options.log.warn(`agent-net session undecodable push src=${src.slice(0, 8)} reason=${decoded.reason}; push-deflate disabled for this peer`);
        return;
      }
      push = decoded.push;
    }
    const decoded = decodeModelSpeedPayload(push.channel, push.payload);
    if (decoded !== push.payload) push = { ...push, payload: decoded };
    this.messageReuse.receive(src, push.channel, decoded);
    this.historyViewDelta.receive(src, push.channel, decoded);
    this.listingReadCoalescer.onSourcePush(src, push.channel);
    const peer = this.peers.get(src);
    if (peer) {
      peer.receivedAt = performance.now();
      this.rearmDirectStallWatch(src, peer);
    }
    return this.emit({ v: PROTOCOL_VERSION, kind: 'push', src, dst: this.options.selfDeviceId() ?? undefined, payload: push } as Envelope);
  }

  private receiveClose(src: string, reason: string): void | Promise<void> {
    const peer = this.peers.get(src);
    if (peer) {
      this.clearReplaceGrace(peer);
      this.clearAllReadWatches(peer);
      this.clearDirectStallWatch(peer);
      peer.offers.clear();
      if (reason !== 'transport-timeout') {
        peer.refuseOpen?.(reason === 'revoked'
          ? new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device')
          : new DeviceLinkError('LINK_NOT_OPEN', 'control link closed by peer'));
        peer.refuseOpen = null;
        peer.outbound = 'idle';
        peer.outboundLost = false;
        peer.pendingSubscriptions.clear();
        peer.inbound = false;
        peer.requests.clear();
        this.notifyReopen(src);
      } else if (peer.outbound === 'open') {
        peer.outbound = 'idle';
        peer.outboundLost = true;
      }
    }
    return this.emit({ v: PROTOCOL_VERSION, kind: 'link-close', src, dst: this.options.selfDeviceId() ?? undefined, payload: { reason } } as Envelope);
  }

  private broken(src: string, code: string): void {
    try { this.options.onSessionClosed?.(src); }
    catch (error) { this.options.log.error('session closed handler threw', error); }
    const peer = this.peers.get(src);
    if (!peer) return;
    const pendingOffline = peer.pendingReplaceOffline;
    this.clearReplaceGrace(peer);
    this.clearAllReadWatches(peer);
    this.clearDirectStallWatch(peer);
    const hadCurrentLink = peer.outbound !== 'idle' || peer.inbound;
    const hadOutbound = peer.outbound !== 'idle' || !!pendingOffline?.hadOutbound;
    const hadInbound = peer.inbound || !!pendingOffline?.hadInbound;
    const hadLink = hadOutbound || hadInbound;
    const effectiveGeneration = hadCurrentLink ? peer.generation : (pendingOffline?.generation ?? peer.generation);
    const effectiveEpoch = hadCurrentLink ? this.options.connectionEpoch(src) : (pendingOffline?.connectionEpoch ?? this.options.connectionEpoch(src));
    this.options.log.info(`agent-net session closed peer=${shortDeviceRef(src)} code=${code} hadLink=${hadLink}`);
    if (peer.outbound !== 'idle') peer.outboundLost = !peer.outboundClosed;
    peer.outbound = 'idle';
    peer.inbound = false;
    peer.offers.clear();
    peer.requests.clear();
    if (isScopedPeer(src) && peer.outboundLost && peer.pendingInvokes > 0 && this.options.reopenLink && !this.stopped) {
      queueMicrotask(() => {
        if (this.stopped || !this.peers.get(src)?.outboundLost || this.peers.get(src)?.outbound !== 'idle') return;
        try { this.options.reopenLink?.(src); } catch (error) { this.options.log.error('session link reopen threw', error); }
      });
    }
    const emitOffline = (generation: number, connectionEpoch: number) => {
      const offlineError = new DeviceLinkError('DEVICE_OFFLINE', `Agent-Net session ${code}`);
      this.listingReadCoalescer.cancelPeer(src, offlineError);
      this.scheduler.cancel(src, offlineError);
      if (!hadLink || this.stopped) return;
      const change: DeviceLinkPeerRouteStateChanged = { deviceId: src, state: 'offline', connectionEpoch, linkGeneration: generation };
      for (const cb of this.routeHandlers) {
        try { cb(change); } catch (error) { this.options.log.error('peer route state handler threw', error); }
      }
    };
    if (code === 'SESSION_REPLACED' && !this.stopped) {
      if (hadLink) {
        const startedAt = pendingOffline?.startedAt ?? performance.now();
        const remainingGraceMs = Math.max(1, Math.round(SESSION_REPLACE_GRACE_MS - (performance.now() - startedAt)));
        const timer = setTimeout(() => {
          const current = peer.pendingReplaceOffline;
          if (!current || current.timer !== timer) return;
          peer.pendingReplaceOffline = null;
          if (this.stopped || this.peers.get(src) !== peer) return;
          emitOffline(current.generation, current.connectionEpoch);
        }, remainingGraceMs);
        (timer as { unref?: () => void }).unref?.();
        peer.pendingReplaceOffline = {
          timer,
          generation: effectiveGeneration,
          connectionEpoch: effectiveEpoch,
          startedAt,
          hadOutbound,
          hadInbound,
        };
      }
      return;
    }
    emitOffline(effectiveGeneration, effectiveEpoch);
  }

  private async request(
    dst: string,
    payload: InvokePayload,
    timeoutMs: number | undefined,
    checkBeforeResend: () => void,
    background?: boolean,
    onDispatched?: () => void,
    setUnderlyingControls?: (controls: ListingUnderlyingControls) => void,
    onWritten?: () => void,
    foregroundRead = false,
    admissionMs = 0,
    singleHistoryRead = false,
    onResultProgress?: () => void,
  ): Promise<InvokeResultPayload> {
    let session = this.live(dst);
    if (!session) throw linkNotOpenError('no Agent-Net session with the target');
    const peer = this.peer(dst);
    const { channel, args, ...extra } = payload;
    const subscriptionChange = channel === DL_SUBSCRIBE_CHANNEL || channel === DL_UNSUBSCRIBE_CHANNEL;
    const subscription = subscriptionChange && isRecord(args?.[0]) ? args[0] : undefined;
    const topics = subscription?.topics;
    const unlinkedSessions = !isScopedPeer(dst) && Array.isArray(topics) && topics.length === 1 && topics[0] === 'sessions';
    const effectiveTimeoutMs = timeoutMs ?? this.requestTimeout();
    const deadline = performance.now() + effectiveTimeoutMs;
    const hostEpoch = peer.hostInvokeEpoch;
    const voiceOp = channel === DL_VOICE_CALL_CHANNEL ? (args?.[0] as { op?: unknown } | undefined)?.op : undefined;
    const isEphemeralVoiceFrame = voiceOp === 'audio' || voiceOp === 'ping';
    const idempotentRead = isPeerResetRetryableInvoke(channel, args);
    const continuable = hostEpoch !== null
      && !idempotentRead && !subscriptionChange
      && !isFilePeerStreamTransfer({ channel, args })
      && !isEphemeralVoiceFrame;
    const originalId = newSessionRequestId();
    let id = originalId;
    const changedTopics = Array.isArray(topics) ? topics.filter((topic): topic is string => typeof topic === 'string') : [];
    const resyncTopics = peer.outbound === 'open' && changedTopics.length ? changedTopics : undefined;
    const originalSession = session;
    const originalGeneration = peer.generation;
    let requestArgs = args ?? [];
    const lane = agentNetRequestLane(channel, args);
    peer.pendingInvokes += 1;
    peer.sentAt = performance.now();
    const startedAt = peer.sentAt;
    let sentPath = this.options.path?.(dst);
    this.maybeWatchDirectNullRtt(dst, peer, DIRECT_NULL_RTT_STALL_MS, sentPath);
    let attempts = 0;
    let everSent = false;
    let cancelledByCaller = false;
    let outcome: SessionResult = { ok: false, error: { code: 'NOT_SENT', message: 'not sent' } };
    try {
      for (const topic of changedTopics) peer.pendingSubscriptions.set(topic, originalId);
      for (let attempt = 0; ; attempt++) {
        attempts = attempt + 1;
        const generation = peer.generation;
        const activeSession: SessionHandle = session;
        const resumeOnlyReplay = attempt > 0 && continuable;
        if (attempt === 0) onDispatched?.();
        else {
          checkBeforeResend();
          sentPath = this.options.path?.(dst);
          this.maybeWatchDirectNullRtt(dst, peer, DIRECT_NULL_RTT_STALL_MS, sentPath);
          if (resyncTopics) {
            if (this.stopped || this.peers.get(dst) !== peer || this.live(dst) !== activeSession
              || activeSession === originalSession || peer.outbound !== 'open' || generation <= originalGeneration
              || this.remoteControlDisabled.has(dst) || performance.now() >= deadline) break;
            const current = resyncTopics.filter(topic => peer.pendingSubscriptions.get(topic) === originalId);
            if (!current.length) break;
            requestArgs = [{ ...subscription, topics: current }, ...requestArgs.slice(1)];
          }
        }
        if (peer.outboundClosed && !unlinkedSessions) throw linkNotOpenError('control link closed locally', everSent);
        const fileRead = isFilePeerStreamRead(payload);
        const fileWatch = fileRead ? this.watchFileRead(dst, peer, activeSession, foregroundRead) : undefined;
        const finishRead = fileRead ? fileWatch?.finish : this.watchRead(dst, peer, activeSession, channel);
        try {
          const pending = activeSession.request(channel, requestArgs, { id, timeoutMs: Math.max(1, Math.round(deadline - performance.now())), background,
            unordered: idempotentRead,
            ...(!fileWatch && finishRead ? { onResultStarted: finishRead } : {}),
            ...(fileWatch ? { onResultProgress: fileWatch.progress } : onResultProgress ? { onResultProgress } : {}),
            ...(lane ? { lane } : {}), ...(resumeOnlyReplay ? { extra: { ...extra, agentNetResumeOnly: true } }
              : Object.keys(extra).length ? { extra } : {}) });
          setUnderlyingControls?.({
            cancel: () => {
              cancelledByCaller = true;
              activeSession.cancelRequest(id);
            },
            isInFlight: () => true,
            sharesProgressTimeout: true,
          });
          try { outcome = await pending; } catch (error) { onWritten?.(); throw error; }
        } finally {
          finishRead?.();
        }
        if (outcome.ok || outcome.error.code !== 'NOT_SENT') {
          everSent = true;
          onWritten?.();
        }
        if (resumeOnlyReplay && outcome.ok) {
          const result = outcome.result as InvokeResultPayload;
          if (result?.ok === false && result.error?.code === 'INVOKE_TIMEOUT') {
            outcome = { ok: false, error: { code: 'INVOKE_TIMEOUT', message: result.error.message } };
          }
        }
        if (outcome.ok || cancelledByCaller || singleHistoryRead) break;
        if (expiredBeforeDelivery(outcome) && attempt === 0 && !isScopedPeer(dst) && isPeerResetRetryableReadChannel(channel)
          && !this.stopped && !peer.outboundClosed && this.live(dst) === activeSession && peer.generation === generation
          && performance.now() - startedAt < effectiveTimeoutMs / 2) {
          this.options.log.debug(`agent-net session read expired before delivery, retrying dst=${shortDeviceRef(dst)} channel=${diagnosticChannel(channel)}`);
          id = newSessionRequestId();
          continue;
        }
        const lost = outcome.error.code === 'DEVICE_OFFLINE' || outcome.error.code === 'SESSION_REPLACED';
        if (lost && continuable) {
          const next = await this.awaitReopened(dst, generation, deadline);
          if (!next || cancelledByCaller) break;
          if (peer.hostInvokeEpoch !== hostEpoch) {
            this.options.log.info(`agent-net session request not sent again: the peer no longer remembers it peer=${shortDeviceRef(dst)}`);
            break;
          }
          session = next;
          this.options.log.info(`agent-net session re-opened for a pending request peer=${shortDeviceRef(dst)}`);
          continue;
        }
        if (outcome.error.code === 'SESSION_REPLACED' && attempt === 0 && (idempotentRead || resyncTopics?.length)) {
          if (!isScopedPeer(dst) && isPeerResetRetryableReadChannel(channel)) {
            this.retiredReadInvokes.note(dst, id);
          }
          const replacementDeadline = Math.min(deadline, performance.now() + READ_REPLACE_WAIT_MS);
          let next: SessionHandle | null = null;
          if (resyncTopics || (peer.outboundLost && this.options.reopenLink)) {
            next = await this.awaitReopened(dst, generation, replacementDeadline);
          } else {
            const currentLive = this.live(dst);
            if (currentLive && currentLive !== activeSession) {
              next = currentLive;
            } else {
              const remaining = replacementDeadline - performance.now();
              if (remaining > 0) await this.awaitSession(dst, remaining);
              const candidate = this.live(dst);
              if (candidate && candidate !== activeSession && !this.stopped && !peer.outboundClosed) next = candidate;
            }
          }
          if (!next || cancelledByCaller || this.stopped || peer.outboundClosed || performance.now() >= deadline) break;
          id = newSessionRequestId();
          session = next;
          this.options.log.debug(`agent-net session replaced during an idempotent request peer=${shortDeviceRef(dst)} channel=${diagnosticChannel(channel)}`);
          continue;
        }
        break;
      }
    } finally {
      for (const topic of changedTopics) {
        if (peer.pendingSubscriptions.get(topic) === originalId) peer.pendingSubscriptions.delete(topic);
      }
      peer.pendingInvokes = Math.max(0, peer.pendingInvokes - 1);
      if (!outcome.ok && peer.pendingInvokes <= 0 && (this.live(dst)?.bufferedAmount ?? 0) <= 0) {
        this.clearDirectStallWatch(peer);
      }
      this.logRequest(dst, channel, args, lane, startedAt, outcome, attempts, id, session, sentPath,
        cancelledByCaller || this.stopped, effectiveTimeoutMs, admissionMs);
    }
    if (!outcome.ok) {
      const code = outcome.error.code;
      const lost = code === 'DEVICE_OFFLINE' || code === 'SESSION_REPLACED';
      if (code !== 'NOT_SENT' && (code === 'INVOKE_TIMEOUT' || lost)
        && !isScopedPeer(dst) && isPeerResetRetryableReadChannel(channel)) {
        this.retiredReadInvokes.note(dst, id);
      }
      const error = lost && idempotentRead
        ? new DeviceLinkError('PEER_RESET', `Agent-Net session lost: ${outcome.error.message}`)
        : lost && isSharedTaskPeer(dst) ? new DeviceLinkError('NOT_CONNECTED', PEER_OFFLINE_UNCONFIRMED_MESSAGE)
          : toDeviceLinkError(code, outcome.error.message);
      error.inFlight = everSent || code !== 'NOT_SENT';
      if (expiredBeforeDelivery(outcome)) error.expiredBeforeDelivery = true;
      throw error;
    }
    peer.receivedAt = performance.now();
    this.rearmDirectStallWatch(dst, peer);
    return outcome.result as InvokeResultPayload;
  }

  private logRequest(dst: string, channel: string, args: unknown[] | undefined, lane: SessionLane | undefined, startedAt: number,
    outcome: SessionResult, attempts: number, requestId: string, session: SessionHandle, sentPath: 'direct' | 'relay' | null | undefined,
    cancelled: boolean, timeoutMs: number, admissionMs: number): void {
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const request = diagnosticRequestRef(requestId);
    const description = `channel=${diagnosticChannel(channel)} dst=${shortDeviceRef(dst)} lane=${lane ?? 'auto'} attempts=${attempts} request=${request} path=${sentPath ?? 'unknown'} admissionMs=${admissionMs}`;
    const record = (result: 'completed' | 'failed' | 'timeout') => {
      if (!isInteractionDiagnosticChannel(channel) || cancelled) return;
      this.stallDiagnostics.countInteraction(dst, sentPath ?? 'unknown', channel, result, admissionMs, elapsedMs);
      if (result !== 'timeout' && admissionMs + elapsedMs < SLOW_REQUEST_LOG_MS) return;
      this.stallDiagnostics.record('request', {
        request, dst: diagnosticRef(dst), channel, outcome: result, admissionMs, elapsedMs, attempts,
        path: sentPath ?? 'unknown', lane: lane ?? 'auto',
      });
    };
    if (!outcome.ok) {
      const code = outcome.error.code;
      if (code === 'INVOKE_TIMEOUT') {
        if (cancelled) {
          this.options.log.debug(`agent-net session request cancelled ${description} elapsed=${elapsedMs}ms`);
          return;
        }
        if (elapsedMs >= Math.max(SUSPEND_WAKE_ELAPSED_FLOOR_MS, timeoutMs * 2)) {
          this.options.log.debug(`agent-net session request expired across suspend ${description} elapsed=${elapsedMs}ms`);
          if (this.live(dst) === session) this.options.onSuspendWakeDetected?.();
          return;
        }
        if (expiredBeforeDelivery(outcome)) {
          this.options.log.debug(`agent-net session request expired before delivery ${description} elapsed=${elapsedMs}ms`);
          return;
        }
        record('timeout');
        this.options.log.warn(`agent-net session request timeout ${description} elapsed=${elapsedMs}ms`);
        if (!sentPath || this.live(dst) !== session || this.options.path?.(dst) !== sentPath) return;
        if (sentPath === 'relay') this.options.onRelayStall?.(dst);
        else this.reportDirectStall(dst);
        return;
      }
      record('failed');
      if (code !== 'NOT_SENT' || elapsedMs >= SLOW_REQUEST_LOG_MS) {
        this.options.log.debug(`agent-net session request failed ${description} code=${code} elapsed=${elapsedMs}ms`);
      }
      return;
    }
    record(isRecord(outcome.result) && outcome.result.ok === false ? 'failed' : 'completed');
    if (elapsedMs >= SLOW_REQUEST_LOG_MS + invokeIntendedHoldMs(channel, args)) {
      this.options.log.debug(`agent-net session request slow ${description} elapsed=${elapsedMs}ms`);
    }
  }

  private awaitReopened(dst: string, generation: number, deadline: number): Promise<SessionHandle | null> {
    return new Promise((resolve) => {
      const waiters = this.reopenWaiters.get(dst) ?? new Set<() => void>();
      this.reopenWaiters.set(dst, waiters);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: SessionHandle | null) => {
        waiters.delete(check);
        if (waiters.size === 0 && this.reopenWaiters.get(dst) === waiters) this.reopenWaiters.delete(dst);
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      const check = () => {
        const peer = this.peers.get(dst), live = this.live(dst);
        if (this.stopped || !peer || peer.outboundClosed) { finish(null); return; }
        if (peer.outbound === 'open' && peer.generation > generation && live) { finish(live); return; }
        if (peer.outbound === 'idle' && !peer.outboundLost) finish(null);
      };
      waiters.add(check);
      const remaining = deadline - performance.now();
      if (remaining <= 0) { finish(null); return; }
      timer = setTimeout(() => finish(null), remaining);
      check();
    });
  }

  private notifyReopen(dst: string): void {
    for (const check of [...(this.reopenWaiters.get(dst) ?? [])]) check();
  }

  private emit(env: Envelope): void | Promise<void> {
    let chain: Promise<void> | null = null;
    for (const cb of this.frameHandlers) {
      const run = (): void | Promise<void> => {
        try {
          const result = cb(env);
          if (result && typeof (result as Promise<unknown>).then === 'function') {
            return Promise.resolve(result).then(() => undefined, (error) => { this.options.log.error('frame handler threw', error); });
          }
        } catch (error) { this.options.log.error('frame handler threw', error); }
      };
      if (chain) chain = chain.then(run);
      else { const value = run(); if (value) chain = value; }
    }
    return chain ?? undefined;
  }

  private withLocalCapabilities(dst: string, payload: unknown): unknown {
    if (!isRecord(payload) || (!('controllerName' in payload) && !('protocolVersion' in payload))) return payload;
    const deflate = this.options.transferCodec?.inflateRawBase64 && !isScopedPeer(dst) && !this.pushDeflateRejected.has(dst) ? pushDeflateCapabilities() : [];
    return { ...payload, agentNetResumeOnly: true, capabilities: mergeCapabilities(payload.capabilities, deflate) };
  }

  private releaseInboundPeer(dst: string): void {
    this.deltaBases.forgetPeer(dst);
    for (const cb of this.releasedHandlers) {
      try { cb(dst); } catch (error) { this.options.log.error('inbound peer release handler threw', error); }
    }
  }

  private requireSession(dst: string): SessionHandle {
    const session = this.stopped ? null : this.live(dst);
    if (!session) throw new DeviceLinkError('LINK_NOT_OPEN', 'no Agent-Net session with the target');
    return session;
  }

  private streamIdFor(session: SessionHandle): string {
    let id = this.streamIds.get(session);
    if (!id) { id = `agent-net-session-${++this.streamCounter}`; this.streamIds.set(session, id); }
    return id;
  }

  private nextDiagnosticRequestId(): string {
    const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
    return uuid ?? `r${(++this.diagnosticCounter).toString(36).padStart(7, '0')}`;
  }

  private live(deviceId: string): SessionHandle | null {
    const session = this.options.session(deviceId);
    return session && session.closedReason === null ? session : null;
  }

  private requestTimeout(): number { return this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS; }

  private clearReplaceGrace(peer: PeerState): void {
    if (peer.pendingReplaceOffline) {
      clearTimeout(peer.pendingReplaceOffline.timer);
      peer.pendingReplaceOffline = null;
    }
  }

  private dischargeReplaceGrace(peer: PeerState, direction: 'outbound' | 'inbound'): void {
    const pending = peer.pendingReplaceOffline;
    if (!pending) return;
    if (direction === 'outbound') pending.hadOutbound = false;
    else pending.hadInbound = false;
    if (!pending.hadOutbound && !pending.hadInbound) {
      clearTimeout(pending.timer);
      peer.pendingReplaceOffline = null;
    }
  }

  private clearAllReadWatches(peer: PeerState): void {
    this.clearReadWatch(peer);
    clearTimeout(peer.fileWatch?.timer);
    delete peer.fileWatch;
  }

  private watchFileRead(dst: string, peer: PeerState, session: SessionHandle, foreground: boolean) {
    if (this.stopped || !this.options.onDirectStall || isScopedPeer(dst) || this.options.path?.(dst) !== 'direct') return;
    if (peer.fileWatch?.session !== session) {
      clearTimeout(peer.fileWatch?.timer);
      peer.fileWatch = { session, pending: 0, foreground: 0, progressAt: performance.now() };
    }
    const watch = peer.fileWatch;
    const arm = () => {
      if (watch.reported || watch.timer || !watch.pending || (watch.pending === 1 && !watch.foreground)) return;
      const windowMs = watch.pending > 1 ? READ_STALL_WINDOW_MS : SINGLE_FILE_STALL_MS;
      const started = performance.now();
      const delay = Math.max(1, Math.ceil(windowMs - (started - watch.progressAt)));
      watch.timer = setTimeout(() => {
        watch.timer = undefined;
        if (this.stopped || peer.fileWatch !== watch || this.live(dst) !== session || !watch.pending) return;
        if (this.options.path?.(dst) !== 'direct') {
          delete peer.fileWatch;
          return;
        }
        const now = performance.now();
        if (now - started >= delay + windowMs) watch.progressAt = now;
        const idleMs = now - watch.progressAt;
        if (idleMs < windowMs) return arm();
        watch.reported = true;
        this.options.log.info(`agent-net file reads stalled peer=${shortDeviceRef(dst)} pending=${watch.pending} idleMs=${Math.round(idleMs)}`);
        this.reportDirectStall(dst, peer);
      }, delay);
      (watch.timer as { unref?: () => void }).unref?.();
    };
    watch.pending++;
    if (foreground) watch.foreground++;
    if (watch.pending === 2) {
      clearTimeout(watch.timer);
      watch.timer = undefined;
      watch.progressAt = performance.now();
    }
    arm();
    let finished = false;
    const finish = () => {
      if (finished || peer.fileWatch !== watch) return;
      finished = true;
      clearTimeout(watch.timer);
      watch.timer = undefined;
      if (foreground) watch.foreground--;
      watch.reported = false;
      watch.progressAt = performance.now();
      if (--watch.pending === 0) delete peer.fileWatch;
      else arm();
    };
    return { finish, progress: (complete: boolean) => {
      if (finished || peer.fileWatch !== watch) return;
      if (complete) return finish();
      watch.reported = false;
      watch.progressAt = performance.now();
      arm();
    } };
  }

  private clearReadWatch(peer: PeerState): void {
    clearTimeout(peer.readWatch?.timer);
    delete peer.readWatch;
  }

  private watchRead(dst: string, peer: PeerState, session: SessionHandle, channel: string): (() => void) | undefined {
    if (!WATCHED_READ_CHANNELS.has(channel) || isScopedPeer(dst) || this.stopped || !this.options.path
      || (!this.options.onDirectStall && !this.options.onRelayStall)) return;
    if (peer.readWatch?.session !== session) {
      this.clearReadWatch(peer);
      peer.readWatch = { session, pending: new Map() };
    }
    const watch = peer.readWatch;
    const pending = watch.pending;
    const requests = pending.get(channel) ?? new Set<{ startedAt: number }>();
    const request = { startedAt: performance.now() };
    requests.add(request);
    pending.set(channel, requests);
    const arm = (reports = 0, delayMs = READ_STALL_WINDOW_MS) => {
      if (peer.readWatch !== watch || pending.size < 2 || watch.timer) return;
      const path = this.options.path?.(dst);
      const armedAt = performance.now();
      watch.timer = setTimeout(() => {
        watch.timer = undefined;
        if (this.stopped || peer.readWatch !== watch || this.live(dst) !== session || pending.size < 2) return;
        const now = performance.now();
        if (!path || this.options.path?.(dst) !== path || now - armedAt >= READ_STALL_WINDOW_MS * 2) {
          arm();
          return;
        }
        const oldest = Array.from(pending.values(), reads => reads.values().next().value!.startedAt).sort((a, b) => a - b);
        const overlapMs = now - oldest[1]!;
        if (overlapMs < READ_STALL_WINDOW_MS) {
          arm(0, Math.ceil(READ_STALL_WINDOW_MS - overlapMs));
          return;
        }
        if (reports < (path === 'direct' ? 1 : 2)) {
          const channels = oldest.filter(start => now - start >= READ_STALL_WINDOW_MS).length;
          this.options.log.info(`agent-net session reads stalled peer=${shortDeviceRef(dst)} path=${path} channels=${channels} oldestMs=${Math.round(now - oldest[0]!)} overlapMs=${Math.round(overlapMs)}`);
          if (path === 'direct') this.reportDirectStall(dst, peer);
          else this.options.onRelayStall?.(dst);
          reports++;
        }
        arm(this.options.path?.(dst) === path ? reports : 0);
      }, delayMs);
      (watch.timer as { unref?: () => void }).unref?.();
    };
    arm();
    return () => {
      if (peer.readWatch !== watch || !requests.delete(request)) return;
      if (!requests.size) pending.delete(channel);
      if (pending.size >= 2) return;
      clearTimeout(watch.timer);
      watch.timer = undefined;
      if (!pending.size) this.clearReadWatch(peer);
    };
  }

  private clearDirectStallWatch(peer: PeerState): void {
    if (peer.directStallWatch) {
      clearTimeout(peer.directStallWatch.timer);
      peer.directStallWatch = null;
    }
  }

  private reportDirectStall(dst: string, peer = this.peers.get(dst)): void {
    if (this.stopped || !this.options.onDirectStall) return;
    const now = performance.now();
    if (peer && now - peer.lastDirectStallReportedAt < DIRECT_STALL_REPORT_COOLDOWN_MS) return;
    if (peer) peer.lastDirectStallReportedAt = now;
    this.options.onDirectStall(dst);
  }

  private rearmDirectStallWatch(dst: string, peer: PeerState): void {
    this.clearDirectStallWatch(peer);
    if (peer.pendingInvokes > 0 || (this.live(dst)?.bufferedAmount ?? 0) > 0) {
      this.maybeWatchDirectNullRtt(dst, peer);
    }
  }

  private maybeWatchDirectNullRtt(dst: string, peer: PeerState, delayMs = DIRECT_NULL_RTT_STALL_MS, path = this.options.path?.(dst)): void {
    if (this.stopped || !this.options.onDirectStall) return;
    if (path !== 'direct' || this.options.rttMs?.(dst) !== null) {
      this.clearDirectStallWatch(peer);
      return;
    }
    const session = this.live(dst);
    if (!session || peer.directStallWatch?.session === session) return;
    this.clearDirectStallWatch(peer);
    const armedAt = performance.now();
    const timer = setTimeout(() => {
      if (peer.directStallWatch?.timer !== timer) return;
      peer.directStallWatch = null;
      if (this.stopped || this.peers.get(dst) !== peer || this.live(dst) !== session) return;
      if (this.options.path?.(dst) !== 'direct' || this.options.rttMs?.(dst) !== null) return;
      if (peer.pendingInvokes <= 0 && (this.live(dst)?.bufferedAmount ?? 0) <= 0) return;
      if (peer.receivedAt !== null && peer.receivedAt >= armedAt) {
        const remaining = DIRECT_NULL_RTT_STALL_MS - (performance.now() - peer.receivedAt);
        if (remaining > 0) {
          this.maybeWatchDirectNullRtt(dst, peer, remaining);
          return;
        }
      }
      this.options.log.info(`agent-net direct path stalled without rtt peer=${shortDeviceRef(dst)} pending=${peer.pendingInvokes} bufferedBytes=${this.live(dst)?.bufferedAmount ?? 0}`);
      this.reportDirectStall(dst, peer);
    }, Math.max(1, Math.round(delayMs)));
    (timer as { unref?: () => void }).unref?.();
    peer.directStallWatch = { timer, session };
  }

  private peer(deviceId: string): PeerState {
    let peer = this.peers.get(deviceId);
    if (!peer) {
      peer = { generation: 0, outbound: 'idle', outboundLost: false, outboundClosed: false, inbound: false, offers: new Map(),
        pushDictionary: undefined, githubRead: false, pendingInvokes: 0, requests: new Map(), pendingSubscriptions: new Map(), sentAt: null, receivedAt: null, linkOnSession: false, refuseOpen: null, hostInvokeEpoch: null, pendingReplaceOffline: null,
        directStallWatch: null, lastDirectStallReportedAt: Number.NEGATIVE_INFINITY };
      this.peers.set(deviceId, peer);
    }
    return peer;
  }
}
