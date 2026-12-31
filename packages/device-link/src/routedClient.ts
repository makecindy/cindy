import {
  DeviceLinkClient,
  type DeviceLinkClientOptions,
  type DeviceLinkConnectionIssue,
  type DeviceLinkPeerRouteStateChanged,
  type DeviceLinkPeerTransportReset,
  type DeviceLinkReplacedEvent,
  type DeviceLinkStatus,
  type DeviceLinkTransportAttestationRejected,
  type InboundFrameHandler,
  type OpenLinkOptions,
  type OutboundSendGuard,
} from './client.js';
import type { DeviceLinkPeerLinkSnapshot } from './directPath.js';
import { LinkClosedLocallyError, OutboundOpenings } from './outboundOpenings.js';
import {
  isScopedPeer,
  parseSharedTaskPeer,
  parseDeviceSharePeer,
  parseProviderSharePeer,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkClosePayload,
  type PresenceSetPayload,
  type PresenceSnapshot,
  type PushOwnerStamp,
  type Envelope,
} from './protocol.js';

export interface ScopedConnectionScope { kind: 'shared-task' | 'provider-share' | 'device-share'; resourceId: string; }
interface ScopedConnection { connection: DeviceLinkClient; live: boolean; }
function isReplyFrame(frame: Envelope): boolean {
  return frame.kind === 'link-accept' || frame.kind === 'invoke-result';
}
function scopedKey(peer: string): string | null {
  const task = parseSharedTaskPeer(peer);
  if (task) return 'shared-task:' + task.sharedTaskId;
  const device = parseDeviceSharePeer(peer);
  if (device) return 'device-share:' + device.shareId;
  const provider = parseProviderSharePeer(peer);
  return provider ? 'provider-share:' + provider.shareId : null;
}

export interface CrossAccountConnectionOptions {
  active(): boolean;
  useLegacyConnection?(): boolean;
  options: Omit<DeviceLinkClientOptions, 'scopedPeersOnly' | 'frameAuth' | 'directRuntime'>;
}

export interface LegacyPeerConnectionOptions {
  active(): boolean;
  useForPeer(peer: string): boolean;
  probeForPeer?(peer: string): boolean;
  primaryCapability?: string;
  prefersPrimary?(payload: unknown): boolean;
  openOnPrimary?(peer: string, payload: unknown, timeoutMs: number | undefined,
    primary: () => Promise<LinkAcceptPayload>, options?: { preSend?: () => void; beforeDispatch?: () => void }): Promise<LinkAcceptPayload>;
  options: DeviceLinkClientOptions;
}

export class RoutedDeviceLinkClient extends DeviceLinkClient {
  private readonly crossAccount: DeviceLinkClient | null;
  private readonly crossAccountActive: () => boolean;
  private readonly crossAccountUsesLegacy: () => boolean;
  private crossAccountRunning = false;
  private started = false;
  private readonly legacy: DeviceLinkClient | null;
  private readonly legacyOptions?: LegacyPeerConnectionOptions;
  private legacyRunning = false;
  private readonly legacyRoutes = new Set<string>();
  private readonly legacyOutboundPeers = new Set<string>();
  private readonly routedOpenings = new OutboundOpenings();
  private readonly movesToPrimary = new Map<string, number>();
  private readonly legacyPrefersPrimary = new Map<string, 'primary' | 'capability-only'>();
  private readonly legacyReplies = new Set<string>();
  private readonly primaryReplies = new Set<string>();
  private readonly observedLegacyFrames = new WeakSet<Envelope>();
  private readonly observedPrimaryFrames = new WeakSet<Envelope>();
  private readonly blockedLegacyFrames = new WeakSet<Envelope>();
  private readonly scopedConnections = new Map<string, ScopedConnection>();
  private readonly scopedObservers = new Set<{ subscribe(connection: DeviceLinkClient): () => void; off: Map<DeviceLinkClient, () => void> }>();
  private readonly retiredScopedConnection: DeviceLinkClient;
  private primaryScopedPreference: () => boolean = () => false;

  constructor(options: DeviceLinkClientOptions, crossAccount?: CrossAccountConnectionOptions, legacy?: LegacyPeerConnectionOptions) {
    super(options);
    this.retiredScopedConnection = new DeviceLinkClient({ ...options, scopedPeersOnly: true });
    this.crossAccount = crossAccount
      ? new DeviceLinkClient({ ...crossAccount.options, scopedPeersOnly: true })
      : null;
    this.crossAccountActive = crossAccount ? () => crossAccount.active() : () => false;
    this.crossAccountUsesLegacy = crossAccount?.useLegacyConnection ? () => crossAccount.useLegacyConnection!() : () => false;
    this.legacyOptions = legacy;
    this.legacy = legacy ? new DeviceLinkClient({
      ...legacy.options,
      shouldCloseRevokedLinkAccept: (accepted) => this.legacyAcceptPrefersPrimary(accepted),
    }) : null;
    this.onStatusChange((status) => {
      if (status !== 'stopped') this.syncCrossAccount();
    });
    this.trackPresence(this, (cb) => super.onPresenceChanged(cb));
    if (this.legacy) {
      const legacy = this.legacy;
      this.trackPresence(legacy, (cb) => legacy.onPresenceChanged(cb));
    }
  }

