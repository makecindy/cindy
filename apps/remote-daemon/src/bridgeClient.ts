import crypto from 'node:crypto';
import type { RevokeReceipt } from './edge/edgeManager.js';
import fs from 'node:fs/promises';
import WebSocket from 'ws';
import {
  DeviceLinkError,
  MAX_FRAME_BYTES,
  type DesktopVideoIceConfig,
  type DeviceLinkErrorCode,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type NotifyPayload,
  type PresenceSnapshot,
  type PushOwnerStamp,
} from '@cindy/device-link';
import { authenticateDaemon, DaemonApiChannel, type DaemonApiOptions, type DaemonApiResponse } from './bridgeAuth.js';
import { buildRemoteDaemonPaths, releaseVersionOf } from './paths.js';
import {
  REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
  REMOTE_DAEMON_LOAD_VIDEO_ICE,
  type ActiveRemoteDesktopSummary,
  type DaemonEndpointRecord,
  type DaemonInboundLinkSnapshot,
  type DaemonStatusSnapshot,
  type DaemonToUpstreamMessage,
  type RemoteDaemonEdgeConfig,
  type RemoteDaemonEdgeRevokeReason,
  type RemoteDaemonEdgeState,
  type RemoteDaemonSettings,
  type StageUpgradeRequest,
  type UpgradeStateSnapshot,
  type UpstreamToDaemonMessage,
} from './protocol.js';

export interface RemoteDaemonBridgeClientOptions {
  rootDir: string;
  kind: 'desktop' | 'host';
  appVersion: string;
  capabilities?: string[];
  desktopStandby?: boolean;
  onInvoke: (srcDeviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  loadDesktopVideoIce?: (peerDeviceId: string) => Promise<DesktopVideoIceConfig>;
  onInboundLinkAccepted?: (link: DaemonInboundLinkSnapshot) => void;
  onInboundLinkClosed?: (event: {
    srcDeviceId: string;
    connectionEpoch: number;
    linkGeneration: number;
    reason: string;
  }) => void;
  onPeerPresence?: (snapshot: PresenceSnapshot) => void;
  onRemotePush?: (event: {
    srcDeviceId: string;
    channel: string;
    payload: unknown;
    ownerStamp?: PushOwnerStamp;
    id?: string;
  }) => void;
  onRemoteLinkClose?: (event: { srcDeviceId: string; reason?: LinkClosePayload['reason'] }) => void;
  onRemoteDesktopChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  onUpgradeStateChanged?: (upgrade: UpgradeStateSnapshot) => void;
  onEdgeStateChanged?: (edge: RemoteDaemonEdgeState) => void;
  onDisconnected?: (reason: string) => void;
}

interface OutboundDeliveryState {
  requestWritten?: boolean;
  preSendApproved?: boolean;
  preSendRefusedBeforeApproval?: boolean;
}

function outboundRequestInFlight(state: OutboundDeliveryState, reportedWrite?: boolean): boolean {
  if (state.requestWritten || reportedWrite) return true;
  if (reportedWrite === false) return false;
  return !(state.preSendRefusedBeforeApproval && !state.preSendApproved);
}

function assertLoopbackUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`REMOTE_DAEMON_NON_LOOPBACK_REFUSED: ${parsed.hostname}`);
  }
  return parsed;
}

export async function discoverRemoteDaemon(rootDir: string): Promise<{
  endpoint: DaemonEndpointRecord;
  token: string;
} | null> {
  const paths = buildRemoteDaemonPaths(rootDir);
  try {
    const [endpointRaw, tokenRaw] = await Promise.all([
      fs.readFile(paths.endpointFile, 'utf8'),
      fs.readFile(paths.tokenFile, 'utf8'),
    ]);
    const endpoint = JSON.parse(endpointRaw) as DaemonEndpointRecord;
    const token = tokenRaw.trim();
    if (!endpoint?.url || !endpoint?.wsUrl || !endpoint?.instanceId || token.length < 32) {
      return null;
    }
    assertLoopbackUrl(endpoint.url);
    assertLoopbackUrl(endpoint.wsUrl);
    return { endpoint, token };
  } catch {
    return null;
  }
}

