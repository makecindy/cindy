import os from 'node:os';
import WebSocket from 'ws';
import {
  AgentNetSocket,
  type AgentNetAppSocket,
  type AgentNetSocketOptions,
} from '@cindy/agent-net';
import {
  computeAllowlistHash,
  isScopedPeer,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  projectDaemonWorkerCatalog,
  DeviceLinkClient,
  DeviceLinkError,
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  RoutedDeviceLinkClient,
  type DeviceLinkClientOptions,
  type DeviceLinkStatus,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type NotifyPayload,
  type PresenceSnapshot,
  type PushOwnerStamp,
  type PushPayload,
  type SendInvokeResultOptions,
  type WsLike,
} from '@cindy/device-link';
import type {
  DaemonInboundLinkSnapshot,
  DeviceLinkTransportMode,
} from '../protocol.js';
import type { RemoteDaemonServer } from './daemonServer.js';

const OVERSIZED_INVOKE_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'PAYLOAD_TOO_LARGE', message: 'Remote reply exceeds the transport limit.' },
};

const AGENT_NET_NODE_V2_CAPABILITY = 'agent-net-node-v2';

function sanitizeCapabilities(raw: unknown): string[] {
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

export interface AgentNetEdgeConfig {
  openSocket?: () => Promise<AgentNetAppSocket | null>;
  socketOptions?: AgentNetSocketOptions;
  fallbackToRelayWs?: boolean;
}

export interface DeviceLinkEdgeOptions {
  daemon: RemoteDaemonServer;
  getWsUrl: () => string;
  getToken: () => Promise<string | null>;
  getLegacyToken?: () => Promise<string | null>;
  deviceName?: string;
  authorizationScheme?: DeviceLinkClientOptions['authorizationScheme'];
  frameAuth?: DeviceLinkClientOptions['frameAuth'];
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  agentNet?: AgentNetEdgeConfig;
  initialConnectionEpoch?: number;
  onConnectionIssue?: (issue: { kind: string; detail?: string } | null) => void;
  onLegacyConnectionIssue?: (issue: { kind: string; detail?: string } | null) => void;
}

interface InboundLinkEntry extends DaemonInboundLinkSnapshot {
  carrier: 'primary' | 'legacy';
  negotiatedUpstreamCapabilities: string[];
}

export class DeviceLinkEdge {
  readonly client: DeviceLinkClient;
  private readonly routedClient: RoutedDeviceLinkClient | null;
  private readonly daemon: RemoteDaemonServer;
  private readonly usesAgentNet: boolean;
  private readonly unbind: Array<() => void> = [];
  private legacyStatusUnbind: (() => void) | null = null;
  private readonly inboundLinks = new Map<string, InboundLinkEntry>();
  private readonly presenceSnapshots = new Map<string, PresenceSnapshot>();
  private activeAgentNetSocket: AgentNetAppSocket | null = null;
  private activeTransport: DeviceLinkTransportMode = 'disconnected';
  private primaryOnline = false;
  private legacyOnline = false;
  private wasConnected = false;
  private connectionEpoch = 0;
  private linkGenerationCounter = 0;

  constructor(options: DeviceLinkEdgeOptions) {
    this.daemon = options.daemon;
    this.usesAgentNet = Boolean(options.agentNet);
    if (Number.isInteger(options.initialConnectionEpoch) && options.initialConnectionEpoch! > 0) {
      this.connectionEpoch = options.initialConnectionEpoch!;
    }
    const deviceName = options.deviceName ?? os.hostname();
    const parallelLegacy = Boolean(options.agentNet && options.agentNet.fallbackToRelayWs !== false);
    const relaySockets = new WeakSet<WsLike>();

    const getHello: DeviceLinkClientOptions['getHello'] = () => {
      const settings = this.daemon.getSettings();
      return {
        platform: process.platform,
        deviceName,
        appVersion: this.daemon.version,
        remoteControlEnabled: settings.remoteControlEnabled,
        remoteDesktopEnabled: settings.remoteControlEnabled && settings.remoteDesktopEnabled,
        busy: this.daemon.remoteDesktop.hasActiveSession(),
        capabilities: [],
      };
    };

    const createRelayWebSocket: DeviceLinkClientOptions['createWebSocket'] = async (url, headers) => {
      const socket = options.createWebSocket
        ? await options.createWebSocket(url, headers)
        : new WebSocket(url, { headers });
      relaySockets.add(socket);
      return socket;
    };

    const openAgentNetOnlySocket: DeviceLinkClientOptions['createWebSocket'] = async () => {
      this.activeAgentNetSocket = null;
      const sock = options.agentNet?.openSocket
        ? await options.agentNet.openSocket()
        : options.agentNet?.socketOptions
          ? await AgentNetSocket.open(options.agentNet.socketOptions)
          : null;
      if (!sock) {
        throw new Error('AGENT_NET_SOCKET_UNAVAILABLE');
      }
      this.activeAgentNetSocket = sock;
      sock.once('close', () => {
        if (this.activeAgentNetSocket === sock) {
          this.activeAgentNetSocket = null;
        }
      });
      return sock as unknown as WebSocket;
    };

    if (parallelLegacy) {
      const primaryOptions: DeviceLinkClientOptions = {
        getWsUrl: options.getWsUrl,
        getToken: options.getToken,
        authorizationScheme: options.authorizationScheme,
        reliablePeerTransport: () => true,
        getHello,
        createWebSocket: openAgentNetOnlySocket,
      };
      const legacyOptions: DeviceLinkClientOptions = {
        getWsUrl: options.getWsUrl,
        getToken: options.getLegacyToken ?? options.getToken,
        authorizationScheme: options.authorizationScheme,
        frameAuth: (socket) => (socket && relaySockets.has(socket) ? options.frameAuth?.(socket) ?? null : null),
        transportCapabilities: () => [AGENT_NET_NODE_V2_CAPABILITY],
        getHello,
        createWebSocket: createRelayWebSocket,
      };
      const routed = new RoutedDeviceLinkClient(primaryOptions, undefined, {
        active: () => true,
        useForPeer: (peer) => this.activeAgentNetSocket?.knowsPeer?.(peer) !== true,
        probeForPeer: (peer) =>
          Boolean(this.activeAgentNetSocket?.knowsPeer?.(peer) && !this.activeAgentNetSocket?.supports?.(peer)),
        primaryCapability: AGENT_NET_NODE_V2_CAPABILITY,
        options: legacyOptions,
      });
      this.routedClient = routed;
      this.client = routed;
    } else {
      this.routedClient = null;
      this.client = new DeviceLinkClient({
        getWsUrl: options.getWsUrl,
        getToken: options.getToken,
        authorizationScheme: options.authorizationScheme,
        frameAuth: (socket) => (socket && relaySockets.has(socket) ? options.frameAuth?.(socket) ?? null : null),
        getHello,
        createWebSocket: options.agentNet ? openAgentNetOnlySocket : createRelayWebSocket,
        ...(options.agentNet ? { reliablePeerTransport: () => true } : {}),
      });
    }

    this.unbind.push(
      this.client.onStatusChange((status: DeviceLinkStatus) => {
        const wasOnline = this.primaryOnline;
        this.primaryOnline = status === 'online';
        if (wasOnline && !this.primaryOnline) {
          this.dropCarrierInboundLinks('primary', 'edge-disconnected');
        }
        this.syncConnectionState();
      }),
    );

    if (typeof this.client.onConnectionIssue === 'function') {
      this.unbind.push(
        this.client.onConnectionIssue((issue) => {
          this.daemon.setEdgeIssue(issue?.kind ?? null);
          options.onConnectionIssue?.(issue);
        }),
      );
    }

    if (this.routedClient) {
      this.unbind.push(
        this.routedClient.onLegacyConnectionIssue((issue) => {
          options.onLegacyConnectionIssue?.(issue);
        }),
      );
    }

    this.unbind.push(
      this.client.onPresenceChanged((presence) => {
        this.presenceSnapshots.set(presence.deviceId, presence);
        this.daemon.emitPeerPresence(presence);
        if (!presence.online) {
          this.dropInboundLink(presence.deviceId, 'peer-offline');
          this.daemon.remoteDesktop.signalingLost(presence.deviceId);
        }
      }),
    );

    this.unbind.push(
      this.client.onFrame((env: Envelope) => {
        void this.handleFrame(env).catch(() => {
          console.warn('[cindy-remote-daemon] device-link frame handling failed');
        });
      }),
    );
  }

  private syncConnectionState(): void {
    const connected = this.primaryOnline || this.legacyOnline;
    const transport: DeviceLinkTransportMode = this.primaryOnline
      ? (this.usesAgentNet ? 'agent-net' : 'relay-ws')
      : this.legacyOnline
        ? 'relay-ws'
        : 'disconnected';
    const selfDeviceId =
      this.client.getSelfDeviceId() ??
      this.routedClient?.legacyConnection()?.getSelfDeviceId() ??
      null;
    if (!this.wasConnected && connected) {
      this.connectionEpoch += 1;
    }
    const lostAll = this.wasConnected && !connected;
    this.wasConnected = connected;
    this.activeTransport = transport;
    this.daemon.setDeviceLinkState(connected, selfDeviceId, transport);
    if (lostAll) {
      this.presenceSnapshots.clear();
      this.dropAllInboundLinks('edge-disconnected');
      this.daemon.remoteDesktop.signalingLost();
    }
  }

  private dropInboundLink(peer: string, reason: string): void {
    const existing = this.inboundLinks.get(peer);
    if (!existing) return;
    this.inboundLinks.delete(peer);
    this.daemon.emitInboundLinkClosed(peer, existing.connectionEpoch, existing.linkGeneration, reason);
  }

  private dropCarrierInboundLinks(carrier: 'primary' | 'legacy', reason: string): void {
    for (const [peer, entry] of [...this.inboundLinks.entries()]) {
      if (entry.carrier !== carrier) continue;
      this.inboundLinks.delete(peer);
      this.daemon.emitInboundLinkClosed(peer, entry.connectionEpoch, entry.linkGeneration, reason);
      this.daemon.remoteDesktop.signalingLost(peer);
    }
  }

  private dropAllInboundLinks(reason: string): void {
    for (const [peer, entry] of [...this.inboundLinks.entries()]) {
      this.inboundLinks.delete(peer);
      this.daemon.emitInboundLinkClosed(peer, entry.connectionEpoch, entry.linkGeneration, reason);
    }
  }

  start(): void {
    this.client.start();
    if (this.routedClient && !this.legacyStatusUnbind) {
      const legacy = this.routedClient.legacyConnection();
      if (legacy) {
        this.legacyOnline = legacy.getStatus() === 'online';
        this.legacyStatusUnbind = legacy.onStatusChange((status: DeviceLinkStatus) => {
          const wasOnline = this.legacyOnline;
          this.legacyOnline = status === 'online';
          if (wasOnline && !this.legacyOnline) {
            this.dropCarrierInboundLinks('legacy', 'edge-disconnected');
          }
          this.syncConnectionState();
        });
        if (this.legacyOnline) this.syncConnectionState();
      }
    }
  }

  stop(): void {
    this.legacyStatusUnbind?.();
    this.legacyStatusUnbind = null;
    for (const off of this.unbind.splice(0)) off();
    this.dropAllInboundLinks('shutdown');
    this.presenceSnapshots.clear();
    this.client.stop();
    this.activeAgentNetSocket = null;
    this.primaryOnline = false;
    this.legacyOnline = false;
    this.wasConnected = false;
    this.activeTransport = 'disconnected';
    this.daemon.setDeviceLinkState(false, null, 'disconnected');
  }

  connectNow(reason: string): void {
    if (this.routedClient) {
      this.routedClient.connectAllNow(reason);
    } else {
      this.client.connectNow?.(reason);
    }
  }

  connectLegacyNow(reason: string): void {
    this.routedClient?.legacyConnection()?.connectNow?.(reason);
  }

  sendPush(
    targetDeviceId: string,
    channel: string,
    payload: unknown,
    guard?: { connectionEpoch: number; linkGeneration: number },
    ownerStamp?: PushOwnerStamp,
  ): void {
    if (guard) {
      const link = this.inboundLinks.get(targetDeviceId);
      if (
        !link ||
        link.connectionEpoch !== guard.connectionEpoch ||
        link.linkGeneration !== guard.linkGeneration ||
        this.daemon.getSettings().revokedControllers.includes(targetDeviceId)
      ) {
        return;
      }
    }
    try {
      this.client.sendPush(targetDeviceId, channel, payload, ownerStamp);
    } catch (error) {
      if (
        error instanceof DeviceLinkError &&
        (error.code === 'LINK_NOT_OPEN' ||
          error.code === 'NOT_CONNECTED' ||
          error.code === 'BACKPRESSURE' ||
          error.code === 'DEVICE_OFFLINE')
      ) {
        return;
      }
      throw error;
    }
  }

  sendNotify(payload: NotifyPayload): boolean {
    const legacy = this.getLegacyConnection();
    if (legacy && legacy.getStatus() === 'online' && legacy.sendNotify(payload)) return true;
    return this.client.sendNotify(payload);
  }

  async openOutboundLink(
    targetDeviceId: string,
    payload: LinkOpenPayload,
    timeoutMs?: number,
    options?: { preSend?: () => void; preSendAsync?: () => Promise<void> },
  ): Promise<LinkAcceptPayload> {
    return this.client.openLink(targetDeviceId, payload, timeoutMs, options);
  }

  async invokeOutbound(
    targetDeviceId: string,
    payload: InvokePayload,
    timeoutMs?: number,
    options?: { preSend?: () => void; preSendAsync?: () => Promise<void>; onRequestWritten?: () => void },
  ): Promise<InvokeResultPayload> {
    if (!payload || typeof payload.channel !== 'string' || !REMOTE_INVOKE_ALLOWLIST.has(payload.channel)) {
      throw new DeviceLinkError(
        'CHANNEL_NOT_ALLOWED',
        `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${String(payload?.channel)}' not allowed remotely`,
      );
    }
    return this.client.invoke(targetDeviceId, payload, timeoutMs, options);
  }

  closeOutboundLink(targetDeviceId: string, reason: LinkClosePayload['reason']): void {
    try {
      this.client.closeLink(targetDeviceId, reason, 'outbound');
    } catch {
    }
  }

  getConnectionEpoch(): number {
    return this.connectionEpoch;
  }

  getInboundLinks(): DaemonInboundLinkSnapshot[] {
    return [...this.inboundLinks.values()].map(
      ({ srcDeviceId, connectionEpoch, linkGeneration, controllerName, capabilities }) => ({
        srcDeviceId,
        connectionEpoch,
        linkGeneration,
        ...(controllerName ? { controllerName } : {}),
        capabilities: [...capabilities],
      }),
    );
  }

  getPresenceSnapshots(): PresenceSnapshot[] {
    return [...this.presenceSnapshots.values()];
  }

  reconcileUpstreamCapabilities(nextCapabilities: readonly string[]): void {
    const nextSet = new Set(nextCapabilities);
    const activeDesktopPeer = this.daemon.remoteDesktop.getActiveSummary()?.peer ?? null;
    for (const [peer, entry] of [...this.inboundLinks.entries()]) {
      if (entry.negotiatedUpstreamCapabilities.length === 0) continue;
      const stillSupported = entry.negotiatedUpstreamCapabilities.every((cap) => nextSet.has(cap));
      if (stillSupported || peer === activeDesktopPeer) continue;
      this.inboundLinks.delete(peer);
      this.daemon.emitInboundLinkClosed(peer, entry.connectionEpoch, entry.linkGeneration, 'upstream-capabilities-changed');
      try {
        this.client.closeLink(peer, 'transport-timeout', 'inbound');
      } catch {
      }
    }
  }

  closeInboundLinks(reason: 'toggle-off' | 'revoked' | 'shutdown', targetIds?: readonly string[]): void {
    const targets = targetIds ? [...targetIds] : [...this.inboundLinks.keys()];
    for (const deviceId of targets) {
      this.dropInboundLink(deviceId, reason);
      try {
        this.client.closeLink(deviceId, reason, 'inbound');
      } catch {
      }
    }
  }

  getTransportMode(): DeviceLinkTransportMode {
    return this.daemon.getStatus().deviceLinkConnected ? this.activeTransport : 'disconnected';
  }

  getActiveAgentNetSocket(): AgentNetAppSocket | null {
    return this.activeAgentNetSocket;
  }

  getLegacyConnection(): DeviceLinkClient | null {
    return this.routedClient?.legacyConnection() ?? null;
  }

  getPeerPath(deviceId: string): string | null {
    if (!this.activeAgentNetSocket) return null;
    return this.activeAgentNetSocket.pathTo(deviceId) ?? null;
  }

  notifyNetworkChanged(): void {
    this.activeAgentNetSocket?.networkChanged?.();
    if (this.routedClient) this.routedClient.legacyConnection()?.notifyNetworkChanged?.();
    else this.client.notifyNetworkChanged?.();
  }

  sendPresence(): void {
    const settings = this.daemon.getSettings();
    this.client.sendPresence({
      remoteControlEnabled: settings.remoteControlEnabled,
      remoteDesktopEnabled: settings.remoteControlEnabled && settings.remoteDesktopEnabled,
      busy: this.daemon.remoteDesktop.hasActiveSession(),
    });
  }

  private async handleFrame(env: Envelope): Promise<void> {
    const src = env.src;
    if (!src) return;

    if (env.kind === 'link-open' && env.id) {
      const settings = this.daemon.getSettings();
      const revoked = settings.revokedControllers.includes(src);
      const allowed = settings.remoteControlEnabled && !revoked && !isScopedPeer(src);
      const openPayload = env.payload as LinkOpenPayload | undefined;
      if (!allowed) {
        this.dropInboundLink(src, revoked ? 'revoked' : 'toggle-off');
        this.client.closeLink(src, revoked ? 'revoked' : 'toggle-off', 'inbound');
        return;
      }
      const negotiatedUpstreamCapabilities = this.daemon.getUpstreamCapabilities();
      this.client.sendLinkAccept(src, env.id, {
        appVersion: this.daemon.version,
        allowlistHash: computeAllowlistHash(),
        ...(negotiatedUpstreamCapabilities.length > 0
          ? { capabilities: negotiatedUpstreamCapabilities }
          : openPayload?.capabilities
            ? { capabilities: [] }
            : {}),
      });
      const carrier: 'primary' | 'legacy' =
        this.routedClient && this.routedClient.connectionFor(src) === this.routedClient.legacyConnection()
          ? 'legacy'
          : 'primary';
      const controllerCaps = sanitizeCapabilities(openPayload?.capabilities);
      const controllerName =
        typeof openPayload?.controllerName === 'string' && openPayload.controllerName.trim()
          ? openPayload.controllerName.trim().slice(0, 128)
          : undefined;
      const linkGeneration = ++this.linkGenerationCounter;
      const snapshot: DaemonInboundLinkSnapshot = {
        srcDeviceId: src,
        connectionEpoch: this.connectionEpoch,
        linkGeneration,
        ...(controllerName ? { controllerName } : {}),
        capabilities: controllerCaps,
      };
      this.inboundLinks.set(src, {
        ...snapshot,
        carrier,
        negotiatedUpstreamCapabilities,
      });
      this.daemon.emitInboundLinkAccepted(snapshot);
      return;
    }

    if (env.kind === 'link-close') {
      const reason = (env.payload as LinkClosePayload | undefined)?.reason;
      this.daemon.emitRemoteLinkClose(src, reason);
      if (reason === 'transport-timeout') return;
      this.dropInboundLink(src, reason ?? 'peer-closed');
      this.daemon.remoteDesktop.stop(src, undefined, 'peer-closed');
      return;
    }

    if (env.kind === 'push') {
      const p = env.payload as PushPayload | undefined;
      if (p && typeof p.channel === 'string') {
        this.daemon.emitRemotePush(src, p.channel, p.payload, p.ownerStamp);
      }
      return;
    }

    if (env.kind === 'invoke' && env.id) {
      const payload = env.payload as InvokePayload | undefined;
      if (!payload || typeof payload.channel !== 'string') {
        this.sendInvokeResult(src, env.id, {
          ok: false,
          error: { code: 'IPC_ERROR', message: '[INVALID_REQUEST] missing channel' },
        });
        return;
      }
      const settings = this.daemon.getSettings();
      const revoked = settings.revokedControllers.includes(src);
      if (!settings.remoteControlEnabled || revoked) {
        this.sendInvokeResult(src, env.id, {
          ok: false,
          error: {
            code: revoked ? 'ACCESS_REVOKED' : 'REMOTE_DISABLED',
            message: '[PERMISSION_DENIED] remote control not allowed',
          },
        });
        return;
      }
      if (!REMOTE_INVOKE_ALLOWLIST.has(payload.channel)) {
        this.sendInvokeResult(src, env.id, {
          ok: false,
          error: {
            code: 'CHANNEL_NOT_ALLOWED',
            message: `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${payload.channel}' not allowed remotely`,
          },
        });
        return;
      }
      if (payload.channel === REMOTE_DESKTOP_THUMBNAIL_CHANNEL) {
        if (isScopedPeer(src)) {
          this.sendInvokeResult(src, env.id, {
            ok: false,
            error: {
              code: 'CHANNEL_NOT_ALLOWED',
              message: `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${payload.channel}' not allowed remotely`,
            },
          });
          return;
        }
        const fallbackReply: InvokeResultPayload = {
          ok: true,
          result: {
            version: 1,
            status: 'unavailable',
            capturedAt: new Date().toISOString(),
          },
        };
        this.sendInvokeResult(src, env.id, fallbackReply, {
          ephemeral: true,
          authorizeSend: () => false,
          fallbackPayload: fallbackReply,
        });
        return;
      }

      let reply: InvokeResultPayload;
      try {
        const catalog = payload.channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL;
        const request = payload.args?.[0];
        if (catalog) projectDaemonWorkerCatalog(request);
        const result = await this.daemon.routeInboundInvoke(
          src,
          payload.channel,
          Array.isArray(payload.args) ? payload.args : [],
        );
        reply = { ok: true, result: catalog ? projectDaemonWorkerCatalog(request, result) : result };
      } catch (err) {
        const code = err instanceof DeviceLinkError ? err.code : 'IPC_ERROR';
        reply = {
          ok: false,
          error: {
            code,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      this.sendInvokeResult(src, env.id, reply);
    }
  }

  private sendInvokeResult(
    peer: string,
    id: string,
    reply: InvokeResultPayload,
    options?: SendInvokeResultOptions,
  ): void {
    for (const candidate of [reply, OVERSIZED_INVOKE_RESULT]) {
      try {
        if (candidate === reply && options) {
          this.client.sendInvokeResult(peer, id, candidate, options);
        } else {
          this.client.sendInvokeResult(peer, id, candidate);
        }
        return;
      } catch (error) {
        if (error instanceof DeviceLinkError) {
          if (error.code === 'PAYLOAD_TOO_LARGE' && candidate === reply) continue;
          if (
            error.code === 'LINK_NOT_OPEN' || error.code === 'NOT_CONNECTED' ||
            error.code === 'BACKPRESSURE' || error.code === 'DEVICE_OFFLINE'
          ) return;
        }
        throw error;
      }
    }
  }
}
