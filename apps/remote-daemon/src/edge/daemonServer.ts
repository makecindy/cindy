import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DeviceLinkError, isScopedPeer, REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, REMOTE_INVOKE_ALLOWLIST,
  resolveRemoteInvokeTimeoutMs, type DesktopVideoIceConfig, type DeviceLinkErrorCode, type LinkClosePayload,
  type PresenceSnapshot,
  type PushOwnerStamp,
} from '@cindy/device-link';
import { authenticateClient, BRIDGE_AUTH_MAX_BYTES, type DaemonApiResponse } from '../bridgeAuth.js';
import {
  isSupportedBridgeProtocol,
  REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
  REMOTE_DAEMON_LOAD_VIDEO_ICE,
  REMOTE_DAEMON_SUPPORTED_PROTOCOL_VERSIONS,
  REMOTE_DAEMON_UPSTREAM_SUPERSEDED,
  REMOTE_DAEMON_VERSION,
  type DaemonEndpointRecord,
  type DaemonInboundLinkSnapshot,
  type DaemonStatusSnapshot,
  type DaemonToUpstreamMessage,
  type DeviceLinkTransportMode,
  type RemoteDaemonEdgeConfig,
  type RemoteDaemonEdgeRevokeReason,
  type RemoteDaemonEdgeState,
  type RemoteDaemonSettings,
  type StageUpgradeRequest,
  type UpstreamToDaemonMessage,
} from '../protocol.js';
import { releaseVersionOf } from '../paths.js';
import type { RemoteDaemonEdgeManager, RevokeReceipt } from './edgeManager.js';
import type { RemoteCredentialProvider } from '../credentials/credentialProvider.js';
import { VersionedDaemonStore } from '../upgrade/versionedStore.js';
import {
  RemoteDaemonUpgradeController,
  DEFAULT_DISCONNECT_GRACE_MS,
} from '../upgrade/upgradeController.js';
import { RemoteDesktopService, type PlatformDesktopAdapter } from '../remoteDesktopService.js';
import type { NativeMediaClient } from '../media/nativeMediaClient.js';

const DENY_REMOTE_SETTINGS: RemoteDaemonSettings = {
  remoteControlEnabled: false,
  remoteDesktopEnabled: false,
  revokedControllers: [],
};

export interface RemoteDaemonServerOptions {
  rootDir: string;
  version?: string;
  port?: number;
  host?: string;
  adapter: PlatformDesktopAdapter;
  credentialProvider?: RemoteCredentialProvider;
  initialSettings?: RemoteDaemonSettings;
  mediaBinaryPath?: string;
  mediaClient?: NativeMediaClient;
  disconnectGraceMs?: number;
  upstreamUpgradeGraceMs?: number;
  upgradePollIntervalMs?: number;
  onRequestRestart?: (targetVersion: string, activeDir: string) => Promise<void> | void;
  onPushToRemote?: (targetDeviceId: string, channel: string, payload: unknown, ownerStamp?: PushOwnerStamp) => void;
  onSettingsChanged?: (settings: RemoteDaemonSettings) => void;
  now?: () => number;
}

interface AttachedUpstream {
  revokeScope: string;
  revision: number;
  revoked?: Promise<RevokeReceipt>;
  ws: WebSocket;
  kind: 'desktop' | 'host';
  appVersion: string;
  pid: number;
  protocolVersion: number;
  desktopVideoIce: boolean;
  desktopSession?: string;
  capabilities: string[];
}

function sanitizeUpstreamCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128 || out.includes(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= 32) break;
  }
  return out;
}

interface PendingUpstreamInvoke {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_UPSTREAM_INVOKE_TIMEOUT_MS = 30_000;
export const UPSTREAM_UPGRADE_GRACE_MS = 3 * 60_000;

class HttpBodyError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 256 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new HttpBodyError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpBodyError(400, 'INVALID_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpBodyError(400, 'INVALID_JSON_BODY');
  }
  return parsed as Record<string, unknown>;
}

export class RemoteDaemonServer {
  readonly version: string;
  readonly instanceId: string;
  readonly store: VersionedDaemonStore;
  readonly remoteDesktop: RemoteDesktopService;
  readonly upgradeController: RemoteDaemonUpgradeController;

  private readonly host: string;
  private readonly requestedPort: number;
  private readonly upstreamUpgradeGraceMs: number;
  private readonly now: () => number;
  private readonly onPushToRemote?: (
    targetDeviceId: string,
    channel: string,
    payload: unknown,
    ownerStamp?: PushOwnerStamp,
  ) => void;
  private readonly onSettingsChanged?: (settings: RemoteDaemonSettings) => void;
  private readonly startedAt: number;
  private boundPort: number | null = null;