async function requireDaemon(rootDir: string) {
  const discovered = await discoverRemoteDaemon(rootDir);
  if (!discovered) throw new Error('REMOTE_DAEMON_NOT_FOUND');
  if (discovered.endpoint.mutualAuth !== true) throw new Error('REMOTE_DAEMON_UPGRADE_REQUIRED');
  return { endpoint: discovered.endpoint, identity: { token: discovered.token, instanceId: discovered.endpoint.instanceId } };
}

export async function openDaemonApi(rootDir: string): Promise<{
  endpoint: DaemonEndpointRecord;
  request: (path: string, options?: DaemonApiOptions) => Promise<DaemonApiResponse>;
  close: () => void;
}> {
  const { endpoint, identity } = await requireDaemon(rootDir);
  const ws = new WebSocket(endpoint.wsUrl);
  await authenticateDaemon(ws, identity);
  const api = new DaemonApiChannel(ws);
  ws.on('message', (data) => {
    const message = JSON.parse(String(data)) as DaemonToUpstreamMessage;
    if (message.type === 'api-response') api.settle(message);
  });
  return { endpoint, request: (path, options) => api.request(path, options), close: () => ws.close() };
}

export async function waitForBridgeConnect<Bridge>(connect: () => Promise<Bridge | null>): Promise<Bridge | null> {
  const attempts = 50;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await connect();
    } catch {
      if (attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
  }
  return null;
}