  registerScopedConnection(scope: ScopedConnectionScope, options: DeviceLinkClientOptions | DeviceLinkClient | 'primary' | 'blocked'): () => void {
    if (!['shared-task', 'provider-share', 'device-share'].includes(scope.kind) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(scope.resourceId))
      throw new Error('INVALID_SCOPED_CONNECTION');
    const key = scope.kind + ':' + scope.resourceId;
    if (!this.scopedConnections.has(key) && this.scopedConnections.size >= 10_000) throw new Error('SCOPED_CONNECTION_LIMIT');
    const previous = this.scopedConnections.get(key);
    const connection = options === 'primary' ? this : options === 'blocked' ? this.retiredScopedConnection
      : options instanceof DeviceLinkClient ? options : new DeviceLinkClient({ ...options, scopedPeersOnly: true });
    const entry = { connection, live: options !== 'blocked' };
    this.scopedConnections.set(key, entry);
    if (previous?.connection !== connection) this.releaseScopedConnection(previous?.connection);
    if (connection !== this && entry.live) {
      for (const observer of this.scopedObservers) if (!observer.off.has(connection)) observer.off.set(connection, observer.subscribe(connection));
      if (this.started) connection.start();
    }
    return () => {
      if (this.scopedConnections.get(key) !== entry || !entry.live) return;
      entry.live = false;
      this.releaseScopedConnection(connection);
    };
  }

  releaseScopedConnectionPin(scope: ScopedConnectionScope): void {
    if (!['shared-task', 'provider-share', 'device-share'].includes(scope.kind) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(scope.resourceId)) return;
    const key = scope.kind + ':' + scope.resourceId;
    const previous = this.scopedConnections.get(key);
    if (!previous) return;
    this.scopedConnections.delete(key);
    this.releaseScopedConnection(previous.connection);
  }

  private extraScopedConnections(): DeviceLinkClient[] {
    return [...new Set([...this.scopedConnections.values()].filter(entry => entry.live && entry.connection !== this).map(entry => entry.connection))];
  }
  protected override disconnectMembers(): DeviceLinkClient[] {
    const members = this.extraScopedConnections();
    if (this.legacy) members.push(this.legacy);
    if (this.crossAccount) members.push(this.crossAccount);
    return members;
  }

  override hasOnlineConnection(): boolean {
    return super.hasOnlineConnection() || !!this.crossAccount?.hasOnlineConnection() || !!this.legacy?.hasOnlineConnection()
      || this.extraScopedConnections().some(connection => connection.hasOnlineConnection());
  }

  private releaseScopedConnection(connection?: DeviceLinkClient): void {
    if (!connection || connection === this || this.extraScopedConnections().includes(connection)) return;
    connection.stop();
    this.retainRetiredTransports(connection);
    for (const observer of this.scopedObservers) { observer.off.get(connection)?.(); observer.off.delete(connection); }
  }

  private acceptsScopedEvent(connection: DeviceLinkClient, peer: string): boolean {
    const key = scopedKey(peer), owner = key && this.scopedConnections.get(key);
    if (owner) return owner.live && owner.connection === connection;
    if (key?.startsWith('device-share:')) return false;
    return !this.extraScopedConnections().includes(connection);
  }

  private pendingConnectReason: string | undefined;
  private pendingConnectOpts: Parameters<DeviceLinkClient['connectNow']>[1];

  private syncCrossAccount(reason = this.pendingConnectReason, opts = this.pendingConnectOpts): void {
    const legacyActive = !!this.legacy && this.started && !!this.legacyOptions?.active();
    if (legacyActive !== this.legacyRunning) {
      this.legacyRunning = legacyActive;
      if (legacyActive) {
        if (reason !== undefined || opts !== undefined) this.legacy?.connectNow(reason, opts);
        else this.legacy?.start();
      } else {
        this.legacy?.stop(); this.legacyRoutes.clear(); this.legacyOutboundPeers.clear(); this.legacyPrefersPrimary.clear(); this.legacyReplies.clear();
      }
    }
    const connection = this.crossAccount;
    if (!connection) return;
    const next = this.started && this.crossAccountActive() && !(this.legacyRunning && this.crossAccountUsesLegacy());
    if (next === this.crossAccountRunning) return;
    this.crossAccountRunning = next;
    if (next) {
      if (reason !== undefined || opts !== undefined) connection.connectNow(reason, opts);
      else connection.start();
    } else connection.stop();
  }