  private settings: RemoteDaemonSettings | null;
  private apiToken = '';
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private endpoint: DaemonEndpointRecord | null = null;
  private upstream: AttachedUpstream | null = null;
  private upstreamUpgrading = false;
  private upstreamUpgradingSince: number | null = null;
  private upstreamUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
  private upstreamDetachedAt: number | null = null;
  private closed = false;
  private deviceLinkConnected = false;
  private deviceLinkTransport: DeviceLinkTransportMode = 'disconnected';
  private edgeAuthMode: RemoteDaemonEdgeConfig['mode'] | null = null;
  private edgeIssue: string | null = null;
  private edgeManager: RemoteDaemonEdgeManager | null = null;
  private selfDeviceId: string | null = null;
  private activeMediaTransfers = 0;
  private inFlightCriticalOps = 0;
  private readonly inFlightUpstreamInvokes = new Map<string, PendingUpstreamInvoke | null>();
  private readonly pendingOutboundPreSendChecks = new Map<
    string,
    {
      ws: WebSocket;
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: RemoteDaemonServerOptions) {
    this.version = options.version ?? REMOTE_DAEMON_VERSION;
    this.instanceId = crypto.randomUUID();
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.upstreamUpgradeGraceMs = options.upstreamUpgradeGraceMs ?? UPSTREAM_UPGRADE_GRACE_MS;
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.onPushToRemote = options.onPushToRemote;
    this.onSettingsChanged = options.onSettingsChanged;

    if (!['127.0.0.1', 'localhost', '::1'].includes(this.host)) {
      throw new Error(`REMOTE_DAEMON_NON_LOOPBACK_FORBIDDEN: ${this.host}`);
    }

    const settings = options.initialSettings;
    this.settings = settings ? { ...settings, revokedControllers: [...settings.revokedControllers] } : null;

    this.store = new VersionedDaemonStore(options.rootDir);

    this.remoteDesktop = new RemoteDesktopService({
      adapter: options.adapter,
      directFiles: peer => this.edgeManager?.edge?.hasDirectDesktopFilePath(peer) === true,
      loadDesktopVideoIce: (peerDeviceId) => this.loadDesktopVideoIce(peerDeviceId),
      credentialProvider: options.credentialProvider,
      getSettings: () => this.settings ?? DENY_REMOTE_SETTINGS,
      mediaBinaryPath: options.mediaBinaryPath,
      mediaClient: options.mediaClient,
      now: this.now,
      onActivityChanged: (active) => {
        this.sendToUpstream({ type: 'remote-desktop-changed', active });
        this.upgradeController.notifyActivityChanged();
      },
    });

    this.upgradeController = new RemoteDaemonUpgradeController({
      runningVersion: this.version,
      store: this.store,
      disconnectGraceMs: options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS,
      pollIntervalMs: options.upgradePollIntervalMs,
      now: this.now,
      probes: {
        hasActiveRemoteDesktop: () => this.remoteDesktop.hasActiveSession(),
        hasActiveMediaOrFileTransfers: () => this.activeMediaTransfers > 0,
        isAwayPrivacyCoverActive: () => this.remoteDesktop.isAwayPrivacyCoverActive(),
        hasInFlightCriticalRemoteOps: () =>
          this.inFlightCriticalOps > 0 || this.inFlightUpstreamInvokes.size > 0 ||
          this.remoteDesktop.hasActiveCredentialSession(),
      },
      requestRestart: async (targetVersion, activeDir) => {
        await options.onRequestRestart?.(targetVersion, activeDir);
      },
      onStateChange: (upgrade) => {
        this.sendToUpstream({ type: 'upgrade-state-changed', upgrade });
      },
    });
  }

  get token(): string {
    return this.apiToken;
  }

  get endpointRecord(): DaemonEndpointRecord | null {
    return this.endpoint;
  }

  attachEdgeManager(manager: RemoteDaemonEdgeManager): void {
    this.edgeManager = manager;
  }

  getEdgeState(): RemoteDaemonEdgeState {
    return {
      connected: this.deviceLinkConnected,
      transport: this.deviceLinkTransport,
      selfDeviceId: this.selfDeviceId,
      mode: this.edgeAuthMode,
      issue: this.edgeIssue,
    };
  }

  private emitEdgeState(): void {
    this.sendToUpstream({ type: 'edge-state-changed', edge: this.getEdgeState() });
  }

  private clearUpstreamUpgradeTimer(): void {
    if (this.upstreamUpgradeTimer !== null) {
      clearTimeout(this.upstreamUpgradeTimer);
      this.upstreamUpgradeTimer = null;
    }
  }

  private clearUpstreamUpgrading(options?: { reconcileIfDetached?: boolean; emitState?: boolean }): void {
    const wasUpgrading = this.upstreamUpgrading;
    this.upstreamUpgrading = false;
    this.upstreamUpgradingSince = null;
    this.clearUpstreamUpgradeTimer();
    if (!wasUpgrading) return;
    if (options?.reconcileIfDetached && !this.upstream) {
      this.edgeManager?.reconcileUpstreamCapabilities([]);
    }
    if (options?.emitState) {
      this.emitEdgeState();
    }
  }

  private expireUpstreamUpgradingIfElapsed(): boolean {
    if (!this.upstreamUpgrading) return false;
    const anchor = this.upstreamDetachedAt ?? this.upstreamUpgradingSince;
    if (anchor === null || this.now() - anchor < this.upstreamUpgradeGraceMs) return false;
    this.clearUpstreamUpgrading({ reconcileIfDetached: true, emitState: true });
    return true;
  }

  private armUpstreamUpgradeTimer(minDelayMs = 0): void {
    this.clearUpstreamUpgradeTimer();
    if (this.closed || !this.upstreamUpgrading) return;
    const anchor = this.upstreamDetachedAt ?? this.upstreamUpgradingSince ?? this.now();
    const remaining = Math.max(minDelayMs, this.upstreamUpgradeGraceMs - Math.max(0, this.now() - anchor));
    this.upstreamUpgradeTimer = setTimeout(() => {
      this.upstreamUpgradeTimer = null;
      if (this.closed) return;
      if (!this.expireUpstreamUpgradingIfElapsed() && this.upstreamUpgrading) {
        this.armUpstreamUpgradeTimer(50);
      }
    }, remaining);
    this.upstreamUpgradeTimer.unref?.();
  }

  getUpstreamCapabilities(): string[] {
    this.expireUpstreamUpgradingIfElapsed();
    if (!this.upstream || this.upstreamUpgrading || this.upstream.ws.readyState !== this.upstream.ws.OPEN) {
      return [];
    }
    return [...this.upstream.capabilities];
  }

  emitInboundLinkAccepted(link: DaemonInboundLinkSnapshot): void {
    this.sendToUpstream({ type: 'inbound-link-accepted', link });
  }

  emitInboundLinkClosed(
    srcDeviceId: string,
    connectionEpoch: number,
    linkGeneration: number,
    reason: string,
  ): void {
    this.sendToUpstream({
      type: 'inbound-link-closed',
      srcDeviceId,
      connectionEpoch,
      linkGeneration,
      reason,
    });
  }

  emitPeerPresence(snapshot: PresenceSnapshot): void {
    this.sendToUpstream({ type: 'peer-presence', snapshot });
  }

