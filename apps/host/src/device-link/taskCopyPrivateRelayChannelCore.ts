import { createHash, createPrivateKey } from 'node:crypto';
import {
  AgentNetSessionLinks,
  AgentNetWorkerSocket,
  agentNetSessionLane,
} from '@cindy/agent-net';
import {
  AgentNetClient,
  type AgentNetClientTransport,
} from '@cindy/agent-net-relay/client';
import {
  publicBytes,
  verifyCertificate,
  type DeviceCertificate,
  type Identity,
} from '@cindy/agent-net-relay';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  DeviceLinkError,
  FILE_PEER_CHANNEL,
  computeAllowlistHash,
  isProviderSharePeer,
  isRelayPublicKey,
  isScopedPeer,
  isSharedTaskPeer,
  parseFilePeerRequest,
  type DeviceLinkClientOptions,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type WsLike,
} from '@cindy/device-link';
import {
  parseRelaySecrets,
  type ActiveRelay,
  type RelaySecrets,
} from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import { desktopTransferCodec } from '../../../desktop/src/main/device-link/transferCodec.js';
import { isValidTaskMigrationDeviceId, type TaskCopyConnectionIdentity } from './taskCopyTransportCore.ts';
import { readHostRelayConfig } from './selfHostedRelayStateCore.ts';
import { inspectSelfHostedRelayPolicy } from './taskCopyRelayPolicyCore.ts';

const RELAY_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const LINK_OPEN_WAIT_MS = 10_000;
const CONNECT_WAIT_MS = 15_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

export type TaskCopyPrivateRelayCloseReason =
  | 'config'
  | 'disabled'
  | 'owner'
  | 'held'
  | 'delegated'
  | 'settings'
  | 'network'
  | 'error'
  | 'replaced'
  | 'expired';

export type TaskCopyPrivateRelayRouteEvent =
  | { type: 'peer-offline'; relayId: string; generation: number; peer: string }
  | { type: 'disconnected'; relayId: string; generation: number }
  | { type: 'closed'; relayId: string; generation: number; reason: TaskCopyPrivateRelayCloseReason };

export interface TaskCopyPrivateRelayInvokeOptions {
  preSend?: () => void;
  onRequestWritten?: () => void;
  cancelWait?: AbortSignal;
  noResultCache?: boolean;
  background?: boolean;
  diagnosticSource?: 'main' | 'mobile' | 'renderer';
}

export interface TaskCopyPrivateRelayConnection {
  readonly relayId: string;
  readonly baseUrl: string;
  readonly ownerPublicKey: string;
  readonly deviceId: string;
  readonly generation: number;
  isUsable(): boolean;
  isPeerOnline(peer: string): boolean;
  isPeerKnown(peer: string): boolean;
  isLinkReady(peer: string): boolean;
  needsLinkRecovery(peer: string): boolean;
  isOutboundExplicitlyClosed(peer: string): boolean;
  connectionIdentity(peer: string, direction: 'outbound' | 'inbound'): TaskCopyConnectionIdentity;
  invokeRaw(
    deviceId: string,
    payload: InvokePayload,
    timeoutMs: number,
    options: TaskCopyPrivateRelayInvokeOptions,
  ): Promise<InvokeResultPayload>;
  openLink(peer: string, preSend?: () => void): Promise<void>;
  onPeerOffline(listener: (peer: string) => void): () => void;
  onDisconnected(listener: () => void): () => void;
  onClosed(listener: (reason: TaskCopyPrivateRelayCloseReason) => void): () => void;
}

export interface TaskCopyPrivateRelayInspection {
  state: 'none' | 'active' | 'unreadable';
  relayId?: string;
  baseUrl?: string;
  connection: TaskCopyPrivateRelayConnection | null;
  targetOnline: boolean | null;
}

export interface TaskCopyPrivateRelayPort {
  inspect(ownerId: string, peer: string | null): TaskCopyPrivateRelayInspection;
  onRouteEvent(listener: (event: TaskCopyPrivateRelayRouteEvent) => void): () => void;
}

export interface TaskCopyPrivateRelayRuntimePorts {
  officialAgentNetBase(): string | null;
  readRelaySecrets(ownerId: string, relayId: string, assertCurrent: () => void): Promise<string | null>;
  workerFile(): string | URL | null;
  coreModule(): Promise<WebAssembly.Module>;
  fetch: typeof fetch;
  createWebSocket(url: string, options: { headers?: Record<string, string>; maxPayload?: number; authorization?: string }): Promise<unknown>;
}

