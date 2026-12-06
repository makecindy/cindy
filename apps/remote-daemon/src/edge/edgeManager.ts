import { createPrivateKey } from 'node:crypto';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import {
  AgentNetSocket,
  type AgentNetAppSocket,
} from '@cindy/agent-net';
import {
  publicBytes,
  verifyCertificate,
  type Identity,
} from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import {
  decodeBase64Url,
  fetchRelayCertificates,
  isRelayPublicKey,
  RelayFrameAuthenticator,
  type DeviceLinkClientOptions,
  type DeviceLinkFrameAuth,
  type NotifyPayload,
  type PushOwnerStamp,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import type {
  RemoteDaemonEdgeConfig,
  RemoteDaemonEdgeRevokeReason,
  RemoteDaemonSettings,
} from '../protocol.js';
import type { RemoteDaemonServer } from './daemonServer.js';
import { DeviceLinkEdge } from './deviceLinkEdge.js';

const FORBIDDEN_REFRESH_TOKEN_KEYS = new Set([
  'refreshtoken',
  'accountrefreshtoken',
  'refresh_token',
  'account_refresh_token',
]);

const RELAY_CERT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const RELAY_CERT_UNKNOWN_SIGNER_MIN_MS = 5_000;

/**
 * Optional encrypted OS credential store port for revocable device-scoped
 * credentials (`agent-net` / `self-hosted-relay`).
 *
 * Security invariant (`docs/dev-rules/credentials-and-local-storage.md`):
 * - NEVER backed by a custom plaintext file.
 * - NEVER stores `delegated-relay` short-lived account tokens or `refreshToken`.
 */
export interface RevocableEdgeCredentialStore {
  read(): Promise<Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' | 'self-hosted-relay' }> | null>;
  write(config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' | 'self-hosted-relay' }>): Promise<void>;
  clear(): Promise<void>;
}

export interface RemoteDaemonEdgeManagerOptions {
  daemon: RemoteDaemonServer;
  credentialStore?: RevocableEdgeCredentialStore;
  openAgentNetSocket?: (client: AgentNetClient) => Promise<AgentNetAppSocket | null>;
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function assertNoRefreshToken(value: unknown, depth = 0): void {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoRefreshToken(item, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_REFRESH_TOKEN_KEYS.has(key.toLowerCase())) {
      throw new Error('DAEMON_REFRESH_TOKEN_FORBIDDEN');
    }
    assertNoRefreshToken(entry, depth + 1);
  }
}

function assertValidUrl(raw: unknown, allowedProtocols: readonly string[], label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`INVALID_EDGE_CONFIG: missing ${label}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`INVALID_EDGE_CONFIG: malformed ${label}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`INVALID_EDGE_CONFIG: unsupported protocol for ${label}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function assertNonEmptyString(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`INVALID_EDGE_CONFIG: missing ${label}`);
  }
  return raw.trim();
}

function sanitizeAgentNetForPersistence(
  config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>,
): Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }> {
  // Never persist memory-only fallback account tokens.
  return {
    mode: 'agent-net',
    deviceName: config.deviceName,
    relayUrl: config.relayUrl,
    certificate: config.certificate,
    rootPublicKey: config.rootPublicKey,
    signingPrivateKey: config.signingPrivateKey,
    transportPrivateKey: config.transportPrivateKey,
    ...(config.fallbackWsUrl ? { fallbackWsUrl: config.fallbackWsUrl } : {}),
    ...(config.fallbackAuthorizationScheme
      ? { fallbackAuthorizationScheme: config.fallbackAuthorizationScheme }
      : {}),
  };
}

function buildAgentNetIdentity(
  config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>,
  nowMs: number,
): Identity {
  const signingPrivateKey = createPrivateKey(config.signingPrivateKey);
  const transportPrivateKey = createPrivateKey(config.transportPrivateKey);
  const cert = config.certificate;
  if (
    !cert ||
    cert.v !== 2 ||
    signingPrivateKey.asymmetricKeyType !== 'ed25519' ||
    transportPrivateKey.asymmetricKeyType !== 'x25519' ||
    !verifyCertificate(config.rootPublicKey, cert, cert.issuedAt) ||
    cert.signingKey !== publicBytes(signingPrivateKey) ||
    cert.transportKey !== publicBytes(transportPrivateKey)
  ) {
    throw new Error('AGENT_NET_IDENTITY_INVALID');
  }
  if (!Number.isFinite(cert.expiresAt) || cert.expiresAt <= nowMs) {
    throw new Error('AGENT_NET_CERTIFICATE_EXPIRED');
  }
  return {
    deviceId: cert.deviceId,
    signingPrivateKey,
    transportPrivateKey,
    signingKey: cert.signingKey,
    transportKey: cert.transportKey,
  };
}

/**
 * Production network edge controller for Cindy Remote Daemon (Scheme B-精简).
 *
 * Security & ownership invariants:
 * - Never accepts, stores, or refreshes account `refreshToken`.
 * - Supports revocable device-scoped authorization (`agent-net` device certificate
 *   or `self-hosted-relay` credential) so remote desktop remains reachable even when
 *   Cindy Desktop / Host exits or restarts.
 * - Supports short-lived memory-only `delegated-relay` access tokens for legacy V1
 *   official relay compatibility across Cindy upgrades; refreshes in place without
 *   interrupting active WebRTC remote desktop sessions.
 * - Immediately tears down the edge, stops active remote desktop, and clears all
 *   credentials on explicit logout, device removal (`4410`), or remote-control revoke.
 */
export class RemoteDaemonEdgeManager {
  private readonly daemon: RemoteDaemonServer;
  private readonly credentialStore?: RevocableEdgeCredentialStore;
  private readonly openAgentNetSocket?: (client: AgentNetClient) => Promise<AgentNetAppSocket | null>;
  private readonly createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private activeEdge: DeviceLinkEdge | null = null;
  /** Connection epoch carried across edge rebuilds so guards from an old edge never match. */
  private connectionEpochFloor = 0;
  private activeConfig: RemoteDaemonEdgeConfig | null = null;
  private activeIssue: string | null = null;
  private legacyIssue: string | null = null;
  private relayFrameAuthTimer: ReturnType<typeof setInterval> | null = null;
  private revokedControllersSnapshot: string[];
  private remoteControlEnabledSnapshot: boolean;
  private remoteDesktopEnabledSnapshot: boolean;
  private disposed = false;

  constructor(options: RemoteDaemonEdgeManagerOptions) {
    this.daemon = options.daemon;
    this.credentialStore = options.credentialStore;
    this.openAgentNetSocket = options.openAgentNetSocket;
    this.createWebSocket = options.createWebSocket;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    const initial = this.daemon.getSettings();
    this.revokedControllersSnapshot = [...initial.revokedControllers];
    this.remoteControlEnabledSnapshot = initial.remoteControlEnabled;
    this.remoteDesktopEnabledSnapshot = initial.remoteDesktopEnabled;
  }

  get edge(): DeviceLinkEdge | null {
    return this.activeEdge;
  }

  get authMode(): RemoteDaemonEdgeConfig['mode'] | null {
    return this.activeConfig?.mode ?? null;
  }

  get issue(): string | null {
    return this.activeIssue;
  }

  /**
   * Boot-time initialization for standalone/service daemon startup:
   * 1. Restores any valid, unexpired revocable device credential from an OS-encrypted store.
   * 2. Or honors explicit headless/service env (`CINDY_REMOTE_DAEMON_EDGE_WS_URL` +
   *    `CINDY_REMOTE_DAEMON_EDGE_TOKEN`) for automated verification / self-hosted setups.
   */
  async startFromEnvOrStore(): Promise<boolean> {
    if (this.disposed || !this.daemon.hasAuthorizationSettings()) return false;
    if (this.credentialStore) {
      try {
        const stored = await this.credentialStore.read();
        if (stored) {
          await this.applyConfig(stored);
          return true;
        }
      } catch {
        /* ignore corrupt/expired stored credential and wait for upstream attach */
      }
    }

    const envWsUrl = process.env.CINDY_REMOTE_DAEMON_EDGE_WS_URL?.trim();
    const envToken = process.env.CINDY_REMOTE_DAEMON_EDGE_TOKEN?.trim();
    if (!envWsUrl || !envToken) return false;

    const envMode = process.env.CINDY_REMOTE_DAEMON_EDGE_MODE?.trim();
    const deviceName = process.env.CINDY_REMOTE_DAEMON_DEVICE_NAME?.trim() || os.hostname();
    if (envMode === 'self-hosted-relay') {
      const baseUrl =
        process.env.CINDY_REMOTE_DAEMON_EDGE_BASE_URL?.trim() ||
        envWsUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/api\/device-link\/ws$/i, '');
      await this.applyConfig({
        mode: 'self-hosted-relay',
        deviceName,
        relayId: process.env.CINDY_REMOTE_DAEMON_RELAY_ID?.trim() || 'env-relay',
        baseUrl,
        wsUrl: envWsUrl,
        deviceId: process.env.CINDY_REMOTE_DAEMON_DEVICE_ID?.trim() || 'daemon',
        ownerPublicKey: process.env.CINDY_REMOTE_DAEMON_OWNER_PUBLIC_KEY?.trim() || '',
        credential: envToken,
        ...(process.env.CINDY_REMOTE_DAEMON_SIGNING_SEED?.trim()
          ? { signingSeed: process.env.CINDY_REMOTE_DAEMON_SIGNING_SEED.trim() }
          : {}),
      });
      return true;
    }

    await this.applyConfig({
      mode: 'delegated-relay',
      deviceName,
      wsUrl: envWsUrl,
      accessToken: envToken,
    });
    return true;
  }

  validateConfig(raw: RemoteDaemonEdgeConfig): RemoteDaemonEdgeConfig {
    assertNoRefreshToken(raw);
    if (!raw || typeof raw !== 'object') {
      throw new Error('INVALID_EDGE_CONFIG');
    }
    const deviceName = assertNonEmptyString(raw.deviceName || os.hostname(), 'deviceName');
    if (raw.mode === 'delegated-relay') {
      const wsUrl = assertValidUrl(raw.wsUrl, ['ws:', 'wss:'], 'wsUrl');
      const accessToken = assertNonEmptyString(raw.accessToken, 'accessToken');
      const expiresAt =
        typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt)
          ? raw.expiresAt
          : undefined;
      if (expiresAt !== undefined && expiresAt <= this.now()) {
        throw new Error('DELEGATED_TOKEN_EXPIRED');
      }
      return { mode: 'delegated-relay', deviceName, wsUrl, accessToken, expiresAt };
    }
    if (raw.mode === 'self-hosted-relay') {
      const wsUrl = assertValidUrl(raw.wsUrl, ['ws:', 'wss:'], 'wsUrl');
      const baseUrl = assertValidUrl(raw.baseUrl, ['http:', 'https:'], 'baseUrl');
      const credential = assertNonEmptyString(raw.credential, 'credential');
      const relayId = assertNonEmptyString(raw.relayId, 'relayId');
      const deviceId = assertNonEmptyString(raw.deviceId, 'deviceId');
      const ownerPublicKey = typeof raw.ownerPublicKey === 'string' ? raw.ownerPublicKey.trim() : '';
      const signingSeed = typeof raw.signingSeed === 'string' && raw.signingSeed.trim() ? raw.signingSeed.trim() : undefined;
      return {
        mode: 'self-hosted-relay',
        deviceName,
        relayId,
        baseUrl,
        wsUrl,
        deviceId,
        ownerPublicKey,
        credential,
        ...(signingSeed ? { signingSeed } : {}),
      };
    }
    if (raw.mode === 'agent-net') {
      const relayUrl = assertValidUrl(raw.relayUrl, ['http:', 'https:'], 'relayUrl');
      const rootPublicKey = assertNonEmptyString(raw.rootPublicKey, 'rootPublicKey');
      const signingPrivateKey = assertNonEmptyString(raw.signingPrivateKey, 'signingPrivateKey');
      const transportPrivateKey = assertNonEmptyString(raw.transportPrivateKey, 'transportPrivateKey');
      const candidate = raw.fallbackRelayIdentity;
      const fallbackRelayIdentity = raw.fallbackAuthorizationScheme === 'CindyRelay' && candidate &&
        isRelayPublicKey(candidate.ownerPublicKey) && typeof candidate.signingSeed === 'string' &&
        decodeBase64Url(candidate.signingSeed)?.length === 32
        ? {
            relayId: assertNonEmptyString(candidate.relayId, 'fallbackRelayIdentity.relayId'),
            deviceId: assertNonEmptyString(candidate.deviceId, 'fallbackRelayIdentity.deviceId'),
            ownerPublicKey: candidate.ownerPublicKey,
            signingSeed: candidate.signingSeed,
          }
        : undefined;
      const normalized: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }> = {
        mode: 'agent-net',
        deviceName,
        relayUrl,
        certificate: raw.certificate,
        rootPublicKey,
        signingPrivateKey,
        transportPrivateKey,
        ...(raw.fallbackWsUrl
          ? { fallbackWsUrl: assertValidUrl(raw.fallbackWsUrl, ['ws:', 'wss:'], 'fallbackWsUrl') }
          : {}),
        ...(raw.fallbackAuthorizationScheme
          ? { fallbackAuthorizationScheme: raw.fallbackAuthorizationScheme }
          : {}),
        ...(typeof raw.fallbackAccessToken === 'string' && raw.fallbackAccessToken.trim()
          ? { fallbackAccessToken: raw.fallbackAccessToken.trim() }
          : {}),
        ...(typeof raw.fallbackExpiresAt === 'number' && Number.isFinite(raw.fallbackExpiresAt)
          ? { fallbackExpiresAt: raw.fallbackExpiresAt }
          : {}),
        ...(fallbackRelayIdentity ? { fallbackRelayIdentity } : {}),
      };
      // Validate cryptographic certificate and expiry eagerly (fail-closed).
      buildAgentNetIdentity(normalized, this.now());
      return normalized;
    }
    throw new Error('INVALID_EDGE_CONFIG: unsupported mode');
  }

  async applyConfig(raw: RemoteDaemonEdgeConfig): Promise<void> {
    if (this.disposed) return;
    if (!this.daemon.hasAuthorizationSettings()) throw new Error('DAEMON_AUTHORIZATION_REQUIRED');
    let next: RemoteDaemonEdgeConfig;
    try {
      next = this.validateConfig(raw);
    } catch (error) {
      if (raw?.mode === 'agent-net' && !raw.fallbackWsUrl && this.activeConfig &&
          (this.activeConfig.mode !== 'agent-net' || this.activeConfig.fallbackWsUrl)) {
        await this.revoke('disabled');
      }
      throw error;
    }

    // Zero-drop in-place refresh for short-lived delegated V1 tokens on the same relay.
    if (
      this.activeEdge &&
      this.activeConfig?.mode === 'delegated-relay' &&
      next.mode === 'delegated-relay' &&
      this.activeConfig.wsUrl === next.wsUrl &&
      this.activeConfig.deviceName === next.deviceName
    ) {
      const wasAuthFailed = this.activeIssue === 'auth-failed';
      this.activeConfig = next;
      this.activeIssue = null;
      this.daemon.setEdgeAuthMode('delegated-relay');
      this.daemon.setEdgeIssue(null);
      if (wasAuthFailed) {
        this.activeEdge.connectNow('delegated-token-refreshed');
      }
      return;
    }

    const previous = this.activeConfig;
    const activeEdge = this.activeEdge;
    if (
      activeEdge &&
      previous?.mode === 'agent-net' &&
      next.mode === 'agent-net' &&
      previous.relayUrl === next.relayUrl &&
      previous.deviceName === next.deviceName &&
      previous.rootPublicKey === next.rootPublicKey &&
      previous.certificate.networkId === next.certificate.networkId &&
      previous.certificate.subject === next.certificate.subject &&
      previous.certificate.deviceId === next.certificate.deviceId &&
      previous.certificate.signingKey === next.certificate.signingKey &&
      previous.certificate.transportKey === next.certificate.transportKey &&
      previous.fallbackWsUrl === next.fallbackWsUrl &&
      previous.fallbackAuthorizationScheme === next.fallbackAuthorizationScheme &&
      isDeepStrictEqual(previous.fallbackRelayIdentity, next.fallbackRelayIdentity) &&
      (next.fallbackAuthorizationScheme !== 'CindyRelay' ||
        previous.fallbackAccessToken === next.fallbackAccessToken)
    ) {
      const renewed = previous.certificate.signature !== next.certificate.signature;
      if (renewed && next.certificate.issuedAt <= previous.certificate.issuedAt) return;
      const legacyTokenUpdated =
        next.fallbackAccessToken !== previous.fallbackAccessToken ||
        next.fallbackExpiresAt !== previous.fallbackExpiresAt;
      this.activeConfig = next;
      if (renewed) {
        const liveSocket = activeEdge.getActiveAgentNetSocket();
        const replacement = liveSocket?.replaceClient(this.createAgentNetClient(next)).catch(() => {});
        if (this.credentialStore) {
          await this.credentialStore.write(sanitizeAgentNetForPersistence(next)).catch(() => {});
        }
        await replacement;
      }
      if (legacyTokenUpdated && next.fallbackAccessToken && this.legacyIssue === 'auth-failed') {
        this.legacyIssue = null;
        activeEdge.connectLegacyNow('delegated-token-refreshed');
      } else if (legacyTokenUpdated && next.fallbackAccessToken && !previous.fallbackAccessToken) {
        activeEdge.connectLegacyNow('delegated-token-available');
      }
      return;
    }

    if (this.activeEdge && next.mode === 'self-hosted-relay' && isDeepStrictEqual(this.activeConfig, next)) {
      return;
    }

    // Persist ONLY revocable device-scoped credentials when an encrypted store is supplied.
    if (this.credentialStore) {
      if (next.mode === 'agent-net') {
        await this.credentialStore.write(sanitizeAgentNetForPersistence(next)).catch(() => {});
      } else if (next.mode === 'self-hosted-relay') {
        await this.credentialStore.write(next).catch(() => {});
      } else {
        // Delegated short-lived account tokens are NEVER persisted; clear prior revocable store.
        await this.credentialStore.clear().catch(() => {});
      }
    }

    this.stopCurrentEdge();
    this.activeConfig = next;
    this.activeIssue = null;
    this.legacyIssue = null;
    this.daemon.setEdgeAuthMode(next.mode);
    this.daemon.setEdgeIssue(null);

    const edge = this.createEdge(next);
    this.activeEdge = edge;
    edge.start();
  }

  private createAgentNetClient(config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>): AgentNetClient {
    return new AgentNetClient(config.relayUrl, buildAgentNetIdentity(config, this.now()), config.certificate,
      config.rootPublicKey, undefined, { fetch: this.fetchImpl });
  }

  private createEdge(config: RemoteDaemonEdgeConfig): DeviceLinkEdge {
    const onConnectionIssue = (issue: { kind: string; detail?: string } | null) => {
      this.activeIssue = issue?.kind ?? null;
      this.daemon.setEdgeIssue(this.activeIssue);
      // Server-side device removal (4410 / DEVICE_REVOKED): fail-closed immediately.
      if (issue?.kind === 'device-removed') {
        void this.revoke('device-removed');
      }
    };

    if (config.mode === 'delegated-relay') {
      return new DeviceLinkEdge({
        daemon: this.daemon,
        initialConnectionEpoch: this.connectionEpochFloor,
        deviceName: config.deviceName,
        authorizationScheme: 'Bearer',
        getWsUrl: () =>
          this.activeConfig?.mode === 'delegated-relay' ? this.activeConfig.wsUrl : config.wsUrl,
        getToken: async () => {
          const cur = this.activeConfig;
          if (!cur || cur.mode !== 'delegated-relay') return null;
          if (cur.expiresAt !== undefined && this.now() >= cur.expiresAt) return null;
          return cur.accessToken;
        },
        createWebSocket: this.createWebSocket,
        onConnectionIssue,
      });
    }

    if (config.mode === 'self-hosted-relay') {
      const frameAuth = this.createSelfHostedFrameAuth(config);
      return new DeviceLinkEdge({
        daemon: this.daemon,
        initialConnectionEpoch: this.connectionEpochFloor,
        deviceName: config.deviceName,
        authorizationScheme: 'CindyRelay',
        ...(frameAuth ? { frameAuth: () => frameAuth } : {}),
        getWsUrl: () =>
          this.activeConfig?.mode === 'self-hosted-relay' ? this.activeConfig.wsUrl : config.wsUrl,
        getToken: async () => {
          const cur = this.activeConfig;
          if (!cur || cur.mode !== 'self-hosted-relay') return null;
          return cur.credential;
        },
        createWebSocket: this.createWebSocket,
        onConnectionIssue,
      });
    }

    // `agent-net`: revocable Ed25519/X25519 device certificate.
    const signedFallback = config.fallbackAuthorizationScheme === 'CindyRelay';
    const fallbackIdentity = signedFallback && config.fallbackWsUrl && config.fallbackAccessToken && config.fallbackRelayIdentity
      ? {
          ...config.fallbackRelayIdentity,
          baseUrl: config.relayUrl,
          credential: config.fallbackAccessToken,
        }
      : null;
    let frameAuth: DeviceLinkFrameAuth | null = null;

    const onLegacyConnectionIssue = (issue: { kind: string; detail?: string } | null) => {
      this.legacyIssue = issue?.kind ?? null;
      if (issue?.kind === 'device-removed') {
        void this.revoke('device-removed');
      }
    };

    const edge: DeviceLinkEdge = new DeviceLinkEdge({
      daemon: this.daemon,
      initialConnectionEpoch: this.connectionEpochFloor,
      deviceName: config.deviceName,
      authorizationScheme: config.fallbackAuthorizationScheme ?? 'Bearer',
      ...(fallbackIdentity ? { frameAuth: () => frameAuth ??= this.createSelfHostedFrameAuth(fallbackIdentity) } : {}),
      getWsUrl: () => config.fallbackWsUrl ?? config.relayUrl.replace(/^http/i, 'ws'),
      getToken: async () => {
        const cur = this.activeConfig;
        if (!cur || cur.mode !== 'agent-net') return null;
        if (cur.certificate.expiresAt <= this.now()) return null;
        return 'agent-net-local-node';
      },
      getLegacyToken: async () => {
        const cur = this.activeConfig;
        if (!cur || cur.mode !== 'agent-net') return null;
        if (cur.certificate.expiresAt <= this.now()) return null;
        if (!cur.fallbackAccessToken) return null;
        if (cur.fallbackExpiresAt !== undefined && this.now() >= cur.fallbackExpiresAt) {
          return null;
        }
        return cur.fallbackAccessToken;
      },
      agentNet: {
        fallbackToRelayWs: Boolean(config.fallbackWsUrl) && (!signedFallback || Boolean(fallbackIdentity)),
        openSocket: async () => {
          const cur = this.activeConfig;
          if (this.activeEdge !== edge || !cur || cur.mode !== 'agent-net' || cur.certificate.expiresAt <= this.now()) {
            return null;
          }
          const client = this.createAgentNetClient(cur);
          const socket = await (this.openAgentNetSocket ? this.openAgentNetSocket(client) : AgentNetSocket.open({
            client,
            userId: cur.certificate.subject,
          }));
          if (!socket) return null;
          const latest = this.activeConfig;
          if (this.activeEdge !== edge || latest?.mode !== 'agent-net') {
            socket.close();
            return null;
          }
          if (latest.certificate.signature !== cur.certificate.signature) {
            try {
              await socket.replaceClient(this.createAgentNetClient(latest));
            } catch (error) {
              socket.close();
              throw error;
            }
            const current = this.activeConfig;
            if (this.activeEdge !== edge || current?.mode !== 'agent-net' ||
                current.certificate.signature !== latest.certificate.signature) {
              socket.close();
              return null;
            }
          }
          return socket;
        },
      },
      createWebSocket: this.createWebSocket,
      onConnectionIssue,
      onLegacyConnectionIssue,
    });
    return edge;
  }

  private createSelfHostedFrameAuth(
    config: Pick<Extract<RemoteDaemonEdgeConfig, { mode: 'self-hosted-relay' }>,
      'relayId' | 'deviceId' | 'ownerPublicKey' | 'signingSeed' | 'baseUrl' | 'credential'>,
  ): DeviceLinkFrameAuth | null {
    if (!config.signingSeed || !config.ownerPublicKey) return null;
    let lastRefreshAt = 0;
    let refreshing: Promise<void> | null = null;
    const authenticator = new RelayFrameAuthenticator({
      crypto: nodeRelayAuthCrypto,
      relayId: config.relayId,
      deviceId: config.deviceId,
      seed: config.signingSeed,
      ownerPublicKey: config.ownerPublicKey,
      onUnknownSigner: () => {
        scheduleRefresh(RELAY_CERT_UNKNOWN_SIGNER_MIN_MS);
      },
    });
    const refresh = async (): Promise<void> => {
      lastRefreshAt = this.now();
      try {
        const certs = await fetchRelayCertificates(
          (url, init) => this.fetchImpl(url, init),
          config.baseUrl,
          config.credential,
          AbortSignal.timeout(10_000),
        );
        authenticator.setCertificates(certs);
      } catch {
        /* retry on next interval or unknown signer */
      }
    };
    const scheduleRefresh = (minIntervalMs: number) => {
      if (refreshing || this.now() - lastRefreshAt < minIntervalMs) return;
      refreshing = refresh().finally(() => {
        refreshing = null;
      });
    };
    scheduleRefresh(0);
    this.relayFrameAuthTimer = setInterval(() => {
      scheduleRefresh(0);
    }, RELAY_CERT_REFRESH_INTERVAL_MS);
    this.relayFrameAuthTimer.unref?.();

    return {
      peerChallenge: {
        session: authenticator,
        state: (deviceId) => authenticator.peerChallenge(deviceId),
      },
      sign: (frame) => authenticator.sign(frame),
      verify: (frame) => {
        const verdict = authenticator.verify(frame);
        if (verdict === 'bad-signature') {
          scheduleRefresh(RELAY_CERT_UNKNOWN_SIGNER_MIN_MS);
        }
        return verdict === 'ok';
      },
    };
  }

  async revoke(reason: RemoteDaemonEdgeRevokeReason): Promise<void> {
    this.stopCurrentEdge();
    this.activeConfig = null;
    this.activeIssue = reason === 'device-removed' ? 'device-removed' : null;
    this.daemon.setEdgeAuthMode(null);
    this.daemon.setEdgeIssue(this.activeIssue);
    this.daemon.remoteDesktop.stop(undefined, undefined, 'host-stop');
    if (this.credentialStore) {
      await this.credentialStore.clear().catch(() => {});
    }
  }

  handleSettingsChanged(settings: RemoteDaemonSettings): void {
    const prevRevoked = new Set(this.revokedControllersSnapshot);
    const newlyRevoked = settings.revokedControllers.filter((id) => !prevRevoked.has(id));
    const controlDisabled = this.remoteControlEnabledSnapshot && !settings.remoteControlEnabled;
    const desktopDisabled = this.remoteDesktopEnabledSnapshot && !settings.remoteDesktopEnabled;

    this.revokedControllersSnapshot = [...settings.revokedControllers];
    this.remoteControlEnabledSnapshot = settings.remoteControlEnabled;
    this.remoteDesktopEnabledSnapshot = settings.remoteDesktopEnabled;

    if (newlyRevoked.length > 0) {
      this.activeEdge?.closeInboundLinks('revoked', newlyRevoked);
      for (const peerId of newlyRevoked) {
        this.daemon.remoteDesktop.stop(peerId, undefined, 'host-stop');
      }
    }
    if (controlDisabled) {
      this.activeEdge?.closeInboundLinks('toggle-off');
      this.daemon.remoteDesktop.stop(undefined, undefined, 'host-stop');
    } else if (desktopDisabled) {
      this.daemon.remoteDesktop.stop(undefined, undefined, 'host-stop');
    }
    this.activeEdge?.sendPresence();
  }

  sendPush(
    targetDeviceId: string,
    channel: string,
    payload: unknown,
    guard?: { connectionEpoch: number; linkGeneration: number },
    ownerStamp?: PushOwnerStamp,
  ): void {
    this.activeEdge?.sendPush(targetDeviceId, channel, payload, guard, ownerStamp);
  }

  sendNotify(payload: NotifyPayload): boolean {
    return this.activeEdge?.sendNotify(payload) ?? false;
  }

  reconcileUpstreamCapabilities(nextCapabilities: readonly string[]): void {
    this.activeEdge?.reconcileUpstreamCapabilities(nextCapabilities);
  }

  notifyNetworkChanged(): void {
    this.activeEdge?.notifyNetworkChanged();
  }

  private stopCurrentEdge(): void {
    if (this.relayFrameAuthTimer) {
      clearInterval(this.relayFrameAuthTimer);
      this.relayFrameAuthTimer = null;
    }
    if (this.activeEdge) {
      this.connectionEpochFloor = Math.max(this.connectionEpochFloor, this.activeEdge.getConnectionEpoch());
      this.activeEdge.closeInboundLinks('shutdown');
      this.activeEdge.stop();
      this.activeEdge = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopCurrentEdge();
    this.activeConfig = null;
  }
}