  emitRemotePush(
    srcDeviceId: string,
    channel: string,
    payload: unknown,
    ownerStamp?: PushOwnerStamp,
    id?: string,
  ): void {
    this.sendToUpstream({
      type: 'remote-push', srcDeviceId, channel, payload,
      ...(ownerStamp ? { ownerStamp } : {}),
      ...(typeof id === 'string' && id ? { id } : {}),
    });
  }

  emitRemoteLinkClose(srcDeviceId: string, reason?: LinkClosePayload['reason']): void {
    this.sendToUpstream({
      type: 'remote-link-close',
      srcDeviceId,
      ...(reason ? { reason } : {}),
    });
  }

  setDeviceLinkState(
    connected: boolean,
    selfDeviceId: string | null = this.selfDeviceId,
    transport: DeviceLinkTransportMode = connected ? 'relay-ws' : 'disconnected',
  ): void {
    const nextTransport = connected ? transport : 'disconnected';
    const changed =
      this.deviceLinkConnected !== connected ||
      this.selfDeviceId !== selfDeviceId ||
      this.deviceLinkTransport !== nextTransport;
    this.deviceLinkConnected = connected;
    this.selfDeviceId = selfDeviceId;
    this.deviceLinkTransport = nextTransport;
    if (changed) this.emitEdgeState();
  }

  setEdgeAuthMode(mode: RemoteDaemonEdgeConfig['mode'] | null): void {
    if (this.edgeAuthMode === mode) return;
    this.edgeAuthMode = mode;
    this.emitEdgeState();
  }

  setEdgeIssue(issue: string | null): void {
    if (this.edgeIssue === issue) return;
    this.edgeIssue = issue;
    this.emitEdgeState();
  }

  setActiveMediaTransfers(count: number): void {
    this.activeMediaTransfers = Math.max(0, Math.floor(count));
    this.upgradeController.notifyActivityChanged();
  }

  getSettings(): RemoteDaemonSettings {
    const settings = this.settings ?? DENY_REMOTE_SETTINGS;
    return { ...settings, revokedControllers: [...settings.revokedControllers] };
  }

  hasAuthorizationSettings(): boolean {
    return this.settings !== null;
  }

  updateSettings(patch: Partial<RemoteDaemonSettings>): RemoteDaemonSettings {
    const control = typeof patch?.remoteControlEnabled === 'boolean' ? patch.remoteControlEnabled : undefined;
    const desktop = typeof patch?.remoteDesktopEnabled === 'boolean' ? patch.remoteDesktopEnabled : undefined;
    const revoked = Array.isArray(patch?.revokedControllers) &&
      patch.revokedControllers.every((id) => typeof id === 'string' && id.length > 0)
      ? patch.revokedControllers
      : undefined;
    if (!this.settings && (control === undefined || desktop === undefined || revoked === undefined)) {
      return this.getSettings();
    }
    const current = this.settings ?? DENY_REMOTE_SETTINGS;
    this.settings = {
      remoteControlEnabled: control ?? current.remoteControlEnabled,
      remoteDesktopEnabled: desktop ?? current.remoteDesktopEnabled,
      revokedControllers: revoked ? [...revoked] : current.revokedControllers,
    };
    this.remoteDesktop.controller.tick();
    const updated = this.getSettings();
    this.edgeManager?.handleSettingsChanged(updated);
    this.onSettingsChanged?.(updated);
    return updated;
  }

  getStatus(): DaemonStatusSnapshot {
    this.expireUpstreamUpgradingIfElapsed();
    return {
      protocolVersion: REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
      supportedProtocolVersions: REMOTE_DAEMON_SUPPORTED_PROTOCOL_VERSIONS,
      daemonVersion: this.version,
      instanceId: this.instanceId,
      pid: process.pid,
      uptimeMs: Math.max(0, this.now() - this.startedAt),
      deviceLinkConnected: this.deviceLinkConnected,
      deviceLinkTransport: this.deviceLinkTransport,
      edgeAuthMode: this.edgeAuthMode,
      edgeIssue: this.edgeIssue,
      selfDeviceId: this.selfDeviceId,
      activeRemoteDesktop: this.remoteDesktop.getActiveSummary(),
      upstream: {
        attached: this.upstream !== null,
        kind: this.upstream?.kind ?? null,
        appVersion: this.upstream?.appVersion ?? null,
        upgrading: this.upstreamUpgrading,
        detachedAt: this.upstreamDetachedAt,
      },
      upgrade: this.upgradeController.getSnapshot(),
    };
  }

  async routeInboundInvoke(
    srcDeviceId: string,
    channel: string,
    args: unknown[],
  ): Promise<unknown> {
    if (channel === REMOTE_DESKTOP_CHANNEL) {
      if (!srcDeviceId || isScopedPeer(srcDeviceId)) throw new Error('DESKTOP_UNAVAILABLE');
      const request = args[0] as { op?: unknown; kind?: unknown } | null | undefined;
      const startsCriticalOperation = request?.op === 'start' ||
        (request?.op === 'credential' && request.kind !== 'status');
      if (!startsCriticalOperation) return this.remoteDesktop.handleRequest(srcDeviceId, request);
      if (this.upgradeController.isApplying) throw new Error('DESKTOP_BUSY');
      this.inFlightCriticalOps += 1;
      try {
        return await this.remoteDesktop.handleRequest(srcDeviceId, request);
      } finally {
        this.inFlightCriticalOps -= 1;
        this.upgradeController.notifyActivityChanged();
      }
    }
    if (!REMOTE_INVOKE_ALLOWLIST.has(channel)) {
      throw new Error(`REMOTE_INVOKE_CHANNEL_FORBIDDEN: ${channel}`);
    }
    if (this.upgradeController.isApplying) throw new Error('CINDY_DAEMON_UPGRADING');

    const timeoutMs = Math.max(
      resolveRemoteInvokeTimeoutMs(channel, args, 'desktop') ?? DEFAULT_UPSTREAM_INVOKE_TIMEOUT_MS,
      resolveRemoteInvokeTimeoutMs(channel, args, 'mobile') ?? DEFAULT_UPSTREAM_INVOKE_TIMEOUT_MS,
    );
    return this.invokeUpstream(srcDeviceId, channel, args, timeoutMs);
  }