  private routed(peer: string): DeviceLinkClient | null {
    const key = scopedKey(peer), scoped = key && this.scopedConnections.get(key);
    if (scoped) return !scoped.live ? this.retiredScopedConnection : scoped.connection === this ? null : scoped.connection;
    if (key?.startsWith('device-share:')) return this.retiredScopedConnection;
    if (this.legacyRunning && this.crossAccountUsesLegacy() && isScopedPeer(peer)) return this.legacy;
    if (this.crossAccountRunning && isScopedPeer(peer)) return this.crossAccount;
    if (this.legacyRunning && !isScopedPeer(peer) && !this.legacyPrefersPrimary.has(peer)
      && (this.legacyRoutes.has(peer) || this.legacyOptions?.useForPeer(peer) || this.legacy?.hasPendingRequestsTo(peer))) return this.legacy;
    return null;
  }

  override connectionFor(peer: string): DeviceLinkClient {
    return this.routed(peer) ?? this;
  }

  legacyConnection(): DeviceLinkClient | null {
    return this.legacyRunning ? this.legacy : null;
  }

  onLegacyConnectionIssue(cb: (issue: DeviceLinkConnectionIssue | null) => void): () => void {
    return this.legacy?.onConnectionIssue(cb) ?? (() => undefined);
  }

  override onReplaced(cb: (event: DeviceLinkReplacedEvent, onOfficialCrossAccount?: boolean) => void): () => void {
    const offs = [super.onReplaced(cb), this.crossAccount?.onReplaced((event) => cb(event, true)), this.legacy?.onReplaced(cb)];
    return () => { for (const off of offs) off?.(); };
  }

  override setDuplicateIdentityCooldown(active: boolean): void {
    super.setDuplicateIdentityCooldown(active);
    this.crossAccount?.setDuplicateIdentityCooldown(active);
    this.legacy?.setDuplicateIdentityCooldown(active);
  }

  override crossAccountConnection(): DeviceLinkClient {
    if (this.primaryScopedPreference()) return this;
    if (this.legacyRunning && this.crossAccountUsesLegacy()) return this.legacy!;
    return (this.crossAccountRunning ? this.crossAccount : null) ?? this;
  }

  preferPrimaryScopedConnection(check: () => boolean): () => void {
    this.primaryScopedPreference = check;
    return () => { if (this.primaryScopedPreference === check) this.primaryScopedPreference = () => false; };
  }

  onScopedConnectionStatus(cb: (connection: DeviceLinkClient, status: DeviceLinkStatus) => void): () => void {
    return this.both(super.onStatusChange(status => cb(this, status)),
      connection => connection.onStatusChange(status => cb(connection, status)));
  }

  override onSeparateCrossAccountStatus(cb: (status: DeviceLinkStatus) => void): () => void {
    const a = this.crossAccount?.onStatusChange(cb);
    const b = this.legacy?.onStatusChange(status => { if (this.crossAccountUsesLegacy()) cb(status); });
    return () => { a?.(); b?.(); };
  }

  override onSeparateCrossAccountIssue(cb: (issue: DeviceLinkConnectionIssue | null) => void): () => void {
    const a = this.crossAccount?.onConnectionIssue(cb);
    const b = this.legacy?.onConnectionIssue(issue => { if (this.crossAccountUsesLegacy()) cb(issue); });
    return () => { a?.(); b?.(); };
  }

  override start(): void {
    this.started = true;
    super.start();
    this.syncCrossAccount();
    for (const connection of this.extraScopedConnections()) connection.start();
  }

  override stop(options?: Parameters<DeviceLinkClient['stop']>[0]): void {
    this.started = false;
    this.primaryReplies.clear();
    super.stop(options);
    this.syncCrossAccount();
    for (const connection of this.extraScopedConnections()) connection.stop();
  }

  override connectNow(reason?: string, opts?: Parameters<DeviceLinkClient['connectNow']>[1]): void {
    const wasStarted = this.started;
    this.started = true;
    const previousReason = this.pendingConnectReason;
    const previousOpts = this.pendingConnectOpts;
    this.pendingConnectReason = reason;
    this.pendingConnectOpts = opts;
    try {
      super.connectNow(reason, opts);
      this.syncCrossAccount(reason, opts);
      if (!wasStarted) {
        for (const connection of this.extraScopedConnections()) {
          if (reason !== undefined || opts !== undefined) connection.connectNow(reason, opts);
          else connection.start();
        }
      }
    } finally {
      this.pendingConnectReason = previousReason;
      this.pendingConnectOpts = previousOpts;
    }
  }

  override notifyNetworkChanged(options?: { urgent?: boolean }): void {
    super.notifyNetworkChanged(options);
    if (this.crossAccountRunning) this.crossAccount?.notifyNetworkChanged(options);
    if (this.legacyRunning) this.legacy?.notifyNetworkChanged(options);
    for (const connection of this.extraScopedConnections()) connection.notifyNetworkChanged(options);
  }

  override restartConnections(reason?: string, options?: { keepPrimary?: boolean }): void {
    if (!options?.keepPrimary) this.restartConnection(reason);
    if (this.crossAccountRunning) this.crossAccount?.restartConnection(reason);
    if (this.legacyRunning) this.legacy?.restartConnection(reason);
    for (const connection of this.extraScopedConnections()) connection.restartConnection(reason);
  }