export interface TaskCopyPrivateRelayManagerPorts {
  profileDir: string;
  current(): boolean;
  ownerId(): string | null;
  selfDeviceId(): string | null;
  remoteControlEnabled(): boolean;
  canRegister(): boolean;
  isHeld(): boolean;
  delegatedToDaemon(): boolean;
  appVersion(): string;
  deviceName(): string;
  log: {
    debug(...args: unknown[]): void;
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
  now?(): number;
  runtime: TaskCopyPrivateRelayRuntimePorts;
}

interface ValidatedIdentity {
  identity: Identity;
  certificate: DeviceCertificate;
  rootPublicKey: string;
}

interface InternalConnection extends TaskCopyPrivateRelayConnection {
  readonly ownerId: string;
  readonly subject: string;
  readonly selfDeviceId: string;
  readonly networkId: string;
  readonly role: ActiveRelay['role'];
  readonly configFingerprint: string;
  readonly socket?: AgentNetWorkerSocket;
  readonly client?: DeviceLinkClient;
  readonly sessionLinks?: AgentNetSessionLinks;
  matches(active: ActiveRelay, ownerId: string, selfDeviceId: string): boolean;
  emitPeerOffline(peer: string): void;
}

type ManagedConnection = InternalConnection & {
  close(reason: TaskCopyPrivateRelayCloseReason): void;
  start(): Promise<void>;
};

function normalizeBaseUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return null;
    return value.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function isOrdinaryPeer(peer: unknown): peer is string {
  return isValidTaskMigrationDeviceId(peer)
    && !isScopedPeer(peer)
    && !isSharedTaskPeer(peer)
    && !isProviderSharePeer(peer);
}

function parseIdentity(active: ActiveRelay, ownerId: string, selfDeviceId: string, secrets: RelaySecrets): ValidatedIdentity {
  const stored = secrets.agentNet;
  if (!stored || stored.version !== 2 || typeof stored !== 'object') throw new Error('PRIVATE_RELAY_IDENTITY_MISSING');
  const signingPem = stored.signingPrivateKey;
  const transportPem = stored.transportPrivateKey;
  const rootPublicKey = stored.rootPublicKey;
  const certificate = stored.certificate;
  if (typeof signingPem !== 'string' || !signingPem
    || typeof transportPem !== 'string' || !transportPem
    || typeof rootPublicKey !== 'string' || !isRelayPublicKey(rootPublicKey)
    || !certificate || typeof certificate !== 'object') {
    throw new Error('PRIVATE_RELAY_IDENTITY_INVALID');
  }
  if (rootPublicKey !== active.ownerPublicKey) throw new Error('PRIVATE_RELAY_ROOT_MISMATCH');
  if (certificate.v !== 2
    || certificate.networkId !== `private:${active.relayId}`
    || certificate.subject !== ownerId
    || certificate.deviceId !== active.deviceId
    || certificate.deviceId !== selfDeviceId
    || certificate.role !== active.role
    || !Number.isSafeInteger(certificate.expiresAt)
    || certificate.expiresAt <= Date.now()
    || !verifyCertificate(rootPublicKey, certificate)) {
    throw new Error('PRIVATE_RELAY_CERTIFICATE_INVALID');
  }
  let identity: Identity;
  try {
    const signingPrivateKey = createPrivateKey(signingPem);
    const transportPrivateKey = createPrivateKey(transportPem);
    identity = {
      deviceId: certificate.deviceId,
      signingPrivateKey,
      transportPrivateKey,
      signingKey: publicBytes(signingPrivateKey),
      transportKey: publicBytes(transportPrivateKey),
    };
  } catch {
    throw new Error('PRIVATE_RELAY_IDENTITY_INVALID');
  }
  if (identity.signingKey !== certificate.signingKey || identity.transportKey !== certificate.transportKey) {
    throw new Error('PRIVATE_RELAY_IDENTITY_MISMATCH');
  }
  return { identity, certificate, rootPublicKey };
}

function isTaskCopyFilePeerRequest(raw: unknown): boolean {
  let request;
  try { request = parseFilePeerRequest(raw); } catch { return false; }
  if (request.action === 'caps' || request.action === 'stream-open') return request.purpose === 'task-copy';
  return request.action === 'stream-rpc' || request.action === 'attachment' || request.action === 'close';
}

function errorCode(error: unknown): string {
  const record = error && typeof error === 'object' ? error as { code?: unknown } : null;
  if (record && typeof record.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(record.code)) return record.code;
  const message = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z][A-Z0-9_]{1,63})(?::|\b)/.exec(message);
  return match?.[1] ?? 'FILE_PEER_UNAVAILABLE';
}

function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 240);
}

type InvokeWireErrorCode = Extract<InvokeResultPayload, { ok: false }>['error']['code'];

function invokeWireErrorCode(code: string): InvokeWireErrorCode {
  if (code === 'ACCESS_REVOKED' || code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_OFFLINE'
    || code === 'INVOKE_TIMEOUT' || code === 'LINK_NOT_OPEN' || code === 'NOT_CONNECTED'
    || code === 'BACKPRESSURE' || code === 'REMOTE_DISABLED') return code;
  return 'IPC_ERROR';
}