  private async loadDesktopVideoIce(peerDeviceId: string): Promise<DesktopVideoIceConfig> {
    this.expireUpstreamUpgradingIfElapsed();
    const independent = () => this.edgeManager?.loadDesktopVideoIce(peerDeviceId) ?? { kind: 'stun' as const };
    if (!this.upstream?.desktopVideoIce || this.upstreamUpgrading) return independent();
    const config = await this.invokeUpstream(peerDeviceId, REMOTE_DAEMON_LOAD_VIDEO_ICE, [],
      REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS).catch(() => null);
    return (config as DesktopVideoIceConfig | null) ?? independent();
  }

  private invokeUpstream(srcDeviceId: string, channel: string, args: unknown[], timeoutMs: number): Promise<unknown> {
    this.expireUpstreamUpgradingIfElapsed();
    const upstream = this.upstream;
    if (!upstream || upstream.ws.readyState !== upstream.ws.OPEN) {
      throw new Error(
        this.upstreamUpgrading ? 'CINDY_APP_UPGRADING' : 'CINDY_UPSTREAM_DISCONNECTED',
      );
    }

    const id = crypto.randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = this.inFlightUpstreamInvokes.get(id);
        if (!waiter) return;
        if (channel === REMOTE_DAEMON_LOAD_VIDEO_ICE) this.finishUpstreamInvoke(id);
        else this.inFlightUpstreamInvokes.set(id, null);
        waiter.reject(new Error('UPSTREAM_INVOKE_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();

      this.inFlightUpstreamInvokes.set(id, { resolve, reject, timer });
      try {
        const message: DaemonToUpstreamMessage = {
          type: 'invoke',
          id,
          srcDeviceId,
          channel,
          args,
        };
        upstream.ws.send(JSON.stringify(message), (error) => {
          if (error) this.finishUpstreamInvoke(id)?.reject(error);
        });
      } catch (err) {
        this.finishUpstreamInvoke(id)?.reject(err instanceof Error ? err : new Error(String(err)));
      }
      if (this.inFlightUpstreamInvokes.size === 1) this.upgradeController.notifyActivityChanged();
    });
  }