  override suspendConnectionsForSystemSleep(reason?: string, onHoldExpired?: () => void): void {
    this.suspendForSystemSleep(reason, onHoldExpired);
    if (this.crossAccountRunning) this.crossAccount?.suspendForSystemSleep(reason, onHoldExpired);
    if (this.legacyRunning) this.legacy?.suspendForSystemSleep(reason, onHoldExpired);
    for (const connection of this.extraScopedConnections()) connection.suspendForSystemSleep(reason, onHoldExpired);
  }

  override connectAllNow(reason?: string, opts?: Parameters<DeviceLinkClient['connectNow']>[1]): void {
    const crossAccountWasRunning = this.crossAccountRunning;
    const legacyWasRunning = this.legacyRunning;
    const wasStarted = this.started;
    this.connectNow(reason, opts);
    this.syncCrossAccount();
    if (crossAccountWasRunning && this.crossAccountRunning) this.crossAccount?.connectNow(reason, opts);
    if (legacyWasRunning && this.legacyRunning) this.legacy?.connectNow(reason, opts);
    if (wasStarted) {
      for (const connection of this.extraScopedConnections()) connection.connectNow(reason, opts);
    }
  }

  private both(off: () => void, subscribe?: (connection: DeviceLinkClient) => () => void): () => void {
    const offCrossAccount = this.crossAccount && subscribe ? subscribe(this.crossAccount) : null;
    const offLegacy = this.legacy && subscribe ? subscribe(this.legacy) : null;
    const observer = subscribe ? { subscribe, off: new Map(this.extraScopedConnections().map(connection => [connection, subscribe(connection)])) } : null;
    if (observer) this.scopedObservers.add(observer);
    return () => {
      off();
      offCrossAccount?.();
      offLegacy?.();
      if (observer) { this.scopedObservers.delete(observer); for (const dispose of observer.off.values()) dispose(); observer.off.clear(); }
    };
  }

  override onPresenceChanged(cb: (snap: PresenceSnapshot) => void): () => void {
    const offScoped = super.onPresenceChanged((snap) => { if (isScopedPeer(snap.deviceId)) cb(snap); });
    const subscriber = { cb, delivered: new Map<string, PresenceSnapshot>() };
    this.presenceSubscribers.add(subscriber);
    return () => { offScoped(); this.presenceSubscribers.delete(subscriber); };
  }

  private readonly presenceByConnection = new Map<DeviceLinkClient, Map<string, PresenceSnapshot>>();
  private readonly presenceSubscribers = new Set<{ cb: (snap: PresenceSnapshot) => void; delivered: Map<string, PresenceSnapshot> }>();

  private trackPresence(connection: DeviceLinkClient, onPresence: (cb: (snap: PresenceSnapshot) => void) => () => void): void {
    const cache = new Map<string, PresenceSnapshot>();
    this.presenceByConnection.set(connection, cache);
    onPresence((snap) => {
      if (isScopedPeer(snap.deviceId)) return;
      cache.set(snap.deviceId, snap);
      this.routePresence(snap.deviceId);
    });
    connection.onStatusChange((status) => {
      if (status !== 'online') {
        const lost = connection === this ? [] : [...cache.values()];
        cache.clear();
        if (connection === this) for (const subscriber of this.presenceSubscribers) subscriber.delivered.clear();
        if (this.started) for (const snap of lost) this.routePresence(snap.deviceId, snap);
        return;
      }
      for (const peer of this.presencePeers()) this.routePresence(peer);
    });
  }

  private presencePeers(): Set<string> {
    const peers = new Set<string>();
    for (const cache of this.presenceByConnection.values()) for (const peer of cache.keys()) peers.add(peer);
    return peers;
  }

  private routePresence(peer: string, lost?: PresenceSnapshot): void {
    const carrier = this.connectionFor(peer);
    const current = this.presenceByConnection.get(carrier)?.get(peer);
    const offline = lost?.online
      ? (() => {
          const { remoteDesktopEnabled: _stale, ...rest } = lost;
          return { ...rest, online: false, busy: false, remoteControlEnabled: false };
        })()
      : undefined;
    for (const subscriber of this.presenceSubscribers) {
      const delivered = subscriber.delivered.get(peer);
      const snap = current ?? (delivered === lost ? offline : undefined);
      if (!snap || delivered === snap) continue;
      subscriber.delivered.set(peer, snap);
      try {
        subscriber.cb(snap);
      } catch {
      }
    }
  }

  private recordPrimaryReply(peer: string, requestId: string): void {
    const key = peer + '\0' + requestId;
    this.legacyReplies.delete(key);
    this.primaryReplies.delete(key);
    if (this.primaryReplies.size >= 10_000) {
      const oldest = this.primaryReplies.values().next().value;
      if (oldest !== undefined) this.primaryReplies.delete(oldest);
    }
    this.primaryReplies.add(key);
  }