export class RemoteDaemonBridgeClient {
  private readonly options: RemoteDaemonBridgeClientOptions;
  private api: DaemonApiChannel | null = null;
  private ws: WebSocket | null = null;
  private connected = false;
  private desktopSession?: string;
  private revokeScope?: string;
  private durableRevocation = false;
  private legacyRevoke = false;
  private revision = 0;
  private daemonVersion: string | null = null;
  private activeRemoteDesktop: ActiveRemoteDesktopSummary | null = null;
  private upgradeSnapshot: UpgradeStateSnapshot | null = null;
  private edgeState: RemoteDaemonEdgeState | null = null;
  private connectionEpoch = 0;
  private daemonSupportsOutboundPreSendCheck = false;
  private readonly inboundLinks = new Map<string, DaemonInboundLinkSnapshot>();
  private readonly presenceSnapshots = new Map<string, PresenceSnapshot>();
  private readonly pendingOutbound = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      preSend?: () => void;
      onRequestWritten?: () => void;
      onWriteUncertain?: (uncertain: boolean) => void;
    } & OutboundDeliveryState
  >();
  private intentionalDisconnect = false;

  constructor(options: RemoteDaemonBridgeClientOptions) {
    this.options = options;
  }

  get supportsOutboundPreSendCheck(): boolean {
    return this.daemonSupportsOutboundPreSendCheck;
  }

  get isConnected(): boolean {
    return this.connected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get connectedDaemonVersion(): string | null {
    return this.daemonVersion;
  }

  get matchesDesktopVersion(): boolean {
    return this.daemonVersion !== null && releaseVersionOf(this.daemonVersion) === this.options.appVersion;
  }

  get currentRemoteDesktop(): ActiveRemoteDesktopSummary | null {
    return this.activeRemoteDesktop;
  }

  get currentUpgradeState(): UpgradeStateSnapshot | null {
    return this.upgradeSnapshot;
  }

  get currentEdgeState(): RemoteDaemonEdgeState | null {
    return this.edgeState;
  }

  get currentConnectionEpoch(): number {
    return this.connectionEpoch;
  }

  get currentInboundLinks(): DaemonInboundLinkSnapshot[] {
    return [...this.inboundLinks.values()];
  }

  get currentPresenceSnapshots(): PresenceSnapshot[] {
    return [...this.presenceSnapshots.values()];
  }

  getInboundLinkGeneration(peerDeviceId: string): number {
    return this.inboundLinks.get(peerDeviceId)?.linkGeneration ?? 0;
  }

  async connect(previousInstanceId?: string): Promise<{
    daemonVersion: string;
    instanceId: string;
    activeRemoteDesktop: ActiveRemoteDesktopSummary | null;
    upgrade: UpgradeStateSnapshot;
    connectionEpoch: number;
    inboundLinks: DaemonInboundLinkSnapshot[];
    presenceSnapshots: PresenceSnapshot[];
  }> {
    const { endpoint, identity } = await requireDaemon(this.options.rootDir);
    if (endpoint.instanceId === previousInstanceId) {
      throw new Error('REMOTE_DAEMON_AWAITING_RESTART');
    }
    this.intentionalDisconnect = false;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(endpoint.wsUrl);
      const api = new DaemonApiChannel(ws);
      this.ws = ws;
      this.api = api;
      this.connected = false;
      this.revokeScope = undefined;
      this.legacyRevoke = false;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error('REMOTE_DAEMON_HANDSHAKE_TIMEOUT'));
        }
      }, 5_000);
      timer.unref?.();

      const sendHello = () => {
        const hello: UpstreamToDaemonMessage = {
          type: 'hello',
          protocolVersion: REMOTE_DAEMON_BRIDGE_PROTOCOL_VERSION,
          kind: this.options.kind,
          appVersion: this.options.appVersion,
          pid: process.pid,
          ...(this.options.desktopStandby ? { desktopStandby: true } : {}),
          ...(this.options.loadDesktopVideoIce ? { desktopVideoIce: true } : {}),
          ...(this.options.capabilities?.length ? { capabilities: [...this.options.capabilities] } : {}),
        };
        ws.send(JSON.stringify(hello));
      };

      const onMessage = (data: WebSocket.RawData) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const msg = parsed as DaemonToUpstreamMessage;
        if (msg.type === 'welcome') {
          clearTimeout(timer);
          if (this.ws !== ws) {
            ws.close();
            return reject(new Error('REMOTE_DAEMON_CONNECTION_REPLACED'));
          }
          if (msg.instanceId !== endpoint.instanceId) {
            ws.close();
            return reject(new Error('REMOTE_DAEMON_INSTANCE_MISMATCH'));
          }
          this.desktopSession = msg.desktopSession;
          if (this.options.desktopStandby && !this.desktopSession) {
            ws.close();
            reject(new Error('REMOTE_DAEMON_STANDBY_UNSUPPORTED'));
            return;
          }
          this.revokeScope = 'revokeScope' in msg && typeof msg.revokeScope === 'string' ? msg.revokeScope : undefined;
          this.revision = 0;
          this.durableRevocation = msg.durableRevocation === true;
          this.legacyRevoke = !('revokeScope' in msg) && !('durableRevocation' in msg);
          this.connected = true;
          this.daemonVersion = msg.daemonVersion;
          this.activeRemoteDesktop = msg.activeRemoteDesktop;
          this.upgradeSnapshot = msg.upgrade;
          this.connectionEpoch = typeof msg.connectionEpoch === 'number' ? msg.connectionEpoch : 0;
          this.daemonSupportsOutboundPreSendCheck = msg.outboundPreSendCheck === true;
          this.inboundLinks.clear();
          for (const link of msg.inboundLinks ?? []) {
            this.inboundLinks.set(link.srcDeviceId, link);
          }
          this.presenceSnapshots.clear();
          for (const snap of msg.presenceSnapshots ?? []) {
            this.presenceSnapshots.set(snap.deviceId, snap);
          }
          if (!settled) {
            settled = true;
            resolve({
              daemonVersion: msg.daemonVersion,
              instanceId: msg.instanceId,
              activeRemoteDesktop: msg.activeRemoteDesktop,
              upgrade: msg.upgrade,
              connectionEpoch: this.connectionEpoch,
              inboundLinks: this.currentInboundLinks,
              presenceSnapshots: this.currentPresenceSnapshots,
            });
          }
          return;
        }
        if (msg.type === 'api-response') {
          api.settle(msg);
          return;
        }
        if (msg.type === 'inbound-link-accepted') {
          this.connectionEpoch = Math.max(this.connectionEpoch, msg.link.connectionEpoch);
          this.inboundLinks.set(msg.link.srcDeviceId, msg.link);
          this.options.onInboundLinkAccepted?.(msg.link);
          return;
        }
        if (msg.type === 'inbound-link-closed') {
          const existing = this.inboundLinks.get(msg.srcDeviceId);
          if (
            existing &&
            existing.connectionEpoch === msg.connectionEpoch &&
            existing.linkGeneration === msg.linkGeneration
          ) {
            this.inboundLinks.delete(msg.srcDeviceId);
          }
          this.options.onInboundLinkClosed?.(msg);
          return;
        }
        if (msg.type === 'peer-presence') {
          this.presenceSnapshots.set(msg.snapshot.deviceId, msg.snapshot);
          this.options.onPeerPresence?.(msg.snapshot);
          return;
        }
        if (msg.type === 'remote-push') {
          this.options.onRemotePush?.({
            srcDeviceId: msg.srcDeviceId,
            channel: msg.channel,
            payload: msg.payload,
            ...(msg.ownerStamp ? { ownerStamp: msg.ownerStamp } : {}),
            ...(typeof msg.id === 'string' && msg.id ? { id: msg.id } : {}),
          });
          return;
        }
        if (msg.type === 'remote-link-close') {
          this.options.onRemoteLinkClose?.({
            srcDeviceId: msg.srcDeviceId,
            reason: msg.reason,
          });
          return;
        }
        if (msg.type === 'outbound-request-written') {
          const waiter = this.pendingOutbound.get(msg.id);
          if (waiter) {
            waiter.requestWritten = true;
            waiter.onRequestWritten?.();
          }
          return;
        }
        if (msg.type === 'outbound-pre-send-check') {
          const waiter = this.pendingOutbound.get(msg.id);
          if (!waiter?.preSend) {
            this.send({
              type: 'outbound-pre-send-check-result',
              checkId: msg.checkId,
              ok: false,
              errorCode: 'LINK_NOT_OPEN',
              error: 'Outbound caller is no longer active',
            });
            return;
          }
          try {
            waiter.preSend();
            waiter.preSendApproved = true;
            waiter.onWriteUncertain?.(true);
            this.send({
              type: 'outbound-pre-send-check-result',
              checkId: msg.checkId,
              ok: true,
            });
          } catch (err) {
            if (!waiter.preSendApproved) waiter.preSendRefusedBeforeApproval = true;
            this.send({
              type: 'outbound-pre-send-check-result',
              checkId: msg.checkId,
              ok: false,
              ...(err instanceof DeviceLinkError ? { errorCode: err.code } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (msg.type === 'outbound-open-link-result' || msg.type === 'outbound-invoke-result') {
          const waiter = this.pendingOutbound.get(msg.id);
          if (!waiter) return;
          this.pendingOutbound.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.type === 'outbound-invoke-result' && msg.requestWritten === true) waiter.onRequestWritten?.();
          if (msg.type === 'outbound-invoke-result' && msg.requestWritten === false) waiter.onWriteUncertain?.(false);
          const inFlight = msg.type !== 'outbound-invoke-result' || outboundRequestInFlight(waiter, msg.requestWritten);
          if (msg.ok) {
            waiter.resolve(msg.result);
          } else if (typeof msg.errorCode === 'string' && msg.errorCode) {
            waiter.reject(
              Object.assign(new DeviceLinkError(
                msg.errorCode as DeviceLinkErrorCode,
                msg.error || 'REMOTE_DAEMON_OUTBOUND_FAILED',
              ), waiter.onRequestWritten ? { inFlight } : {}),
            );
          } else {
            waiter.reject(waiter.onRequestWritten
              ? Object.assign(new DeviceLinkError('NOT_CONNECTED', msg.error || 'REMOTE_DAEMON_OUTBOUND_FAILED'),
                { inFlight })
              : new Error(msg.error || 'REMOTE_DAEMON_OUTBOUND_FAILED'));
          }
          return;
        }
        if (msg.type === 'remote-desktop-changed') {
          this.activeRemoteDesktop = msg.active;
          this.options.onRemoteDesktopChanged?.(msg.active);
          return;
        }
        if (msg.type === 'upgrade-state-changed') {
          this.upgradeSnapshot = msg.upgrade;
          this.options.onUpgradeStateChanged?.(msg.upgrade);
          return;
        }
        if (msg.type === 'edge-state-changed') {
          this.edgeState = msg.edge;
          if (!msg.edge.connected) {
            this.inboundLinks.clear();
            this.presenceSnapshots.clear();
          }
          this.options.onEdgeStateChanged?.(msg.edge);
          return;
        }
        if (msg.type === 'invoke') {
          void this.handleInvoke(msg.id, msg.srcDeviceId, msg.channel, msg.args);
        }
      };

      authenticateDaemon(ws, identity).then(() => {
        if (this.ws !== ws) return ws.close();
        ws.on('message', onMessage);
        sendHello();
      }, (error: Error) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(error);
      });

      ws.once('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.once('close', (code, reasonBuf) => {
        clearTimeout(timer);
        if (this.ws !== ws && this.ws) {
          if (!settled) reject(new Error('REMOTE_DAEMON_CONNECTION_REPLACED'));
          return;
        }
        this.connected = false;
        this.daemonSupportsOutboundPreSendCheck = false;
        this.inboundLinks.clear();
        this.presenceSnapshots.clear();
        this.rejectPendingOutbound('Remote daemon bridge closed');
        if (this.ws === ws) this.ws = null;
        const reason = reasonBuf.toString('utf8') || `code-${code}`;
        if (!settled) {
          settled = true;
          reject(new Error(`REMOTE_DAEMON_CLOSED_BEFORE_WELCOME: ${reason}`));
        } else if (!this.intentionalDisconnect) {
          this.options.onDisconnected?.(reason);
        }
      });
    });
  }

  private async handleInvoke(
    id: string,
    srcDeviceId: string,
    channel: string,
    args: unknown[],
  ): Promise<void> {
    try {
      const result = channel === REMOTE_DAEMON_LOAD_VIDEO_ICE
        ? await this.options.loadDesktopVideoIce?.(srcDeviceId)
        : await this.options.onInvoke(srcDeviceId, channel, args);
      this.send({ type: 'invoke-result', id, ok: true, result });
    } catch (err) {
      this.send({
        type: 'invoke-result',
        id,
        ok: false,
        ...(err instanceof DeviceLinkError ? { errorCode: err.code } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private rejectPendingOutbound(message: string): void {
    for (const [id, waiter] of this.pendingOutbound) {
      this.pendingOutbound.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(Object.assign(new DeviceLinkError('NOT_CONNECTED', message),
        waiter.onRequestWritten ? { inFlight: outboundRequestInFlight(waiter) } : {}));
    }
  }

  private sendOutboundRequest<T>(
    message: Extract<UpstreamToDaemonMessage, { type: 'outbound-open-link' | 'outbound-invoke' }>,
    timeoutMs: number,
    preSend?: () => void,
    onRequestWritten?: () => void,
    onWriteUncertain?: (uncertain: boolean) => void,
  ): Promise<T> {
    if (preSend) {
      try {
        preSend();
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (!this.isConnected || !this.ws) {
      return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'Remote daemon bridge is not connected'));
    }
    if (preSend && !this.daemonSupportsOutboundPreSendCheck) {
      return Promise.reject(
        new DeviceLinkError(
          'VERSION_MISMATCH',
          'Remote daemon does not support outbound pre-send authorization checks',
        ),
      );
    }
    const outboundMessage = preSend ? { ...message, requirePreSend: true } : message;
    return new Promise<T>((resolve, reject) => {
      const waitMs = Math.max(timeoutMs + 2_000, 10_000);
      const timer = setTimeout(() => {
          const waiter = this.pendingOutbound.get(outboundMessage.id);
          if (!waiter) return;
          this.pendingOutbound.delete(outboundMessage.id);
          reject(Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'Remote daemon outbound request timed out'),
            onRequestWritten ? { inFlight: outboundRequestInFlight(waiter) } : {}));
      }, waitMs);
      timer.unref?.();
      this.pendingOutbound.set(outboundMessage.id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        ...(preSend ? { preSend } : {}),
        ...(onWriteUncertain ? { onWriteUncertain } : {}),
        ...(onRequestWritten ? { onRequestWritten: (() => {
          let notified = false;
          return () => {
            if (notified) return;
            notified = true;
            try { onRequestWritten(); } catch { }
          };
        })() } : {}),
      });
      try {
        this.ws!.send(JSON.stringify(outboundMessage), (err) => {
          if (!err) return;
          const waiter = this.pendingOutbound.get(outboundMessage.id);
          if (!waiter) return;
          this.pendingOutbound.delete(outboundMessage.id);
          clearTimeout(waiter.timer);
          waiter.reject(Object.assign(new DeviceLinkError('NOT_CONNECTED', err.message),
            onRequestWritten ? { inFlight: outboundRequestInFlight(waiter) } : {}));
        });
      } catch (err) {
        const waiter = this.pendingOutbound.get(outboundMessage.id);
        if (waiter) {
          this.pendingOutbound.delete(outboundMessage.id);
          clearTimeout(waiter.timer);
          waiter.reject(
            Object.assign(new DeviceLinkError('NOT_CONNECTED', err instanceof Error ? err.message : String(err)),
              onRequestWritten ? { inFlight: outboundRequestInFlight(waiter) } : {}),
          );
        }
      }
    });
  }

  openOutboundLink(
    targetDeviceId: string,
    payload: LinkOpenPayload,
    timeoutMs = 30_000,
    options?: { preSend?: () => void },
  ): Promise<LinkAcceptPayload> {
    return this.sendOutboundRequest<LinkAcceptPayload>(
      {
        type: 'outbound-open-link',
        id: crypto.randomUUID(),
        targetDeviceId,
        payload,
        timeoutMs,
      },
      timeoutMs,
      options?.preSend,
    );
  }

  invokeOutbound(
    targetDeviceId: string,
    payload: InvokePayload,
    timeoutMs = 30_000,
    options?: { preSend?: () => void; onRequestWritten?: () => void; onWriteUncertain?: (uncertain: boolean) => void },
  ): Promise<InvokeResultPayload> {
    return this.sendOutboundRequest<InvokeResultPayload>(
      {
        type: 'outbound-invoke',
        ...(options?.onRequestWritten ? { trackRequestWritten: true } : {}),
        id: crypto.randomUUID(),
        targetDeviceId,
        payload,
        timeoutMs,
      },
      timeoutMs,
      options?.preSend,
      options?.onRequestWritten,
      options?.onWriteUncertain,
    );
  }

  closeOutboundLink(targetDeviceId: string, reason: LinkClosePayload['reason']): void {
    this.send({ type: 'outbound-close-link', targetDeviceId, reason });
  }

  private send(msg: UpstreamToDaemonMessage & { revision?: number }): void {
    if (!this.ws || !this.isConnected) return;
    this.ws.send(JSON.stringify(msg));
  }

  syncSettings(settings: Partial<RemoteDaemonSettings>): void {
    this.send({ type: 'settings-sync', settings });
  }

  syncEdgeConfig(config: RemoteDaemonEdgeConfig): void {
    this.send({ type: 'edge-config-sync', config, revision: ++this.revision });
  }

  private request(path: string, options?: DaemonApiOptions): Promise<DaemonApiResponse> {
    if (!this.api || !this.isConnected) return Promise.reject(new Error('REMOTE_DAEMON_NOT_CONNECTED'));
    return this.api.request(path, options);
  }

  async configureEdge(config: RemoteDaemonEdgeConfig): Promise<RemoteDaemonEdgeState> {
    const res = await this.request('/api/edge/config', {
      method: 'POST', body: { config, scope: this.revokeScope ?? '', revision: ++this.revision },
    });
    if (res.status !== 200) throw new Error(`REMOTE_DAEMON_EDGE_CONFIG_FAILED: ${res.status} ${JSON.stringify(res.body)}`);
    const payload = res.body as { edge: RemoteDaemonEdgeState };
    this.edgeState = payload.edge;
    return payload.edge;
  }

  get revocationId(): string | undefined {
    if (!this.revokeScope) return;
    return crypto.createHash('sha256').update(JSON.stringify([this.revokeScope, this.revision])).digest('hex');
  }

  async reconcileEdgeRevocation(requestId: string): Promise<RevokeReceipt> {
    if (!this.durableRevocation || !/^[a-f0-9]{64}$/.test(requestId)) return { status: 'failed', reason: 'unconfirmed' };
    return this.requestEdgeReceipt({ requestId });
  }

  revokeEdge(reason: RemoteDaemonEdgeRevokeReason): void {
    this.send({ type: 'edge-revoke', reason });
  }

  revokeEdgeAndWait(reason: RemoteDaemonEdgeRevokeReason, options: { receipt: true }): Promise<RevokeReceipt>;
  revokeEdgeAndWait(reason: RemoteDaemonEdgeRevokeReason): Promise<void>;
  async revokeEdgeAndWait(reason: RemoteDaemonEdgeRevokeReason, _options?: { receipt: true }): Promise<void | RevokeReceipt> {
    return this.requestEdgeReceipt({ reason });
  }

  private async requestEdgeReceipt(action: { requestId: string } | { reason: RemoteDaemonEdgeRevokeReason }): Promise<RevokeReceipt> {
    const scope = this.revokeScope;
    const revision = this.revision;
    const socket = this.ws;
    if (!this.isConnected) return { status: 'failed', reason: 'disconnected' };
    try {
      if (!scope) {
        if (this.legacyRevoke && 'reason' in action) this.revokeEdge(action.reason);
        return { status: 'failed', reason: 'unconfirmed' };
      }
      const route = 'requestId' in action ? 'reconcile' : 'revoke';
      const res = await this.request(`/api/edge/${route}`, {
        method: 'POST', timeoutMs: 2000, body: { ...action, scope, revision },
      });
      if (res.status === 409) return { status: 'failed', reason: 'stale_connection' };
      if (res.status === 200) {
        const data = res.body as { scope?: unknown; revision?: unknown; requestId?: unknown; receipt?: RevokeReceipt; edge?: RemoteDaemonEdgeState };
        if (scope !== data.scope || revision !== data.revision || socket !== this.ws ||
            ('requestId' in action && action.requestId !== data.requestId) ||
            !this.isConnected || revision !== this.revision) return { status: 'failed', reason: 'stale_connection' };
        if (data.receipt?.status === 'confirmed') {
          if (data.edge) this.edgeState = data.edge;
          return { status: 'confirmed' };
        }
        if (data.receipt?.status === 'pending_reconcile') return { status: 'pending_reconcile', reason: 'cleanup_failed' };
        if (data.receipt?.reason === 'marker_failed') return { status: 'failed', reason: 'marker_failed' };
      }
    } catch {
      return { status: 'failed', reason: socket === this.ws && this.isConnected ? 'unconfirmed' : 'stale_connection' };
    }
    return { status: 'failed', reason: 'unconfirmed' };
  }

  sendPush(
    targetDeviceId: string,
    channel: string,
    payload: unknown,
    guard?: { connectionEpoch: number; linkGeneration: number },
    ownerStamp?: PushOwnerStamp,
  ): void {
    if (!this.ws || !this.isConnected) return;
    const message: UpstreamToDaemonMessage = {
      type: 'push',
      targetDeviceId,
      channel,
      payload,
      ...(ownerStamp ? { ownerStamp } : {}),
      ...(guard
        ? { connectionEpoch: guard.connectionEpoch, linkGeneration: guard.linkGeneration }
        : {}),
    };
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
      throw new DeviceLinkError(
        'PAYLOAD_TOO_LARGE',
        'push frame exceeds ' + MAX_FRAME_BYTES + ' bytes',
      );
    }
    this.ws.send(text);
  }

  sendNotify(payload: NotifyPayload): boolean {
    if (!this.isConnected) return false;
    this.send({ type: 'notify', payload });
    return true;
  }

  notifyNetworkChanged(): void {
    this.send({ type: 'network-changed' });
  }

  prepareForAppUpgrade(targetAppVersion: string): void {
    this.send({ type: 'prepare-app-upgrade', targetAppVersion });
  }

  async fetchStatus(): Promise<DaemonStatusSnapshot> {
    const res = await this.request('/api/status');
    if (res.status !== 200) throw new Error(`REMOTE_DAEMON_STATUS_FAILED: ${res.status}`);
    return res.body as DaemonStatusSnapshot;
  }

  get isDesktopStandby(): boolean {
    return this.isConnected && Boolean(this.desktopSession);
  }

  private permissionProbe?: {
    time: number;
    result: Promise<{
      capture: boolean;
      control: boolean;
      macSupervisor?: boolean;
      lockState?: 'locked' | 'unlocked' | 'unavailable';
      lockScreenServiceReady?: boolean;
    }>;
  };

  async desktopPermissions() {
    if (!this.isDesktopStandby) throw new Error('REMOTE_DAEMON_NOT_CONNECTED');
    if (!this.permissionProbe || Date.now() - this.permissionProbe.time > 2000) {
      const result = this.request('/api/remote-desktop/permissions', { timeoutMs: 6000 }).then(res => {
        if (res.status !== 200) throw new Error('REMOTE_DAEMON_PERMISSION_CHECK_FAILED');
        const body = res.body as {
          capture: boolean;
          control: boolean;
          macSupervisor?: boolean;
          lockState?: unknown;
          lockScreenServiceReady?: unknown;
        };
        const lockState: 'locked' | 'unlocked' | 'unavailable' | undefined =
          body.lockState === 'locked' || body.lockState === 'unlocked' || body.lockState === 'unavailable'
            ? body.lockState
            : undefined;
        return {
          capture: body.capture === true,
          control: body.control === true,
          ...(body.macSupervisor === true ? { macSupervisor: true } : {}),
          ...(lockState !== undefined ? { lockState } : {}),
          ...(typeof body.lockScreenServiceReady === 'boolean'
            ? { lockScreenServiceReady: body.lockScreenServiceReady }
            : {}),
        };
      });
      this.permissionProbe = { time: Date.now(), result };
    }
    return this.permissionProbe!.result;
  }

  async prepareMacStandby(supervisorPid: number): Promise<boolean> {
    const session = this.desktopSession;
    if (!session || !this.isDesktopStandby || this.activeRemoteDesktop) return false;
    const response = await this.request('/api/remote-desktop/prepare-mac-standby', {
      method: 'POST', timeoutMs: 3000, body: { session, supervisorPid },
    });
    if (response.status !== 200) return false;
    const body = response.body as { ready?: unknown };
    return body.ready === true && session === this.desktopSession && this.isDesktopStandby;
  }

  async requestDesktop(peer: string, request: unknown): Promise<unknown> {
    if (!this.isDesktopStandby) throw new Error('REMOTE_DAEMON_NOT_CONNECTED');
    const response = await this.request('/api/remote-desktop/request', {
      method: 'POST', timeoutMs: 45000, body: { peer, request, session: this.desktopSession },
    });
    const body = response.body as { error?: string; result?: unknown };
    if (response.status !== 200) throw new Error(body.error ?? 'DESKTOP_UNAVAILABLE');
    return body.result;
  }

  async stopRemoteDesktopLease(lease: string): Promise<boolean> {
    const res = await this.request('/api/remote-desktop/stop-lease', {
      method: 'POST', timeoutMs: 5_000, body: { lease },
    });
    if (res.status !== 200) throw new Error(`REMOTE_DAEMON_STOP_DESKTOP_FAILED: ${res.status}`);
    return (res.body as { stopped: boolean }).stopped === true;
  }

  async stageDaemonUpgrade(request: StageUpgradeRequest): Promise<UpgradeStateSnapshot> {
    const res = await this.request('/api/upgrade/stage', {
      method: 'POST', timeoutMs: 10 * 60_000, body: { ...request },
    });
    if (res.status !== 200) throw new Error(`REMOTE_DAEMON_STAGE_FAILED: ${res.status} ${JSON.stringify(res.body)}`);
    const snapshot = res.body as UpgradeStateSnapshot;
    this.upgradeSnapshot = snapshot;
    return snapshot;
  }

  disconnect(): void {
    this.intentionalDisconnect = true;
    this.connected = false;
    this.inboundLinks.clear();
    this.presenceSnapshots.clear();
    this.rejectPendingOutbound('Remote daemon bridge disconnected');
    if (this.ws) {
      this.ws.close(1000, 'client-disconnect');
      this.ws = null;
    }
  }
}
