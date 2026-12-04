import os from 'node:os';
import WebSocket from 'ws';
import {
  AgentNetSocket,
  type AgentNetAppSocket,
  type AgentNetSocketOptions,
} from '@cindy/agent-net';
import {
  computeAllowlistHash,
  DeviceLinkClient,
  DeviceLinkError,
  REMOTE_INVOKE_ALLOWLIST,
  type DeviceLinkClientOptions,
  type DeviceLinkStatus,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type WsLike,
} from '@cindy/device-link';
import type { DeviceLinkTransportMode } from '../protocol.js';
import type { RemoteDaemonServer } from './daemonServer.js';

const OVERSIZED_INVOKE_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'PAYLOAD_TOO_LARGE', message: 'Remote reply exceeds the transport limit.' },
};

export interface AgentNetEdgeConfig {
  /**
   * Custom `@cindy/agent-net` socket factory (e.g., `AgentNetWorkerSocket.open(...)`
   * or a pre-configured `AgentNetSocket.open(...)`). When omitted and `socketOptions`
   * is supplied, `AgentNetSocket.open(socketOptions)` is invoked directly.
   */
  openSocket?: () => Promise<AgentNetAppSocket | null>;
  /** Direct options passed to `AgentNetSocket.open(...)` when `openSocket` is omitted. */
  socketOptions?: AgentNetSocketOptions;
  /**
   * Whether to fall back to the WebSocket relay when Agent-Net is unavailable or fails
   * to open. Defaults to `true` so self-hosted & legacy relay paths remain reachable.
   */
  fallbackToRelayWs?: boolean;
}

export interface DeviceLinkEdgeOptions {
  daemon: RemoteDaemonServer;
  getWsUrl: () => string;
  getToken: () => Promise<string | null>;
  deviceName?: string;
  authorizationScheme?: DeviceLinkClientOptions['authorizationScheme'];
  frameAuth?: DeviceLinkClientOptions['frameAuth'];
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  /**
   * Optional `@cindy/agent-net` LAN direct + UDP/QUIC transport layer.
   * When configured, the independent daemon inherits LAN direct signaling and
   * direct-path re-verification (PR #15013 + PR #15049), including before
   * first auto-unlock.
   */
  agentNet?: AgentNetEdgeConfig;
  /** Optional connection issue listener (e.g. `device-removed`, `auth-failed`). */
  onConnectionIssue?: (issue: { kind: string; detail?: string } | null) => void;
}

/**
 * Connects the independent Cindy Remote Daemon to the Device Link network:
 * - Prefers `@cindy/agent-net` (LAN direct + UDP/QUIC + relay fallback) when
 *   configured, inheriting PR #15013 & #15049 direct-path stability.
 * - Seamlessly supports official and self-hosted WebSocket relays
 *   (`packages/device-link-relay`) using the exact existing wire protocol.
 * - Handles `device-link:remote-desktop:v1` (including `op: 'credential'`
 *   auto-unlock handshakes) locally inside the daemon.
 * - Routes all other allowlisted business channels to the attached Cindy
 *   Desktop / cindy-host upstream.
 * - Preserves live remote desktop WebRTC leases across transient relay drops
 *   and `transport-timeout` resets via `signalingContinuity`.
 */
export class DeviceLinkEdge {
  readonly client: DeviceLinkClient;
  private readonly daemon: RemoteDaemonServer;
  private readonly unbind: Array<() => void> = [];
  private readonly inboundControllers = new Set<string>();
  private activeAgentNetSocket: AgentNetAppSocket | null = null;
  private activeTransport: DeviceLinkTransportMode = 'disconnected';