  override onFrame(cb: InboundFrameHandler): () => void {
    return this.both(super.onFrame(frame => {
      if (frame.src && !this.acceptsScopedEvent(this, frame.src)) return;
      if (frame.src && !isScopedPeer(frame.src) && !this.observedPrimaryFrames.has(frame)) {
        this.observedPrimaryFrames.add(frame);
        if (frame.kind === 'link-open' || frame.kind === 'invoke') {
          if (frame.id) this.recordPrimaryReply(frame.src, frame.id);
          if (this.legacyRunning) {
            const routeChanged = this.legacyRoutes.delete(frame.src)
              || this.legacyPrefersPrimary.get(frame.src) !== 'primary';
            this.legacyPrefersPrimary.set(frame.src, 'primary');
            if (routeChanged) this.routePresence(frame.src);
          }
        }
      }
      cb(frame);
    }), (connection) => connection.onFrame((frame) => {
      if (frame.src ? !this.acceptsScopedEvent(connection, frame.src) : this.extraScopedConnections().includes(connection)) return;
      if (connection === this.legacy && this.blockedLegacyFrames.has(frame)) return;
      if (connection === this.legacy && frame.src && !isScopedPeer(frame.src) && !this.observedLegacyFrames.has(frame)) {
        this.observedLegacyFrames.add(frame);
        if (frame.kind === 'link-open') {
          const caps = (frame.payload as { capabilities?: string[] } | undefined)?.capabilities;
          if (this.legacyOptions?.prefersPrimary?.(frame.payload) ?? (this.legacyOptions?.primaryCapability && caps?.includes(this.legacyOptions.primaryCapability))) {
            this.notePrimaryPreference(frame.src, frame.payload); this.legacyRoutes.delete(frame.src);
          } else { this.legacyPrefersPrimary.delete(frame.src); this.legacyRoutes.add(frame.src); }
          this.routePresence(frame.src);
        }
        if (frame.kind === 'invoke' && this.legacyPrefersPrimary.has(frame.src)) {
          this.blockedLegacyFrames.add(frame);
          if (frame.id) connection.sendInvokeResult(frame.src, frame.id, { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' } });
          return;
        }
        if (frame.kind === 'push' && this.legacyPrefersPrimary.has(frame.src)) { this.blockedLegacyFrames.add(frame); return; }
        if (frame.kind === 'link-close') {
          const reason = (frame.payload as LinkClosePayload | undefined)?.reason;
          if (this.legacyPrefersPrimary.has(frame.src) && (reason === 'user' || reason === 'transport-timeout') && !this.legacyOutboundPeers.has(frame.src)) {
            this.blockedLegacyFrames.add(frame);
            return;
          }
          if (reason !== 'transport-timeout') this.legacyOutboundPeers.delete(frame.src);
        }
        if (frame.id && (frame.kind === 'link-open' || frame.kind === 'invoke')) {
          if (this.legacyReplies.size >= 10_000) {
            this.blockedLegacyFrames.add(frame);
            if (frame.kind === 'invoke') connection.sendInvokeResult(frame.src, frame.id, { ok: false, error: { code: 'BACKPRESSURE', message: 'Too many pending requests' } });
            else connection.closeLink(frame.src, 'transport-timeout');
            return;
          }
          const key = frame.src + '\0' + frame.id;
          this.primaryReplies.delete(key);
          this.legacyReplies.add(key);
        }
        if (!isReplyFrame(frame) && !this.legacyPrefersPrimary.has(frame.src) && !this.legacyRoutes.has(frame.src)) {
          this.legacyRoutes.add(frame.src);
          this.routePresence(frame.src);
        }
      }
      cb(frame);
    }));
  }

  override onPeerStreamAccepted(cb: (peer: string, streamId: string) => void): () => void {
    return this.both(super.onPeerStreamAccepted((peer, streamId) => { if (this.acceptsScopedEvent(this, peer)) cb(peer, streamId); }),
      connection => connection.onPeerStreamAccepted((peer, streamId) => { if (this.acceptsScopedEvent(connection, peer)) cb(peer, streamId); }));
  }

  private isSupersededLegacyEvent(connection: DeviceLinkClient, deviceId: string): boolean {
    return connection === this.legacy
      && !isScopedPeer(deviceId)
      && this.legacyPrefersPrimary.has(deviceId)
      && !this.legacyOutboundPeers.has(deviceId);
  }

  override onPeerRouteStateChanged(cb: (change: DeviceLinkPeerRouteStateChanged) => void): () => void {
    return this.both(super.onPeerRouteStateChanged(change => { if (this.acceptsScopedEvent(this, change.deviceId)) cb(change); }),
      connection => connection.onPeerRouteStateChanged(change => {
        if (this.acceptsScopedEvent(connection, change.deviceId) && !this.isSupersededLegacyEvent(connection, change.deviceId)) cb(change);
      }));
  }

  override onPeerTransportReset(cb: (change: DeviceLinkPeerTransportReset) => void): () => void {
    return this.both(super.onPeerTransportReset(change => { if (this.acceptsScopedEvent(this, change.deviceId)) cb(change); }),
      connection => connection.onPeerTransportReset(change => {
        if (this.acceptsScopedEvent(connection, change.deviceId) && !this.isSupersededLegacyEvent(connection, change.deviceId)) cb(change);
      }));
  }

  override onTransportAttestationRejected(cb: (event: DeviceLinkTransportAttestationRejected) => void): () => void {
    return this.both(super.onTransportAttestationRejected(event => { if (this.acceptsScopedEvent(this, event.deviceId)) cb(event); }),
      connection => connection.onTransportAttestationRejected(event => { if (this.acceptsScopedEvent(connection, event.deviceId)) cb(event); }));
  }

  override onInboundPeerReleased(cb: (peer: string) => void): () => void {
    return this.both(super.onInboundPeerReleased(peer => { if (this.acceptsScopedEvent(this, peer)) cb(peer); }),
      connection => connection.onInboundPeerReleased(peer => { if (this.acceptsScopedEvent(connection, peer)) cb(peer); }));
  }

  override onPeerSendProgress(cb: (peer: string) => void): () => void {
    return this.both(super.onPeerSendProgress(peer => { if (this.acceptsScopedEvent(this, peer)) cb(peer); }),
      connection => connection.onPeerSendProgress(peer => { if (this.acceptsScopedEvent(connection, peer)) cb(peer); }));
  }

  override onPeerAckAdvanced(cb: (peer: string) => void): () => void {
    return this.both(super.onPeerAckAdvanced(peer => { if (this.acceptsScopedEvent(this, peer)) cb(peer); }),
      connection => connection.onPeerAckAdvanced(peer => { if (this.acceptsScopedEvent(connection, peer)) cb(peer); }));
  }

  override onReliableFrameBeforeLink(cb: (deviceId: string) => unknown): () => void {
    return this.both(super.onReliableFrameBeforeLink(peer => this.acceptsScopedEvent(this, peer) ? cb(peer) : undefined),
      connection => connection.onReliableFrameBeforeLink(peer => this.acceptsScopedEvent(connection, peer) ? cb(peer) : undefined));
  }

  override sendPresence(patch: PresenceSetPayload): void {
    super.sendPresence(patch);
    if (this.crossAccountRunning) this.crossAccount?.sendPresence(patch);
    if (this.legacyRunning) this.legacy?.sendPresence(patch);
    for (const connection of this.extraScopedConnections()) connection.sendPresence(patch);
  }

  override isLinkReady(dst: string): boolean {
    return this.routed(dst)?.isLinkReady(dst) ?? super.isLinkReady(dst);
  }

  override hasOfflineDirectPath(dst: string): boolean {
    return this.routed(dst)?.hasOfflineDirectPath(dst) ?? super.hasOfflineDirectPath(dst);
  }

  override needsLinkRecovery(dst: string): boolean {
    return this.routed(dst)?.needsLinkRecovery(dst) ?? super.needsLinkRecovery(dst);
  }

  override canSendPush(dst: string, hasStagedPush?: () => boolean): boolean {
    return this.routed(dst)?.canSendPush(dst, hasStagedPush) ?? super.canSendPush(dst, hasStagedPush);
  }

  override hasPendingRequestsTo(dst: string): boolean {
    return this.routed(dst)?.hasPendingRequestsTo(dst) ?? super.hasPendingRequestsTo(dst);
  }

  override isOutboundExplicitlyClosed(dst: string): boolean {
    return this.routed(dst)?.isOutboundExplicitlyClosed(dst) ?? super.isOutboundExplicitlyClosed(dst);
  }

  override getPeerLinkGeneration(deviceId: string): number {
    return this.routed(deviceId)?.getPeerLinkGeneration(deviceId) ?? super.getPeerLinkGeneration(deviceId);
  }

  override getInboundSessionToken(deviceId: string): symbol | undefined {
    const connection = this.routed(deviceId);
    return connection ? connection.getInboundSessionToken(deviceId) : super.getInboundSessionToken(deviceId);
  }

  override hasDetachedInboundSession(deviceId: string, token: symbol): boolean {
    return this.routed(deviceId)?.hasDetachedInboundSession(deviceId, token) ?? super.hasDetachedInboundSession(deviceId, token);
  }

  override hasBackgroundTransferPressure(dst: string): boolean {
    return this.routed(dst)?.hasBackgroundTransferPressure(dst) ?? super.hasBackgroundTransferPressure(dst);
  }

  override hasPendingInvokeResult(dst: string, requestId: string): boolean {
    return this.routed(dst)?.hasPendingInvokeResult(dst, requestId) ?? super.hasPendingInvokeResult(dst, requestId);
  }

  override hasOnlyUnwrittenInvokeSkips(dst: string): boolean {
    return this.routed(dst)?.hasOnlyUnwrittenInvokeSkips(dst) ?? super.hasOnlyUnwrittenInvokeSkips(dst);
  }

  override getReliableAckWaitMs(dst: string): number {
    return this.routed(dst)?.getReliableAckWaitMs(dst) ?? super.getReliableAckWaitMs(dst);
  }

  override getReliableSendQueueDepth(dst: string): number {
    return this.routed(dst)?.getReliableSendQueueDepth(dst) ?? super.getReliableSendQueueDepth(dst);
  }

  override hasReliableSendProgress(dst: string): boolean {
    return this.routed(dst)?.hasReliableSendProgress(dst) ?? super.hasReliableSendProgress(dst);
  }

  override getPeerLinkSnapshots(): DeviceLinkPeerLinkSnapshot[] {
    const own = super.getPeerLinkSnapshots().filter((s) => this.routed(s.deviceId) === null);
    const combined = this.crossAccountRunning && this.crossAccount ? own.concat(this.crossAccount.getPeerLinkSnapshots().filter(s => this.routed(s.deviceId) === this.crossAccount)) : own;
    const compatible = this.legacyRunning && this.legacy
      ? combined.concat(this.legacy.getPeerLinkSnapshots().filter((s) => this.routed(s.deviceId) === this.legacy)) : combined;
    return compatible.concat(...this.extraScopedConnections().map(connection => connection.getPeerLinkSnapshots().filter(s => this.routed(s.deviceId) === connection)));
  }

  private legacyAcceptPrefersPrimary(accepted: LinkAcceptPayload | undefined): boolean {
    return this.legacyOptions?.prefersPrimary?.(accepted)
      ?? (!!this.legacyOptions?.primaryCapability && accepted?.capabilities?.includes(this.legacyOptions.primaryCapability) === true);
  }

  private notePrimaryPreference(peer: string, payload: unknown): void {
    const proof = (payload as { transportAttestation?: { enabled?: unknown } } | null)?.transportAttestation;
    const hintOnly = proof?.enabled !== true && this.legacyPrefersPrimary.get(peer) !== 'primary';
    this.legacyPrefersPrimary.set(peer, hintOnly ? 'capability-only' : 'primary');
  }

  override openLink(
    dst: string,
    payload: unknown,
    timeoutMs?: number,
    options?: OpenLinkOptions,
  ): Promise<LinkAcceptPayload> {
    options?.preSend?.();
    const route = this.routed(dst);
    const legacy = this.legacy;
    if (this.legacyRunning && legacy && !isScopedPeer(dst)
      && (route === this.legacy || this.legacyOptions?.probeForPeer?.(dst)
        || (this.legacyPrefersPrimary.get(dst) === 'capability-only' && !super.isLinkReady(dst) && this.legacyOptions?.useForPeer(dst)))) {
      return this.routedOpenings.run(dst, async (assertCurrent) => {
        const preSend = () => { assertCurrent(); options?.preSend?.(); };
        const moves = this.movesToPrimary.get(dst);
        const accepted = await legacy.openLink(dst, payload, timeoutMs, options).catch((error: unknown) => {
          if (!(error instanceof LinkClosedLocallyError) || error.dst !== dst || this.movesToPrimary.get(dst) === moves) throw error;
          return null;
        });
        preSend();
        if (!accepted && !this.legacyPrefersPrimary.has(dst)) {
          const reopened = await this.openLink(dst, payload, timeoutMs, options);
          assertCurrent();
          return reopened;
        }
        if (!accepted || this.legacyAcceptPrefersPrimary(accepted)) {
          if (accepted) {
            this.legacyRoutes.delete(dst); this.legacyOutboundPeers.delete(dst); this.notePrimaryPreference(dst, accepted);
            this.routePresence(dst);
            this.movesToPrimary.set(dst, (this.movesToPrimary.get(dst) ?? 0) + 1);
            legacy.closeLink(dst, 'user');
            preSend();
          }
          const primary = () => {
            preSend();
            return super.openLink(dst, payload, timeoutMs, options);
          };
          const opened = await (this.legacyOptions?.openOnPrimary
            ? this.legacyOptions.openOnPrimary(dst, payload, timeoutMs, primary, { ...options, preSend })
            : primary());
          assertCurrent();
          return opened;
        }
        this.legacyPrefersPrimary.delete(dst); this.legacyRoutes.add(dst); this.legacyOutboundPeers.add(dst);
        this.routePresence(dst);
        return accepted;
      });
    }
    return route?.openLink(dst, payload, timeoutMs, options) ?? super.openLink(dst, payload, timeoutMs, options);
  }

  override closeLink(dst: string, reason: LinkClosePayload['reason'], direction?: 'outbound' | 'inbound', requestId?: string): void {
    const ordinaryOutbound = direction !== 'inbound' && !isScopedPeer(dst);
    const opened = ordinaryOutbound && this.hasOutboundControl(dst);
    const openedOnLegacy = ordinaryOutbound && this.openedOnLegacy(dst);
    const openedOnPrimary = ordinaryOutbound && super.hasOutboundControl(dst);
    if (direction !== 'inbound') {
      this.routedOpenings.cancel(dst, reason);
      this.legacyOutboundPeers.delete(dst);
    }
    if (direction === 'inbound' && requestId) {
      const replyKey = dst + '\0' + requestId;
      if (this.legacyReplies.delete(replyKey) && this.legacy) {
        this.legacy.closeLink(dst, reason, direction);
        return;
      }
      if (this.primaryReplies.delete(replyKey)) {
        super.closeLink(dst, reason, direction);
        return;
      }
    }
    const connection = this.routed(dst);
    const closing = opened ? direction ?? 'outbound' : direction;
    if (connection) connection.closeLink(dst, reason, closing);
    else super.closeLink(dst, reason, closing);
    if (openedOnLegacy && connection !== this.legacy) this.legacy?.closeLink(dst, reason, closing);
    if (openedOnPrimary && connection) super.closeLink(dst, reason, closing);
  }

  private openedOnLegacy(dst: string): boolean {
    return this.legacyOutboundPeers.has(dst) || this.legacy?.hasOutboundControl(dst) === true;
  }

  override hasOutboundControl(dst: string): boolean {
    return this.routedOpenings.has(dst) || super.hasOutboundControl(dst) || this.openedOnLegacy(dst)
      || (this.routed(dst)?.hasOutboundControl(dst) ?? false);
  }

  override hasActiveOutboundLink(dst: string): boolean {
    return this.legacyOutboundPeers.has(dst)
      || super.hasActiveOutboundLink(dst)
      || (this.legacy?.hasActiveOutboundLink(dst) ?? false)
      || (this.routed(dst)?.hasActiveOutboundLink(dst) ?? false);
  }

  override invoke(
    dst: string,
    payload: InvokePayload,
    timeoutMs?: number,
    options?: Parameters<DeviceLinkClient['invoke']>[3],
  ): Promise<InvokeResultPayload> {
    return this.routed(dst)?.invoke(dst, payload, timeoutMs, options) ?? super.invoke(dst, payload, timeoutMs, options);
  }

  override sendInvokeResult(
    dst: string,
    requestId: string,
    payload: InvokeResultPayload,
    sendGuard?: OutboundSendGuard,
    allowClosedLegacyResponse?: boolean,
  ): void {
    const replyKey = dst + '\0' + requestId;
    const useLegacy = this.legacyReplies.has(replyKey);
    const usePrimary = !useLegacy && this.primaryReplies.has(replyKey);
    const connection = useLegacy ? this.legacy : usePrimary ? null : this.routed(dst);
    if (connection) connection.sendInvokeResult(dst, requestId, payload, sendGuard, allowClosedLegacyResponse);
    else super.sendInvokeResult(dst, requestId, payload, sendGuard, allowClosedLegacyResponse);
    if (useLegacy) this.legacyReplies.delete(replyKey);
    else if (usePrimary) this.primaryReplies.delete(replyKey);
  }

  override retireInboundPendingFrames(dst: string): number {
    let total = super.retireInboundPendingFrames(dst);
    const connection = this.routed(dst);
    if (connection && connection !== this) total += connection.retireInboundPendingFrames(dst);
    if (this.legacy && this.legacy !== connection) total += this.legacy.retireInboundPendingFrames(dst);
    return total;
  }

  override sendLinkAccept(dst: string, requestId: string, payload: LinkAcceptPayload): boolean {
    const replyKey = dst + '\0' + requestId;
    const useLegacy = this.legacyReplies.has(replyKey);
    const usePrimary = !useLegacy && this.primaryReplies.has(replyKey);
    const connection = useLegacy ? this.legacy : usePrimary ? null : this.routed(dst);
    const sent = connection ? connection.sendLinkAccept(dst, requestId, payload) : super.sendLinkAccept(dst, requestId, payload);
    if (sent) {
      if (useLegacy) this.legacyReplies.delete(replyKey);
      else if (usePrimary) this.primaryReplies.delete(replyKey);
    }
    return sent;
  }

  override sendPush(
    dst: string,
    channel: string,
    payload: unknown,
    ownerStamp?: PushOwnerStamp,
    sendGuard?: OutboundSendGuard,
    allowClosedLegacyResponse?: boolean,
  ): void {
    const connection = this.routed(dst);
    if (connection) connection.sendPush(dst, channel, payload, ownerStamp, sendGuard, allowClosedLegacyResponse);
    else super.sendPush(dst, channel, payload, ownerStamp, sendGuard, allowClosedLegacyResponse);
  }

  override scrubUnauthorizedPending(): void {
    super.scrubUnauthorizedPending();
    this.crossAccount?.scrubUnauthorizedPending();
    this.legacy?.scrubUnauthorizedPending();
  }

  override retireSupersededInboundPeer(dst: string): void {
    super.retireSupersededInboundPeer(dst);
    this.crossAccount?.retireSupersededInboundPeer(dst);
    this.legacy?.retireSupersededInboundPeer(dst);
    for (const connection of this.extraScopedConnections()) connection.retireSupersededInboundPeer(dst);
  }
}