  async start({ requireMedia = false } = {}): Promise<DaemonEndpointRecord> {
    await this.store.ensureLayout();
    if (requireMedia) await this.remoteDesktop.warmMedia();
    this.apiToken = crypto.randomBytes(32).toString('hex');
    await this.upgradeController.init();
    this.remoteDesktop.start();

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    const wss = new WebSocketServer({ noServer: true });

    const baseHost = this.host.includes(':') ? `[${this.host}]` : this.host;

    server.on('upgrade', (req, socket, head) => {
      try {
        const url = new URL(req.url ?? '/', `http://${baseHost}`);
        const tokenlessRequest = req.headers.authorization === undefined && this.isLoopbackRequestAllowed(req);
        if (url.pathname !== '/ws/upstream' || (!tokenlessRequest && !this.isAuthorizedRequest(req))) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (!tokenlessRequest) return this.handleUpstreamSocket(ws);
          const tcp = socket as Socket;
          const limit = tcp.bytesRead + BRIDGE_AUTH_MAX_BYTES;
          const limitUnauthenticated = () => {
            if (tcp.bytesRead > limit) ws.terminate();
          };
          socket.on('data', limitUnauthenticated);
          authenticateClient(ws, { token: this.apiToken, instanceId: this.instanceId }).then(() => {
            socket.off('data', limitUnauthenticated);
            this.handleUpstreamSocket(ws);
          }, () => {});
        });
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.httpServer = server;
    this.wss = wss;

    const addr = server.address() as AddressInfo;
    this.boundPort = addr.port;
    const activeVersion = await this.store.readActiveVersion();
    const record: DaemonEndpointRecord = {
      protocolVersion: REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
      daemonVersion: this.version,
      instanceId: this.instanceId,
      url: `http://${baseHost}:${addr.port}`,
      wsUrl: `ws://${baseHost}:${addr.port}/ws/upstream`,
      pid: process.pid,
      startedAt: this.startedAt,
      installRoot: this.store.paths.root,
      activeVersionDir: activeVersion
        ? path.join(this.store.paths.versionsDir, activeVersion)
        : null,
      platform: process.platform,
      mutualAuth: true,
    };
    this.endpoint = record;

    await writePrivateFile(this.store.paths.tokenFile, `${this.apiToken}\n`);
    await writePrivateFile(this.store.paths.endpointFile, `${JSON.stringify(record, null, 2)}\n`);

    await this.store.commitRunningVersion(this.version);
    return record;
  }

  private isLoopbackRequestAllowed(req: http.IncomingMessage): boolean {
    if (req.headers.origin !== undefined) return false;
    const rawHost = req.headers.host;
    if (typeof rawHost === 'string' && rawHost.length > 0) {
      let parsedHost: URL;
      try {
        parsedHost = new URL(`http://${rawHost}`);
      } catch {
        return false;
      }
      const hostname = parsedHost.hostname.toLowerCase();
      if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]' && hostname !== '::1') {
        return false;
      }
      if (
        this.boundPort !== null &&
        parsedHost.port &&
        Number.parseInt(parsedHost.port, 10) !== this.boundPort
      ) {
        return false;
      }
    }
    return true;
  }

  private isAuthorizedRequest(req: http.IncomingMessage): boolean {
    if (!this.isLoopbackRequestAllowed(req)) return false;
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    const providedBuf = Buffer.from(auth.slice(7).trim(), 'utf8');
    const tokenBuf = Buffer.from(this.apiToken, 'utf8');
    if (providedBuf.length !== tokenBuf.length || tokenBuf.length === 0) return false;
    if (!crypto.timingSafeEqual(providedBuf, tokenBuf)) return false;

    const expectedInstance = req.headers['x-cindy-daemon-instance'];
    if (typeof expectedInstance !== 'string' || expectedInstance !== this.instanceId) {
      return false;
    }
    return true;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    try {
      if (!this.isLoopbackRequestAllowed(req)) {
        sendJson(403, { error: 'FORBIDDEN_HOST_OR_ORIGIN' });
        return;
      }
      const baseHost = this.host.includes(':') ? `[${this.host}]` : this.host;
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${baseHost}`);
      } catch {
        sendJson(400, { error: 'INVALID_URL' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(200, {
          ok: true,
          daemonVersion: this.version,
          protocolVersion: REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
        });
        return;
      }

      if (!this.isAuthorizedRequest(req)) {
        sendJson(401, { error: 'UNAUTHORIZED' });
        return;
      }

      const maxBytes = url.pathname === '/api/remote-desktop/stop-lease' ? 1024 : undefined;
      const body = req.method === 'POST' ? await readJsonBody(req, maxBytes) : {};
      const result = await this.handleApiRequest(req.method ?? 'GET', url.pathname, url.pathname === '/api/edge/config'
        ? {
            config: body,
            scope: req.headers['x-cindy-revoke-scope'],
            revision: Number(req.headers['x-cindy-edge-revision']),
          }
        : body);
      sendJson(result.status, result.body);
    } catch (err) {
      if (err instanceof HttpBodyError) {
        sendJson(err.status, { error: err.message });
        return;
      }
      sendJson(500, {
        error: err instanceof Error ? err.message : 'INTERNAL_ERROR',
      });
    }
  }

  private async handleApiRequest(
    method: string,
    pathname: string,
    input: Record<string, unknown>,
  ): Promise<DaemonApiResponse> {
    try {
      if (method === 'GET' && pathname === '/api/status') {
        return { status: 200, body: this.getStatus() };
      }

      if (method === 'GET' && pathname === '/api/settings') {
        return { status: 200, body: this.getSettings() };
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = input as Partial<RemoteDaemonSettings>;
        return { status: 200, body: this.updateSettings(body) };
      }

      if (method === 'GET' && pathname === '/api/upgrade/status') {
        return { status: 200, body: this.upgradeController.getSnapshot() };
      }

      if (method === 'POST' && pathname === '/api/upgrade/stage') {
        const body = input as Partial<StageUpgradeRequest>;
        if (
          typeof body.version !== 'string' ||
          typeof body.sourceDir !== 'string' ||
          typeof body.sha256 !== 'string'
        ) {
          return { status: 400, body: { error: 'INVALID_STAGE_REQUEST' } };
        }
        const snapshot = await this.upgradeController.stageUpgrade({
          version: body.version,
          sourceDir: body.sourceDir,
          sha256: body.sha256,
          allowSameOrOlder: body.allowSameOrOlder === true,
        });
        return { status: 200, body: snapshot };
      }

      if (method === 'GET' && pathname === '/api/remote-desktop/permissions') {
        const access = await this.remoteDesktop.permissions();
        return { status: 200, body: process.platform === 'darwin' && process.env.CINDY_REMOTE_DAEMON_MAC_SUPERVISOR === '1'
          ? { ...access, macSupervisor: true } : access };
      }

      if (method === 'POST' && pathname === '/api/remote-desktop/prepare-mac-standby') {
        const { session, supervisorPid } = input;
        if (process.platform !== 'darwin' || this.upstream?.kind !== 'desktop' || !this.upstream.desktopSession ||
            this.upstream.appVersion !== releaseVersionOf(this.version) || session !== this.upstream.desktopSession || supervisorPid !== process.ppid) {
          return { status: 403, body: { error: 'DESKTOP_UNAVAILABLE' } };
        }
        const settings = this.getSettings();
        this.expireUpstreamUpgradingIfElapsed();
        const ready = !this.upstreamUpgrading && settings.remoteDesktopEnabled && settings.remoteControlEnabled &&
          this.upgradeController.reserveIdleRestart();
        return { status: 200, body: { ready } };
      }

      if (method === 'GET' && pathname === '/api/remote-desktop/video-stats') {
        const lease = this.remoteDesktop.getActiveSummary()?.lease;
        const sample = lease ? await this.remoteDesktop.media.videoStats(lease) : null;
        return { status: 200, body: lease && this.remoteDesktop.getActiveSummary()?.lease === lease ? sample : null };
      }

      if (method === 'POST' && pathname === '/api/remote-desktop/request') {
        const { session, peer, request } = input;
        const upstream = this.upstream;
        if (!upstream?.desktopSession || session !== upstream.desktopSession || typeof peer !== 'string' || !peer) {
          return { status: 403, body: { error: 'DESKTOP_UNAVAILABLE' } };
        }
        const result = await this.routeInboundInvoke(peer, REMOTE_DESKTOP_CHANNEL, [request]);
        return upstream !== this.upstream
          ? { status: 409, body: { error: 'DESKTOP_UNAVAILABLE' } }
          : { status: 200, body: { result } };
      }

      if (method === 'POST' && pathname === '/api/remote-desktop/stop') {
        this.remoteDesktop.stop(undefined, undefined, 'user-stop');
        return { status: 200, body: { ok: true, active: this.remoteDesktop.getActiveSummary() } };
      }

      if (method === 'POST' && pathname === '/api/remote-desktop/stop-lease') {
        const { lease } = input;
        if (typeof lease !== 'string' || !lease) {
          return { status: 400, body: { error: 'INVALID_DESKTOP_LEASE' } };
        }
        return { status: 200, body: { stopped: this.remoteDesktop.stopLeaseByUser(lease) } };
      }

      if (method === 'POST' && pathname === '/api/edge/config') {
        if (!this.edgeManager) {
          return { status: 503, body: { error: 'EDGE_MANAGER_UNAVAILABLE' } };
        }
        const body = input.config as RemoteDaemonEdgeConfig;
        const upstream = this.upstream;
        if (!upstream || input.scope !== upstream.revokeScope ||
            typeof input.revision !== 'number' || !this.advanceRevision(upstream, input.revision)) {
          return { status: 409, body: { error: 'STALE_CONNECTION' } };
        }
        try {
          await this.edgeManager.applyConfig(body);
          return { status: 200, body: { ok: true, edge: this.getEdgeState() } };
        } catch (err) {
          return { status: 400, body: { error: err instanceof Error ? err.message : 'INVALID_EDGE_CONFIG' } };
        }
      }

      if (method === 'POST' && (pathname === '/api/edge/revoke' || pathname === '/api/edge/reconcile')) {
        if (!this.edgeManager) {
          return { status: 503, body: { error: 'EDGE_MANAGER_UNAVAILABLE' } };
        }
        const body = input as { reason?: unknown; scope?: string; revision?: number; requestId?: unknown };
        const upstream = this.upstream;
        const { scope, revision } = body;
        if (!upstream || upstream.revokeScope !== scope || upstream.ws.readyState !== upstream.ws.OPEN ||
            typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < upstream.revision) {
          return { status: 409, body: { error: 'STALE_CONNECTION' } };
        }
        if (pathname === '/api/edge/reconcile') {
          const id = body.requestId;
          if (revision !== upstream.revision || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
            return { status: 409, body: { error: 'STALE_CONNECTION' } };
          }
          const receipt = await this.edgeManager.reconcileRequest(id);
          if (this.upstream !== upstream || upstream.revision !== revision || upstream.ws.readyState !== upstream.ws.OPEN) {
            return { status: 409, body: { error: 'STALE_CONNECTION' } };
          }
          return { status: 200, body: { scope, revision, requestId: id, receipt } };
        }
        const reason =
          body.reason === 'logout' ||
          body.reason === 'account-switch' ||
          body.reason === 'device-removed' ||
          body.reason === 'disabled' ||
          body.reason === 'user'
            ? (body.reason as RemoteDaemonEdgeRevokeReason)
            : 'user';
        if (revision > upstream.revision) this.advanceRevision(upstream, revision);
        const flight = upstream.revoked ??= this.edgeManager.revoke(reason, scope, revision);
        const receipt = await flight;
        if (this.upstream !== upstream || upstream.revision !== revision || upstream.ws.readyState !== upstream.ws.OPEN) {
          return { status: 409, body: { error: 'STALE_CONNECTION' } };
        }
        if (receipt.status !== 'confirmed' && upstream.revoked === flight) upstream.revoked = undefined;
        return { status: 200, body: { ok: receipt.status === 'confirmed', edge: this.getEdgeState(), scope, revision, receipt } };
      }

      return { status: 404, body: { error: 'NOT_FOUND' } };
    } catch (err) {
      return { status: 500, body: { error: err instanceof Error ? err.message : 'INTERNAL_ERROR' } };
    }
  }

  private finishUpstreamInvoke(id: string): PendingUpstreamInvoke | undefined {
    const waiter = this.inFlightUpstreamInvokes.get(id);
    if (!this.inFlightUpstreamInvokes.delete(id)) return undefined;
    if (waiter) clearTimeout(waiter.timer);
    if (this.inFlightUpstreamInvokes.size === 0) this.upgradeController.notifyActivityChanged();
    return waiter ?? undefined;
  }

  private rejectPendingUpstreamInvokes(reason: string): void {
    for (const id of this.inFlightUpstreamInvokes.keys()) {
      this.finishUpstreamInvoke(id)?.reject(new Error(reason));
    }
  }

  private advanceRevision(upstream: AttachedUpstream, revision: number): boolean {
    if (upstream.ws.readyState !== upstream.ws.OPEN || !Number.isSafeInteger(revision) || revision <= upstream.revision) return false;
    upstream.revision = revision;
    upstream.revoked = undefined;
    return true;
  }

  private handleUpstreamSocket(ws: WebSocket): void {
    let attached = false;

    ws.on('error', () => {
    });

    ws.on('message', (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        ws.close(1003, 'invalid-json');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        ws.close(1003, 'invalid-message');
        return;
      }
      const msg = parsed as UpstreamToDaemonMessage;

      if (msg.type === 'hello') {
        if (attached) return;
        if (!isSupportedBridgeProtocol(msg.protocolVersion)) {
          ws.close(4002, 'unsupported-protocol-version');
          return;
        }
        const hadLiveUpstream = this.upstream !== null && this.upstream.ws !== ws;
        const resetNonDesktopInboundLinks =
          this.upstreamUpgrading || (!hadLiveUpstream && this.upstreamDetachedAt !== null);
        if (this.upstream && this.upstream.ws !== ws) {
          this.rejectPendingUpstreamInvokes('CINDY_UPSTREAM_SUPERSEDED');
          this.upstream.ws.close(4001, REMOTE_DAEMON_UPSTREAM_SUPERSEDED);
        }
        const capabilities = sanitizeUpstreamCapabilities(msg.capabilities);
        const desktopSession = msg.kind === 'desktop' && msg.desktopStandby === true ? crypto.randomUUID() : undefined;
        this.edgeManager?.setStandby(Boolean(desktopSession));
        this.upstream = {
          desktopSession,
          ws,
          revokeScope: crypto.randomUUID(),
          revision: 0,
          kind: msg.kind,
          appVersion: msg.appVersion,
          pid: msg.pid,
          protocolVersion: msg.protocolVersion,
          desktopVideoIce: msg.desktopVideoIce === true,
          capabilities,
        };
        this.clearUpstreamUpgrading();
        this.upstreamDetachedAt = null;
        attached = true;
        this.edgeManager?.reconcileUpstreamCapabilities(
          capabilities,
          resetNonDesktopInboundLinks ? { resetNonDesktopInboundLinks: true } : undefined,
        );
        const edge = this.edgeManager?.edge;
        this.sendToUpstream({
          type: 'welcome',
          desktopSession,
          revokeScope: this.upstream.revokeScope,
          durableRevocation: true,
          protocolVersion: REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
          daemonVersion: this.version,
          instanceId: this.instanceId,
          activeRemoteDesktop: this.remoteDesktop.getActiveSummary(),
          upgrade: this.upgradeController.getSnapshot(),
          outboundPreSendCheck: true,
          ...(edge
            ? {
                connectionEpoch: edge.getConnectionEpoch(),
                inboundLinks: edge.getInboundLinks(),
                presenceSnapshots: edge.getPresenceSnapshots(),
              }
            : {}),
        });
        this.emitEdgeState();
        return;
      }

      if (msg.type === 'api-request') {
        const input = msg.body && typeof msg.body === 'object' && !Array.isArray(msg.body) ? msg.body : {};
        void this.handleApiRequest(msg.method, msg.path, input).then((response) => {
          if (ws.readyState !== ws.OPEN) return;
          const reply: DaemonToUpstreamMessage = { type: 'api-response', id: msg.id, ...response };
          ws.send(JSON.stringify(reply));
        });
        return;
      }

      if (!attached || this.upstream?.ws !== ws) {
        return;
      }

      if (msg.type === 'ping') {
        this.sendToUpstream({ type: 'pong', id: msg.id });
        return;
      }

      if (msg.type === 'settings-sync') {
        this.updateSettings(msg.settings);
        return;
      }

      if (msg.type === 'edge-config-sync') {
        const revision = 'revision' in msg ? Number(msg.revision) : this.upstream.revision + 1;
        if (!this.advanceRevision(this.upstream, revision)) return;
        if (this.edgeManager) {
          void this.edgeManager.applyConfig(msg.config).catch((err) => {
            this.setEdgeIssue(err instanceof Error ? err.message : 'INVALID_EDGE_CONFIG');
          });
        }
        return;
      }

      if (msg.type === 'edge-revoke') {
        if (this.edgeManager) {
          void this.edgeManager.revoke(msg.reason);
        } else {
          this.remoteDesktop.stop(undefined, undefined, 'host-stop');
        }
        return;
      }

      if (msg.type === 'network-changed') {
        this.edgeManager?.notifyNetworkChanged();
        return;
      }

      if (msg.type === 'prepare-app-upgrade') {
        if (this.closed) return;
        this.upstreamUpgrading = true;
        this.upstreamUpgradingSince = this.now();
        this.armUpstreamUpgradeTimer();
        return;
      }

      if (msg.type === 'push') {
        const guard =
          typeof msg.connectionEpoch === 'number' &&
          Number.isInteger(msg.connectionEpoch) &&
          typeof msg.linkGeneration === 'number' &&
          Number.isInteger(msg.linkGeneration)
            ? { connectionEpoch: msg.connectionEpoch, linkGeneration: msg.linkGeneration }
            : undefined;
        try {
          if (this.onPushToRemote) {
            this.onPushToRemote(msg.targetDeviceId, msg.channel, msg.payload, msg.ownerStamp);
          } else {
            this.edgeManager?.sendPush(msg.targetDeviceId, msg.channel, msg.payload, guard, msg.ownerStamp);
          }
        } catch (error) {
          console.warn('[cindy-remote-daemon] push delivery failed', error instanceof Error ? error.message : error);
        }
        return;
      }

      if (msg.type === 'notify') {
        try {
          this.edgeManager?.sendNotify(msg.payload);
        } catch (error) {
          console.warn('[cindy-remote-daemon] notification delivery failed', error instanceof Error ? error.message : error);
        }
        return;
      }

      if (msg.type === 'outbound-open-link') {
        const callerWs = ws;
        const edge = this.edgeManager?.edge;
        const sendReply = (reply: Extract<DaemonToUpstreamMessage, { type: 'outbound-open-link-result' }>) => {
          if (this.upstream?.ws === callerWs && callerWs.readyState === callerWs.OPEN) {
            callerWs.send(JSON.stringify(reply));
          }
        };
        if (!edge) {
          sendReply({
            type: 'outbound-open-link-result',
            id: msg.id,
            ok: false,
            errorCode: 'NOT_CONNECTED',
            error: 'Remote daemon edge is not connected',
          });
          return;
        }
        const outboundPreSendOptions = msg.requirePreSend
          ? this.createOutboundPreSendOptions(callerWs, msg.id)
          : undefined;
        void edge
          .openOutboundLink(msg.targetDeviceId, msg.payload, msg.timeoutMs, outboundPreSendOptions)
          .then((result) => {
            sendReply({ type: 'outbound-open-link-result', id: msg.id, ok: true, result });
          })
          .catch((err) => {
            sendReply({
              type: 'outbound-open-link-result',
              id: msg.id,
              ok: false,
              ...(err instanceof DeviceLinkError ? { errorCode: err.code } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.type === 'outbound-invoke') {
        const callerWs = ws;
        const edge = this.edgeManager?.edge;
        let requestWritten = false;
        const sendReply = (reply: Extract<DaemonToUpstreamMessage, { type: 'outbound-invoke-result' }>) => {
          if (this.upstream?.ws === callerWs && callerWs.readyState === callerWs.OPEN) {
            callerWs.send(JSON.stringify({ ...reply, ...(msg.trackRequestWritten ? { requestWritten } : {}) }));
          }
        };
        if (!edge) {
          sendReply({
            type: 'outbound-invoke-result',
            id: msg.id,
            ok: false,
            errorCode: 'NOT_CONNECTED',
            error: 'Remote daemon edge is not connected',
          });
          return;
        }
        const outboundPreSendOptions = msg.requirePreSend
          ? this.createOutboundPreSendOptions(callerWs, msg.id)
          : undefined;
        void edge
          .invokeOutbound(msg.targetDeviceId, msg.payload, msg.timeoutMs, {
            ...outboundPreSendOptions,
            ...(msg.trackRequestWritten ? { onRequestWritten: () => {
              if (requestWritten) return;
              requestWritten = true;
              if (this.upstream?.ws === callerWs && callerWs.readyState === callerWs.OPEN) {
                callerWs.send(JSON.stringify({ type: 'outbound-request-written', id: msg.id }));
              }
            } } : {}),
          })
          .then((result) => {
            sendReply({ type: 'outbound-invoke-result', id: msg.id, ok: true, result });
          })
          .catch((err) => {
            sendReply({
              type: 'outbound-invoke-result',
              id: msg.id,
              ok: false,
              ...(err instanceof DeviceLinkError ? { errorCode: err.code } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.type === 'outbound-pre-send-check-result') {
        const pending = this.pendingOutboundPreSendChecks.get(msg.checkId);
        if (!pending || pending.ws !== ws) return;
        this.pendingOutboundPreSendChecks.delete(msg.checkId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve();
        } else if (typeof msg.errorCode === 'string' && msg.errorCode) {
          pending.reject(
            new DeviceLinkError(
              msg.errorCode as DeviceLinkErrorCode,
              msg.error || 'OUTBOUND_PRE_SEND_REJECTED',
            ),
          );
        } else {
          pending.reject(new Error(msg.error || 'OUTBOUND_PRE_SEND_REJECTED'));
        }
        return;
      }

      if (msg.type === 'outbound-close-link') {
        this.edgeManager?.edge?.closeOutboundLink(msg.targetDeviceId, msg.reason);
        return;
      }

      if (msg.type === 'invoke-result') {
        const waiter = this.finishUpstreamInvoke(msg.id);
        if (!waiter) return;
        if (msg.ok) waiter.resolve(msg.result);
        else if (typeof msg.errorCode === 'string' && msg.errorCode) {
          waiter.reject(
            new DeviceLinkError(
              msg.errorCode as DeviceLinkErrorCode,
              msg.error || 'UPSTREAM_INVOKE_FAILED',
            ),
          );
        } else {
          waiter.reject(new Error(msg.error || 'UPSTREAM_INVOKE_FAILED'));
        }
      }
    });

    ws.on('close', () => {
      this.rejectPendingOutboundPreSendChecks('Upstream disconnected during outbound pre-send verification', ws);
      if (this.upstream?.ws === ws) {
        const resume = this.upstream.desktopSession;
        this.expireUpstreamUpgradingIfElapsed();
        this.upstream = null;
        if (resume) this.edgeManager?.setStandby(false);
        this.upstreamDetachedAt = this.now();
        if (this.upstreamUpgrading) {
          this.armUpstreamUpgradeTimer();
        }
        const reason = this.upstreamUpgrading
          ? 'CINDY_APP_UPGRADING'
          : 'CINDY_UPSTREAM_DISCONNECTED';
        this.rejectPendingUpstreamInvokes(reason);
        if (!this.upstreamUpgrading) {
          this.edgeManager?.reconcileUpstreamCapabilities([]);
        }
      }
    });
  }

  private createOutboundPreSendOptions(
    callerWs: WebSocket,
    requestId: string,
  ): { preSend: () => void; preSendAsync: () => Promise<void> } {
    const assertCallerConnected = (): void => {
      if (this.upstream?.ws !== callerWs || callerWs.readyState !== callerWs.OPEN) {
        throw new DeviceLinkError('NOT_CONNECTED', 'Upstream disconnected before outbound dispatch');
      }
    };
    return {
      preSend: assertCallerConnected,
      preSendAsync: () => this.verifyOutboundPreSend(callerWs, requestId),
    };
  }

  private verifyOutboundPreSend(
    callerWs: WebSocket,
    requestId: string,
    timeoutMs = 5_000,
  ): Promise<void> {
    if (this.upstream?.ws !== callerWs || callerWs.readyState !== callerWs.OPEN) {
      return Promise.reject(
        new DeviceLinkError('NOT_CONNECTED', 'Upstream disconnected before outbound pre-send verification'),
      );
    }
    const checkId = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingOutboundPreSendChecks.delete(checkId)) return;
        reject(new DeviceLinkError('INVOKE_TIMEOUT', 'Outbound pre-send verification timed out'));
      }, timeoutMs);
      timer.unref?.();
      this.pendingOutboundPreSendChecks.set(checkId, { ws: callerWs, resolve, reject, timer });
      try {
        callerWs.send(
          JSON.stringify({
            type: 'outbound-pre-send-check',
            id: requestId,
            checkId,
          } satisfies DaemonToUpstreamMessage),
          (err) => {
            if (!err) return;
            const pending = this.pendingOutboundPreSendChecks.get(checkId);
            if (!pending) return;
            this.pendingOutboundPreSendChecks.delete(checkId);
            clearTimeout(pending.timer);
            pending.reject(new DeviceLinkError('NOT_CONNECTED', err.message));
          },
        );
      } catch (err) {
        const pending = this.pendingOutboundPreSendChecks.get(checkId);
        if (pending) {
          this.pendingOutboundPreSendChecks.delete(checkId);
          clearTimeout(pending.timer);
          pending.reject(
            new DeviceLinkError('NOT_CONNECTED', err instanceof Error ? err.message : String(err)),
          );
        }
      }
    });
  }

  private rejectPendingOutboundPreSendChecks(message: string, onlyWs?: WebSocket): void {
    for (const [checkId, pending] of this.pendingOutboundPreSendChecks) {
      if (onlyWs && pending.ws !== onlyWs) continue;
      this.pendingOutboundPreSendChecks.delete(checkId);
      clearTimeout(pending.timer);
      pending.reject(new DeviceLinkError('NOT_CONNECTED', message));
    }
  }

  private sendToUpstream(message: DaemonToUpstreamMessage & { revokeScope?: string }): void {
    if (!this.upstream || this.upstream.ws.readyState !== this.upstream.ws.OPEN) return;
    this.upstream.ws.send(JSON.stringify(message));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearUpstreamUpgrading();
    this.edgeManager?.dispose();
    this.upgradeController.dispose();
    await this.remoteDesktop.stopAndRestore().catch(() => {});
    this.remoteDesktop.dispose();
    this.rejectPendingUpstreamInvokes('REMOTE_DAEMON_STOPPED');
    this.rejectPendingOutboundPreSendChecks('REMOTE_DAEMON_STOPPED');
    for (const client of this.wss?.clients ?? []) {
      if (client !== this.upstream?.ws) client.terminate();
    }
    if (this.upstream) {
      this.upstream.ws.close(1001, 'daemon-shutdown');
      this.upstream = null;
    }
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }
    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
    try {
      const raw = await fs.readFile(this.store.paths.endpointFile, 'utf8');
      const parsed = JSON.parse(raw) as { instanceId?: unknown };
      if (parsed?.instanceId === this.instanceId) {
        await fs.rm(this.store.paths.endpointFile, { force: true });
      }
    } catch {
    }
  }
}