  constructor(options: DeviceLinkEdgeOptions) {
    this.daemon = options.daemon;
    const deviceName = options.deviceName ?? os.hostname();
    const relaySockets = new WeakSet<WsLike>();

    const createWebSocket: DeviceLinkClientOptions['createWebSocket'] = async (url, headers) => {
      this.activeAgentNetSocket = null;
      if (options.agentNet) {
        const allowFallback = options.agentNet.fallbackToRelayWs !== false;
        try {
          const sock = options.agentNet.openSocket
            ? await options.agentNet.openSocket()
            : options.agentNet.socketOptions
              ? await AgentNetSocket.open(options.agentNet.socketOptions)
              : null;
          if (sock) {
            this.activeAgentNetSocket = sock;
            this.activeTransport = 'agent-net';
            sock.once('close', () => {
              if (this.activeAgentNetSocket === sock) {
                this.activeAgentNetSocket = null;
              }
            });
            return sock as unknown as WebSocket;
          }
          if (!allowFallback) {
            throw new Error('AGENT_NET_SOCKET_UNAVAILABLE');
          }
        } catch (err) {
          if (!allowFallback) throw err;
        }
      }
      this.activeTransport = 'relay-ws';
      const socket = options.createWebSocket
        ? await options.createWebSocket(url, headers)
        : new WebSocket(url, { headers });
      relaySockets.add(socket);
      return socket;
    };

    this.client = new DeviceLinkClient({
      getWsUrl: options.getWsUrl,
      getToken: options.getToken,
      authorizationScheme: options.authorizationScheme,
      frameAuth: (socket) => socket && relaySockets.has(socket) ? options.frameAuth?.(socket) ?? null : null,
      getHello: () => {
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
      },
      createWebSocket,
    });

    this.unbind.push(
      this.client.onStatusChange((status: DeviceLinkStatus) => {
        const connected = status === 'online';
        if (!connected) {
          this.inboundControllers.clear();
        }
        this.daemon.setDeviceLinkState(
          connected,
          this.client.getSelfDeviceId(),
          connected ? this.activeTransport : 'disconnected',
        );
        if (!connected) {
          // Preserve active media-channel leases via signalingContinuity!
          this.daemon.remoteDesktop.signalingLost();
        }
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

    this.unbind.push(
      this.client.onPresenceChanged((presence) => {
        if (!presence.online) {
          this.inboundControllers.delete(presence.deviceId);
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

  start(): void {
    this.client.start();
  }

  stop(): void {
    for (const off of this.unbind.splice(0)) off();
    this.inboundControllers.clear();
    this.client.stop();
    this.activeAgentNetSocket = null;
    this.activeTransport = 'disconnected';
    this.daemon.setDeviceLinkState(false, null, 'disconnected');
  }

  connectNow(reason: string): void {
    this.client.connectNow?.(reason);
  }

  sendPush(targetDeviceId: string, channel: string, payload: unknown): void {
    this.client.sendPush(targetDeviceId, channel, payload);
  }

  closeInboundLinks(reason: 'toggle-off' | 'revoked' | 'shutdown', targetIds?: readonly string[]): void {
    const targets = targetIds ? [...targetIds] : [...this.inboundControllers];
    for (const deviceId of targets) {
      this.inboundControllers.delete(deviceId);
      try {
        this.client.closeLink(deviceId, reason, 'inbound');
      } catch {
        /* best-effort link close */
      }
    }
  }

  getTransportMode(): DeviceLinkTransportMode {
    return this.daemon.getStatus().deviceLinkConnected ? this.activeTransport : 'disconnected';
  }

  getActiveAgentNetSocket(): AgentNetAppSocket | null {
    return this.activeAgentNetSocket;
  }

  /** Query the current `@cindy/agent-net` route (`direct` / `relay` / `unknown`) to a peer. */
  getPeerPath(deviceId: string): string | null {
    if (!this.activeAgentNetSocket) return null;
    return this.activeAgentNetSocket.pathTo(deviceId) ?? null;
  }

  /** Trigger immediate LAN / direct path re-verification on OS network or wake change. */
  notifyNetworkChanged(): void {
    this.activeAgentNetSocket?.networkChanged?.();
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
      const allowed = settings.remoteControlEnabled && !revoked;
      const openPayload = env.payload as LinkOpenPayload | undefined;
      if (!allowed) {
        this.client.closeLink(src, revoked ? 'revoked' : 'toggle-off', 'inbound');
        return;
      }
      this.inboundControllers.add(src);
      this.client.sendLinkAccept(src, env.id, {
        appVersion: this.daemon.version,
        allowlistHash: computeAllowlistHash(),
        ...(openPayload?.capabilities ? { capabilities: [] } : {}),
      });
      return;
    }

    if (env.kind === 'link-close') {
      const reason = (env.payload as LinkClosePayload | undefined)?.reason;
      if (reason === 'transport-timeout') return;
      this.inboundControllers.delete(src);
      this.daemon.remoteDesktop.stop(src, undefined, 'peer-closed');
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

      let reply: InvokeResultPayload;
      try {
        const result = await this.daemon.routeInboundInvoke(
          src,
          payload.channel,
          Array.isArray(payload.args) ? payload.args : [],
        );
        reply = { ok: true, result };
      } catch (err) {
        reply = {
          ok: false,
          error: {
            code: 'IPC_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      this.sendInvokeResult(src, env.id, reply);
    }
  }

  private sendInvokeResult(peer: string, id: string, reply: InvokeResultPayload): void {
    for (const candidate of [reply, OVERSIZED_INVOKE_RESULT]) {
      try {
        this.client.sendInvokeResult(peer, id, candidate);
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