export function schedulePrivateRelayExpiry(expiresAt: number, now: () => number, expire: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function check() {
    const remaining = expiresAt - now();
    if (remaining <= 0) return expire();
    timer = setTimeout(check, Math.min(2_147_483_647, remaining));
    timer.unref?.();
  }
  check();
  return () => clearTimeout(timer);
}

export function createHostTaskCopyPrivateRelayManager(ports: TaskCopyPrivateRelayManagerPorts) {
  const now = ports.now ?? Date.now;
  let stopped = false;
  let nextGeneration = 0;
  let connection: ManagedConnection | null = null;
  let connecting: Promise<void> | null = null;
  let connectingFingerprint: string | null = null;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let lastWarning: { fingerprint: string; code: string } | null = null;
  let lastFailedFingerprint: string | null = null;
  let inboundHandler: ((peer: string, raw: unknown, relayId: string, generation: number) => Promise<unknown>) | null = null;
  const routeListeners = new Set<(event: TaskCopyPrivateRelayRouteEvent) => void>();

  function emitRouteEvent(event: TaskCopyPrivateRelayRouteEvent): void {
    for (const listener of [...routeListeners]) {
      try { listener(event); } catch (error) { ports.log.warn('private relay route listener failed', error); }
    }
  }

  function clearRetry(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function shouldRun(ownerId: string | null, selfDeviceId: string | null): boolean {
    return !stopped
      && ports.current()
      && !!ownerId
      && !!selfDeviceId
      && ports.remoteControlEnabled()
      && ports.canRegister()
      && !ports.isHeld()
      && !ports.delegatedToDaemon();
  }

  function activeFingerprint(active: ActiveRelay, ownerId: string, selfDeviceId: string, officialBase: string | null): string {
    return createHash('sha256').update(JSON.stringify([
      ownerId,
      selfDeviceId,
      active.relayId,
      normalizeBaseUrl(active.baseUrl),
      active.role,
      active.origin,
      active.deviceId,
      active.ownerPublicKey,
      officialBase ? normalizeBaseUrl(officialBase) : null,
    ])).digest('hex');
  }

  function isOfficialAddress(baseUrl: string): boolean {
    const official = ports.runtime.officialAgentNetBase();
    const normalized = normalizeBaseUrl(baseUrl);
    const officialNormalized = official ? normalizeBaseUrl(official) : null;
    return Boolean(normalized && officialNormalized && normalized === officialNormalized);
  }

  function scheduleRetry(fingerprint: string): void {
    if (stopped || retryTimer) return;
    lastFailedFingerprint = fingerprint;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retryAttempt);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      lastFailedFingerprint = null;
      sync();
    }, delay);
    retryTimer.unref?.();
  }

  function closeCurrent(reason: TaskCopyPrivateRelayCloseReason): void {
    const current = connection;
    if (!current) return;
    current.close(reason);
  }

  function handleClosed(target: ManagedConnection, reason: TaskCopyPrivateRelayCloseReason): void {
    if (connection === target) connection = null;
    emitRouteEvent({ type: 'closed', relayId: target.relayId, generation: target.generation, reason });
    if (reason === 'replaced') {
      lastFailedFingerprint = target.configFingerprint;
      return;
    }
    if (reason === 'config' || reason === 'disabled' || reason === 'owner' || reason === 'held'
      || reason === 'delegated' || reason === 'settings' || stopped) {
      return;
    }
    const ownerId = ports.ownerId();
    const selfDeviceId = ports.selfDeviceId();
    if (!shouldRun(ownerId, selfDeviceId)) return;
    if (reason === 'expired') retryAttempt = 0;
    scheduleRetry(target.configFingerprint);
  }

  function createConnection(params: {
    active: ActiveRelay;
    ownerId: string;
    selfDeviceId: string;
    validated: ValidatedIdentity;
    baseUrl: string;
    fingerprint: string;
    generation: number;
  }): ManagedConnection {
    const { active, ownerId, selfDeviceId, validated, baseUrl, fingerprint, generation } = params;
    const networkId = `private:${active.relayId}`;
    const connectedAt = new Map<string, number>();
    const livePaths = new Set<string>();
    const peerOfflineListeners = new Set<(peer: string) => void>();
    const disconnectedListeners = new Set<() => void>();
    const closedListeners = new Set<(reason: TaskCopyPrivateRelayCloseReason) => void>();
    let socket: AgentNetWorkerSocket | null = null;
    let client: DeviceLinkClient | null = null;
    let sessionLinks: AgentNetSessionLinks | null = null;
    let relayUp = false;
    let helloOnline = false;
    let closed = false;
    let closeEpoch = 0;
    let cancelExpiry: (() => void) | undefined;
    let offFrame: (() => void) | null = null;
    let offRoute: (() => void) | null = null;
    let offInbound: (() => void) | null = null;
    let offAccepted: (() => void) | null = null;
    const outboundLinkEpochs = new Map<string, number>();
    const inboundLinkEpochs = new Map<string, number>();
    const bumpLinkEpoch = (epochs: Map<string, number>, peer: string): void => {
      epochs.set(peer, (epochs.get(peer) ?? 0) + 1);
    };

    const emitPeerOffline = (peer: string): void => {
      if (closed) return;
      for (const listener of [...peerOfflineListeners]) {
        try { listener(peer); } catch (error) { ports.log.warn('private relay peer offline listener failed', error); }
      }
      emitRouteEvent({ type: 'peer-offline', relayId: active.relayId, generation, peer });
    };

    const emitDisconnected = (): void => {
      if (closed) return;
      for (const listener of [...disconnectedListeners]) {
        try { listener(); } catch (error) { ports.log.warn('private relay disconnect listener failed', error); }
      }
      emitRouteEvent({ type: 'disconnected', relayId: active.relayId, generation });
    };

    const sendInvokeError = (peer: string, requestId: string, code: string, message: string): void => {
      try {
        const wireCode = invokeWireErrorCode(code);
        sessionLinks?.sendInvokeResult(peer, requestId, {
          ok: false,
          error: { code: wireCode, message: wireCode === code ? message : `${code}: ${message}` },
        });
      } catch { }
    };

    const handleInvoke = async (peer: string, requestId: string, payload: InvokePayload): Promise<void> => {
      if (!allowedPeer(peer)) {
        sendInvokeError(peer, requestId, 'ACCESS_REVOKED', 'Private relay peer is not an ordinary device on this account');
        return;
      }
      if (payload.channel !== FILE_PEER_CHANNEL) {
        sendInvokeError(peer, requestId, 'CHANNEL_NOT_ALLOWED', 'Private relay channel only permits task-copy FILE_PEER_CHANNEL requests');
        return;
      }
      const raw = Array.isArray(payload.args) && payload.args.length === 1 ? payload.args[0] : null;
      if (!isTaskCopyFilePeerRequest(raw)) {
        sendInvokeError(peer, requestId, 'CHANNEL_NOT_ALLOWED', 'Private relay channel only permits task-copy FILE_PEER_CHANNEL requests');
        return;
      }
      if (!inboundHandler) {
        sendInvokeError(peer, requestId, 'FILE_PEER_UNAVAILABLE', 'Task attachment inbound handler is unavailable');
        return;
      }
      try {
        const result = await inboundHandler(peer, raw, active.relayId, generation);
        if (!closed) sessionLinks?.sendInvokeResult(peer, requestId, { ok: true, result });
      } catch (error) {
        if (!closed) sendInvokeError(peer, requestId, errorCode(error), errorDetail(error));
      }
    };

    const allowedPeer = (peer: string): boolean => {
      if (!isOrdinaryPeer(peer) || !socket || closed || !shouldRun(ownerId, selfDeviceId)
        || validated.certificate.expiresAt <= now()) return false;
      const certificate = socket.certificateFor(peer);
      return Boolean(certificate
        && certificate.deviceId === peer
        && certificate.networkId === networkId
        && certificate.subject === ownerId
        && verifyCertificate(validated.rootPublicKey, certificate));
    };

    const acceptLinkOpen = (peer: string, requestId: string): void => {
      if (!allowedPeer(peer) || !sessionLinks) {
        try { sessionLinks?.closeLink(peer, 'revoked', 'inbound'); } catch { }
        return;
      }
      try {
        const accepted: LinkAcceptPayload = {
          appVersion: ports.appVersion(),
          allowlistHash: computeAllowlistHash(),
          capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        };
        sessionLinks.sendLinkAccept(peer, requestId, accepted);
        bumpLinkEpoch(inboundLinkEpochs, peer);
      } catch (error) {
        ports.log.warn('private relay inbound link-open accept failed', error);
      }
    };

    const handleFrame = (env: Envelope): void => {
      if (closed) return;
      if (env.kind === 'link-open' && env.src && env.id) {
        acceptLinkOpen(env.src, env.id);
        return;
      }
      if (env.kind === 'link-close' && env.src) {
        bumpLinkEpoch(inboundLinkEpochs, env.src);
        emitPeerOffline(env.src);
        return;
      }
      if (env.kind === 'invoke' && env.src && env.id && env.payload) {
        void handleInvoke(env.src, env.id, env.payload as InvokePayload);
      }
    };

    const close = (reason: TaskCopyPrivateRelayCloseReason): void => {
      if (closed) return;
      closed = true;
      closeEpoch += 1;
      relayUp = false;
      helloOnline = false;
      cancelExpiry?.();
      cancelExpiry = undefined;
      try { offFrame?.(); } catch { }
      try { offRoute?.(); } catch { }
      try { offInbound?.(); } catch { }
      try { offAccepted?.(); } catch { }
      offFrame = null;
      offRoute = null;
      offInbound = null;
      offAccepted = null;
      try { client?.stop(); } catch { }
      try { socket?.terminate(); } catch { }
      for (const listener of [...closedListeners]) {
        try { listener(reason); } catch (error) { ports.log.warn('private relay close listener failed', error); }
      }
      handleClosed(instance, reason);
    };

    const instance = {
      relayId: active.relayId,
      baseUrl,
      ownerPublicKey: active.ownerPublicKey,
      deviceId: active.deviceId,
      generation,
      ownerId,
      subject: ownerId,
      selfDeviceId,
      networkId,
      role: active.role,
      configFingerprint: fingerprint,
      get socket() { return socket ?? undefined; },
      get client() { return client ?? undefined; },
      get sessionLinks() { return sessionLinks ?? undefined; },
      matches(other: ActiveRelay, otherOwnerId: string, otherSelfDeviceId: string): boolean {
        return otherOwnerId === ownerId
          && otherSelfDeviceId === selfDeviceId
          && other.relayId === active.relayId
          && normalizeBaseUrl(other.baseUrl) === baseUrl
          && other.ownerPublicKey === active.ownerPublicKey
          && other.deviceId === active.deviceId
          && other.role === active.role;
      },
      isUsable(): boolean {
        return !closed && validated.certificate.expiresAt > now() && helloOnline && relayUp && socket?.relayConnected() === true && client?.getStatus() === 'online';
      },
      isPeerOnline(peer: string): boolean {
        return this.isUsable() && allowedPeer(peer) && socket!.supports(peer);
      },
      isPeerKnown(peer: string): boolean {
        return this.isUsable() && socket!.knowsPeer(peer);
      },
      isLinkReady(peer: string): boolean {
        return this.isUsable() && sessionLinks!.isLinkReady(peer);
      },
      needsLinkRecovery(peer: string): boolean {
        return !closed && (sessionLinks?.needsLinkRecovery(peer) ?? false);
      },
      isOutboundExplicitlyClosed(peer: string): boolean {
        return closed || (sessionLinks?.isOutboundExplicitlyClosed(peer) ?? false);
      },
      connectionIdentity(peer: string, direction: 'outbound' | 'inbound'): TaskCopyConnectionIdentity {
        const linkEpoch = direction === 'outbound'
          ? outboundLinkEpochs.get(peer) ?? 0
          : inboundLinkEpochs.get(peer) ?? 0;
        return {
          connection: instance,
          connectionEpoch: generation,
          peerLinkGeneration: linkEpoch,
          ...(direction === 'inbound' ? { inboundLinkEpoch: linkEpoch } : {}),
          closeEpoch,
        };
      },
      async invokeRaw(
        deviceId: string,
        payload: InvokePayload,
        timeoutMs: number,
        options: TaskCopyPrivateRelayInvokeOptions,
      ): Promise<InvokeResultPayload> {
        if (!sessionLinks || !this.isUsable()) throw new DeviceLinkError('NOT_CONNECTED', 'private relay channel is not connected');
        return sessionLinks.invoke(deviceId, payload, timeoutMs, {
          ...(options.preSend ? { preSend: options.preSend } : {}),
          ...(options.onRequestWritten ? { onRequestWritten: options.onRequestWritten } : {}),
          ...(options.cancelWait ? { cancelWhileQueued: options.cancelWait } : {}),
          ...(options.noResultCache !== undefined ? { noResultCache: options.noResultCache } : {}),
          ...(options.background !== undefined ? { background: options.background } : {}),
          ...(options.diagnosticSource ? { diagnosticSource: options.diagnosticSource } : {}),
        });
      },
      async openLink(peer: string, preSend?: () => void): Promise<void> {
        if (!sessionLinks || !socket || !this.isUsable()) throw new DeviceLinkError('NOT_CONNECTED', 'private relay channel is not connected');
        if (!this.isPeerOnline(peer)) throw new DeviceLinkError('DEVICE_OFFLINE', 'private relay target is offline');
        preSend?.();
        const deadline = performance.now() + LINK_OPEN_WAIT_MS;
        let connectTriggered = false;
        while (!sessionLinks.available(peer)) {
          if (closed || !this.isUsable()) throw new DeviceLinkError('NOT_CONNECTED', 'private relay channel closed');
          if (!this.isPeerOnline(peer)) throw new DeviceLinkError('DEVICE_OFFLINE', 'private relay target is offline');
          if (!connectTriggered) {
            connectTriggered = true;
            void socket.connectSession(peer).catch(() => false);
          }
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          await sessionLinks.awaitSession(peer, Math.min(150, remaining));
          preSend?.();
        }
        if (!sessionLinks.available(peer)) throw new DeviceLinkError('INVOKE_TIMEOUT', 'Agent-Net session was not established');
        const accepted = await sessionLinks.openLink(peer, {
          controllerName: ports.deviceName(),
          protocolVersion: 1,
          appVersion: ports.appVersion(),
          capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        }, undefined, preSend ? { preSend } : undefined);
        if (!accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1)) {
          try { sessionLinks.closeLink(peer, 'user', 'outbound'); } catch { }
          throw new Error('[UNSUPPORTED_CAPABILITY] remote device does not support background links');
        }
        preSend?.();
      },
      onPeerOffline(listener: (peer: string) => void): () => void {
        peerOfflineListeners.add(listener);
        return () => { peerOfflineListeners.delete(listener); };
      },
      onDisconnected(listener: () => void): () => void {
        disconnectedListeners.add(listener);
        return () => { disconnectedListeners.delete(listener); };
      },
      onClosed(listener: (reason: TaskCopyPrivateRelayCloseReason) => void): () => void {
        closedListeners.add(listener);
        return () => { closedListeners.delete(listener); };
      },
      emitPeerOffline,
      close,
    } as ManagedConnection;

    const assertCurrent = (): void => {
      if (closed || connection !== instance) throw new Error('PRIVATE_RELAY_CONNECTION_SUPERSEDED');
      if (!shouldRun(ownerId, selfDeviceId)) throw new Error('PRIVATE_RELAY_CONNECTION_DISABLED');
      if (ports.ownerId() !== ownerId || ports.selfDeviceId() !== selfDeviceId) throw new Error('PRIVATE_RELAY_OWNER_CHANGED');
    };

    instance.start = async (): Promise<void> => {
      try {
        if (isOfficialAddress(baseUrl)) throw new Error('PRIVATE_RELAY_OFFICIAL_ADDRESS');
        const agentNetClient = new AgentNetClient(baseUrl, validated.identity, validated.certificate, validated.rootPublicKey,
          undefined, {
            ownerPinnedHttp: true,
            fetch: ports.runtime.fetch,
            createWebSocket: ports.runtime.createWebSocket as unknown as AgentNetClientTransport['createWebSocket'],
            now,
          });
        const module = await ports.runtime.coreModule();
        assertCurrent();
        const workerFile = ports.runtime.workerFile();
        if (!workerFile) throw new Error('PRIVATE_RELAY_WORKER_MISSING');
        const log = {
          debug(...args: unknown[]) { ports.log.debug(...args); },
          info(...args: unknown[]) { ports.log.info(...args); },
          warn(...args: unknown[]) { ports.log.warn(...args); },
          error(...args: unknown[]) { ports.log.error(...args); },
        } satisfies DeviceLinkClientOptions['logger'];
        const opened = await AgentNetWorkerSocket.open({
          workerFile,
          client: agentNetClient,
          assertCurrent,
          module,
          userId: ownerId,
          udp: false,
          lanDiscovery: false,
          log,
          onRelayClosed() {
            if (closed) return;
            relayUp = false;
            emitDisconnected();
          },
          onRelayReplaced() {
            if (!closed) queueMicrotask(() => close('replaced'));
          },
          onPathChanged(deviceId, route) {
            if (closed) return;
            if (route) {
              livePaths.add(deviceId);
              connectedAt.set(deviceId, performance.now());
            } else {
              connectedAt.delete(deviceId);
              if (livePaths.delete(deviceId)) emitPeerOffline(deviceId);
            }
          },
        });
        if (closed) { opened.terminate(); return; }
        socket = opened;
        relayUp = opened.relayConnected();
        opened.on('relay', (up: boolean) => {
          if (closed) return;
          relayUp = up;
          if (!up) emitDisconnected();
        });
        opened.once('close', () => { if (!closed) close('network'); });
        const linkClient = new DeviceLinkClient({
          getWsUrl: () => baseUrl,
          getToken: async () => 'private-relay',
          getHello: () => ({
            deviceName: ports.deviceName(),
            platform: process.platform,
            appVersion: ports.appVersion(),
            remoteControlEnabled: ports.remoteControlEnabled(),
            remoteDesktopEnabled: false,
            busy: false,
          }),
          createWebSocket: async () => opened as unknown as WsLike,
          logger: log,
          reliablePeerTransport: () => false,
          peerResetReadRetry: false,
          transferCodec: desktopTransferCodec,
        });
        client = linkClient;
        const links = new AgentNetSessionLinks({
          session: peer => opened.session(peer),
          connectionEpoch: () => generation,
          connect: peer => opened.connectSession(peer),
          agentNetPeer: (peer) => {
            if (!opened.knowsPeer(peer) && !opened.supports(peer)) return null;
            return opened.supports(peer) ? 'online' : 'offline';
          },
          selfDeviceId: () => linkClient.getSelfDeviceId(),
          transferCodec: desktopTransferCodec,
          path: peer => opened.pathTo(peer) ?? null,
          rttMs: peer => opened.peerSnapshot(peer)?.rttMs ?? null,
          connectedAt: peer => connectedAt.get(peer) ?? null,
          onRelayStall: () => opened.relayStalled(),
          onSessionClosed: (peer) => { emitPeerOffline(peer); },
          log,
        });
        sessionLinks = links;
        opened.useSessions({ laneFor: agentNetSessionLane, handlers: peer => links.handlers(peer) });
        offFrame = links.onFrame(handleFrame);
        offRoute = links.onPeerRouteStateChanged(change => {
          if (change.state === 'offline') emitPeerOffline(change.deviceId);
        });
        offInbound = links.onInboundPeerReleased(peer => {
          bumpLinkEpoch(inboundLinkEpochs, peer);
          emitPeerOffline(peer);
        });
        offAccepted = links.onPeerStreamAccepted(peer => bumpLinkEpoch(outboundLinkEpochs, peer));
        linkClient.start();
        await linkClient.waitUntilOnline(CONNECT_WAIT_MS);
        if (closed) throw new Error('PRIVATE_RELAY_CONNECTION_CLOSED');
        const deadline = performance.now() + CONNECT_WAIT_MS;
        while (!opened.relayConnected() && !closed && performance.now() < deadline) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            timer.unref?.();
          });
        }
        if (!opened.relayConnected()) throw new Error('PRIVATE_RELAY_NOT_CONNECTED');
        if (linkClient.getSelfDeviceId() !== active.deviceId) throw new Error('PRIVATE_RELAY_DEVICE_MISMATCH');
        helloOnline = true;
        relayUp = true;
        cancelExpiry = schedulePrivateRelayExpiry(validated.certificate.expiresAt, now, () => close('expired'));
      } catch (error) {
        if (!closed) close('error');
        throw error;
      }
    };

    return instance;
  }

  function inspect(ownerId: string, peer: string | null): TaskCopyPrivateRelayInspection {
    const policy = inspectSelfHostedRelayPolicy(ports.profileDir, ownerId);
    if (policy.state !== 'active') return { state: policy.state, connection: null, targetOnline: null };
    const base: TaskCopyPrivateRelayInspection = {
      state: 'active',
      ...(policy.relayId ? { relayId: policy.relayId } : {}),
      ...(policy.baseUrl ? { baseUrl: policy.baseUrl } : {}),
      connection: null,
      targetOnline: null,
    };
    const owner = ports.ownerId();
    const selfDeviceId = ports.selfDeviceId();
    if (!owner || owner !== ownerId || !selfDeviceId || !shouldRun(ownerId, selfDeviceId)) return base;
    const config = readHostRelayConfig(ports.profileDir, owner);
    const active = config.active;
    if (!active || active.relayId !== policy.relayId || normalizeBaseUrl(active.baseUrl) !== normalizeBaseUrl(policy.baseUrl ?? '')
      || active.deviceId !== selfDeviceId || isOfficialAddress(active.baseUrl)) return base;
    const current = connection;
    if (!current || !current.matches(active, ownerId, selfDeviceId)) return base;
    const targetOnline = peer ? (current.isUsable() && current.isPeerOnline(peer)) : null;
    return { ...base, connection: current, targetOnline };
  }

  function sync(): void {
    if (stopped) return;
    const ownerId = ports.ownerId();
    const selfDeviceId = ports.selfDeviceId();
    if (!shouldRun(ownerId, selfDeviceId)) {
      attempt += 1;
      connectingFingerprint = null;
      clearRetry();
      retryAttempt = 0;
      lastFailedFingerprint = null;
      lastWarning = null;
      closeCurrent(!ports.current() || (connection !== null && connection.ownerId !== ownerId) ? 'owner'
        : ports.delegatedToDaemon() ? 'delegated'
          : ports.isHeld() ? 'held'
            : 'disabled');
      return;
    }
    if (!ownerId || !selfDeviceId) return;
    const policy = inspectSelfHostedRelayPolicy(ports.profileDir, ownerId);
    if (policy.state !== 'active') {
      attempt += 1;
      connectingFingerprint = null;
      clearRetry();
      retryAttempt = 0;
      lastFailedFingerprint = null;
      lastWarning = null;
      closeCurrent('config');
      return;
    }
    const config = readHostRelayConfig(ports.profileDir, ownerId);
    const active = config.active;
    if (!active || active.relayId !== policy.relayId || normalizeBaseUrl(active.baseUrl) !== normalizeBaseUrl(policy.baseUrl ?? '')
      || active.deviceId !== selfDeviceId || isOfficialAddress(active.baseUrl)) {
      attempt += 1;
      connectingFingerprint = null;
      clearRetry();
      lastFailedFingerprint = null;
      lastWarning = null;
      closeCurrent('config');
      return;
    }
    const officialBase = ports.runtime.officialAgentNetBase();
    const fingerprint = activeFingerprint(active, ownerId, selfDeviceId, officialBase);
    if (connection) {
      if (connection.matches(active, ownerId, selfDeviceId) && connection.configFingerprint === fingerprint) return;
      attempt += 1;
      connectingFingerprint = null;
      closeCurrent('config');
    }
    if (connecting) {
      if (connectingFingerprint === fingerprint) return;
      attempt += 1;
      connectingFingerprint = null;
      connecting = null;
      clearRetry();
    }
    if (lastFailedFingerprint === fingerprint) return;
    if (lastFailedFingerprint !== null && lastFailedFingerprint !== fingerprint) {
      clearRetry();
      retryAttempt = 0;
      lastFailedFingerprint = null;
    }
    const baseUrl = normalizeBaseUrl(active.baseUrl);
    if (!baseUrl) return;
    const generation = ++nextGeneration;
    const token = ++attempt;
    const guard = () => {
      if (stopped || token !== attempt) throw new Error('PRIVATE_RELAY_CONNECTION_SUPERSEDED');
      if (ports.ownerId() !== ownerId || ports.selfDeviceId() !== selfDeviceId || !shouldRun(ownerId, selfDeviceId)) {
        throw new Error('PRIVATE_RELAY_OWNER_CHANGED');
      }
    };
    const work = (async () => {
      guard();
      const plaintext = await ports.runtime.readRelaySecrets(ownerId, active.relayId, guard);
      guard();
      if (!plaintext) throw new Error('PRIVATE_RELAY_SECRET_MISSING');
      let secrets: RelaySecrets | null = null;
      try { secrets = parseRelaySecrets(plaintext); } catch { secrets = null; }
      if (!secrets) throw new Error('PRIVATE_RELAY_SECRET_INVALID');
      const validated = parseIdentity(active, ownerId, selfDeviceId, secrets);
      guard();
      const next = createConnection({
        active, ownerId, selfDeviceId, validated, baseUrl, fingerprint, generation,
      });
      connection = next;
      await next.start();
      if (token !== attempt || connection !== next) throw new Error('PRIVATE_RELAY_CONNECTION_SUPERSEDED');
      retryAttempt = 0;
      lastFailedFingerprint = null;
      lastWarning = null;
      clearRetry();
    })().catch((error) => {
      if (stopped || token !== attempt) return;
      const code = errorCode(error);
      if (lastWarning?.fingerprint !== fingerprint || lastWarning.code !== code) {
        lastWarning = { fingerprint, code };
        ports.log.warn('private relay channel unavailable', code);
      }
      if (connection && connection.generation === generation) {
        const failed = connection;
        connection = null;
        try { failed.close('error'); } catch { }
      }
      if (stopped) return;
      if (lastFailedFingerprint !== fingerprint) {
        scheduleRetry(fingerprint);
      }
    }).finally(() => {
      if (connecting === work) {
        connecting = null;
        connectingFingerprint = null;
      }
    });
    connecting = work;
    connectingFingerprint = fingerprint;
  }

  return {
    inspect,
    sync,
    setInboundHandler(handler: (peer: string, raw: unknown, relayId: string, generation: number) => Promise<unknown>): void {
      inboundHandler = handler;
    },
    invalidate(reason: TaskCopyPrivateRelayCloseReason = 'settings'): void {
      attempt += 1;
      connectingFingerprint = null;
      clearRetry();
      retryAttempt = 0;
      lastFailedFingerprint = null;
      lastWarning = null;
      closeCurrent(reason);
    },
    onRouteEvent(listener: (event: TaskCopyPrivateRelayRouteEvent) => void): () => void {
      routeListeners.add(listener);
      return () => { routeListeners.delete(listener); };
    },
    stop(): void {
      stopped = true;
      attempt += 1;
      clearRetry();
      closeCurrent('owner');
      routeListeners.clear();
    },
    async drain(): Promise<void> {
      if (connecting) await connecting.catch(() => {});
    },
  };
}

export type HostTaskCopyPrivateRelayManager = ReturnType<typeof createHostTaskCopyPrivateRelayManager>;

export function isValidPrivateRelayIdentifier(value: unknown): value is string {
  return typeof value === 'string' && RELAY_ID_PATTERN.test(value);
}
