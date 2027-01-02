import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, createPrivateKey } from 'node:crypto';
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
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  type DesktopVideoIceConfig,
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
import { requestDesktopTurn, validateTurnGrant } from '../credentials/desktopTurn.js';
import { DeviceLinkEdge } from './deviceLinkEdge.js';

const FORBIDDEN_REFRESH_TOKEN_KEYS = new Set([
  'refreshtoken',
  'accountrefreshtoken',
  'refresh_token',
  'account_refresh_token',
]);

const RELAY_CERT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const RELAY_CERT_UNKNOWN_SIGNER_MIN_MS = 5_000;

export type RevokeReceipt =
  | { status: 'confirmed' }
  | { status: 'pending_reconcile'; reason: 'cleanup_failed' }
  | { status: 'failed'; reason: 'marker_failed' | 'disconnected' | 'stale_connection' | 'unconfirmed' };

type Revocation = { completed?: string[]; generation: string; targets: string[]; environment: string | null; pending: boolean };

function fingerprint(value: unknown): string {
  const data = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
  return createHash('sha256').update(data).digest('hex');
}

export interface RevocableEdgeCredentialStore {
  read(): Promise<Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' | 'self-hosted-relay' }> | null>;
  write(config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' | 'self-hosted-relay' }>): Promise<void>;
  clear(): Promise<void>;
}

export interface RemoteDaemonEdgeManagerOptions {
  daemon: RemoteDaemonServer;
  credentialStore?: RevocableEdgeCredentialStore;
  onDeviceRemoved?: () => void;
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
  return {
    mode: 'agent-net',
    deviceName: config.deviceName,
    relayUrl: config.relayUrl,
    certificate: config.certificate,
    rootPublicKey: config.rootPublicKey,
    signingPrivateKey: config.signingPrivateKey,
    transportPrivateKey: config.transportPrivateKey,
    ...(config.desktopTurn ? { desktopTurn: validateTurnGrant(config.desktopTurn) } : {}),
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

export class RemoteDaemonEdgeManager {
  private readonly daemon: RemoteDaemonServer;
  private readonly onDeviceRemoved?: () => void;
  private readonly credentialStore?: RevocableEdgeCredentialStore;
  private readonly openAgentNetSocket?: (client: AgentNetClient) => Promise<AgentNetAppSocket | null>;
  private readonly createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private attached = false;
  private yielding = false;
  private get standby() { return this.attached || this.yielding; }
  private retryPersistence = false;
  private activeEdge: DeviceLinkEdge | null = null;
  private connectionEpochFloor = 0;
  private activeConfig: RemoteDaemonEdgeConfig | null = null;
  private activeIssue: string | null = null;
  private legacyIssue: string | null = null;
  private relayFrameAuthTimer: ReturnType<typeof setInterval> | null = null;
  private configInFlight = false;
  private readonly configWaiters: Array<() => void> = [];
  private configGeneration = 0;
  private desktopTurnRevocationGeneration = 0;
  private pendingLiveCertSignature: string | null = null;
  private persisted: string | undefined;
  private readonly unconfirmedWrites = new Set<string>();
  private get proof() { return path.join(this.daemon.store.paths.stateDir, 'edge-revocation-proof.json'); }
  private get journal() { return path.join(this.daemon.store.paths.stateDir, 'edge-revocation.json'); }
  private edgeGeneration = 0;
  private revokedControllersSnapshot: string[];
  private remoteControlEnabledSnapshot: boolean;
  private remoteDesktopEnabledSnapshot: boolean;
  private disposed = false;

  constructor(options: RemoteDaemonEdgeManagerOptions) {
    this.daemon = options.daemon;
    this.credentialStore = options.credentialStore;
    this.onDeviceRemoved = options.onDeviceRemoved;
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

  async startFromEnvOrStore(): Promise<boolean> {
    if (this.disposed || !this.daemon.hasAuthorizationSettings()) return false;
    const startGeneration = this.configGeneration;
    try {
      const record = this.readRevocation();
      if (record?.pending) await this.withConfigLock(() => this.reconcile(record));
      if (this.disposed || this.configGeneration !== startGeneration) return false;
    } catch {
      this.daemon.setEdgeIssue('revocation-unresolved');
      return false;
    }
    if (this.credentialStore) {
      try {
        const stored = await this.credentialStore.read();
        if (this.disposed || this.configGeneration !== startGeneration) return false;
        if (stored) {
          this.persisted = fingerprint(stored);
          await this.applyConfig(stored);
          return true;
        }
      } catch {
        this.daemon.setEdgeIssue('stored-config-unavailable');
        return false;
      }
    }
    if (this.credentialStore || this.disposed || this.configGeneration !== startGeneration) return false;

    const config = this.environmentConfig();
    if (!config || this.readRevocation()?.environment === this.environmentIdentity(config)) return false;
    await this.applyConfig(config);
    return true;
  }

  private environmentIdentity(config: RemoteDaemonEdgeConfig) {
    return fingerprint(config.mode === 'delegated-relay' ? config.accessToken :
      config.mode === 'self-hosted-relay' ? config.credential : config.certificate);
  }

  private environmentConfig(): RemoteDaemonEdgeConfig | null {
    const envWsUrl = process.env.CINDY_REMOTE_DAEMON_EDGE_WS_URL?.trim();
    const envToken = process.env.CINDY_REMOTE_DAEMON_EDGE_TOKEN?.trim();
    if (!envWsUrl || !envToken) return null;

    const envMode = process.env.CINDY_REMOTE_DAEMON_EDGE_MODE?.trim();
    const deviceName = process.env.CINDY_REMOTE_DAEMON_DEVICE_NAME?.trim() || os.hostname();
    if (envMode === 'self-hosted-relay') {
      const baseUrl =
        process.env.CINDY_REMOTE_DAEMON_EDGE_BASE_URL?.trim() ||
        envWsUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/api\/device-link\/ws$/i, '');
      return {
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
      };
    }

    return {
      mode: 'delegated-relay',
      deviceName,
      wsUrl: envWsUrl,
      accessToken: envToken,
    };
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
        ...(raw.desktopTurn ? { desktopTurn: validateTurnGrant(raw.desktopTurn) } : {}),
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
      buildAgentNetIdentity(normalized, this.now());
      return normalized;
    }
    throw new Error('INVALID_EDGE_CONFIG: unsupported mode');
  }

  private withConfigLock<T>(op: () => Promise<T>): Promise<T> {
    if (!this.configInFlight && this.configWaiters.length === 0) {
      return this.runUnderConfigLock(op);
    }
    return new Promise<void>((resolve) => this.configWaiters.push(resolve)).then(() =>
      this.runUnderConfigLock(op),
    );
  }

  private runUnderConfigLock<T>(op: () => Promise<T>): Promise<T> {
    this.configInFlight = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.configWaiters.shift();
      if (next) next();
      else this.configInFlight = false;
    };
    try {
      const result = op();
      result.then(release, release);
      return result;
    } catch (err) {
      release();
      throw err;
    }
  }

  applyConfig(raw: RemoteDaemonEdgeConfig): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.daemon.hasAuthorizationSettings()) {
      return Promise.reject(new Error('DAEMON_AUTHORIZATION_REQUIRED'));
    }
    let next: RemoteDaemonEdgeConfig;
    try {
      next = this.validateConfig(raw);
    } catch (error) {
      if (raw?.mode === 'agent-net' && !raw.fallbackWsUrl) {
        const invalidGeneration = ++this.configGeneration;
        const shouldRevokeNow = Boolean(
          this.activeConfig &&
            (this.activeConfig.mode !== 'agent-net' || this.activeConfig.fallbackWsUrl),
        );
        if (shouldRevokeNow) {
          this.deactivateActiveEdgeImmediate('disabled');
        }
        return this.withConfigLock(async () => {
          if (
            !this.disposed &&
            this.configGeneration === invalidGeneration &&
            (shouldRevokeNow ||
              (this.activeConfig &&
                (this.activeConfig.mode !== 'agent-net' || this.activeConfig.fallbackWsUrl)))
          ) {
            await this.requestCleanup('disabled', true);
          }
          throw error;
        });
      }
      return Promise.reject(error);
    }

    const generation = ++this.configGeneration;
    return this.withConfigLock(() => this.applyValidatedConfigLocked(next, generation));
  }

  private async applyValidatedConfigLocked(
    next: RemoteDaemonEdgeConfig,
    generation: number,
  ): Promise<void> {
    if (this.disposed || generation !== this.configGeneration) return;
    const record = this.readRevocation();
    if (record?.pending) {
      await this.reconcile(record);
      if (this.disposed || generation !== this.configGeneration) return;
    }
    const existing = this.activeConfig;
    if (existing?.mode === 'agent-net' && next.mode === 'agent-net' && !next.desktopTurn &&
        existing.desktopTurn && existing.desktopTurn.expiresAt > this.now() &&
        existing.certificate.signature === next.certificate.signature && existing.relayUrl === next.relayUrl) {
      next = { ...next, desktopTurn: existing.desktopTurn };
    }
    if (this.standby && !this.retryPersistence && isDeepStrictEqual(this.activeConfig, next)) return;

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
      if (renewed && next.certificate.issuedAt <= previous.certificate.issuedAt) {
        if (this.pendingLiveCertSignature === previous.certificate.signature) {
          await this.syncLiveAgentNetClient(activeEdge, previous);
        }
        return;
      }
      const legacyTokenUpdated =
        next.fallbackAccessToken !== previous.fallbackAccessToken ||
        next.fallbackExpiresAt !== previous.fallbackExpiresAt;
      const turnRevocationGen = this.desktopTurnRevocationGeneration;
      if (renewed) {
        if (this.credentialStore) {
          await this.persist(sanitizeAgentNetForPersistence(next));
          const current = this.activeConfig;
          if (
            this.disposed ||
            current?.mode !== 'agent-net' ||
            current.certificate.signature !== previous.certificate.signature
          ) {
            return;
          }
        }
        const turnRevoked = this.desktopTurnRevocationGeneration !== turnRevocationGen;
        const committed = turnRevoked ? { ...next, desktopTurn: undefined } : next;
        this.activeConfig = committed;
        if (this.activeEdge === activeEdge) {
          this.pendingLiveCertSignature = committed.certificate.signature;
        }
        let correctivePersistError: unknown;
        if (turnRevoked && next.desktopTurn) {
          void this.revokeTurn(next).catch(() => {});
          if (this.credentialStore) {
            try {
              await this.persist(sanitizeAgentNetForPersistence(committed));
              this.retryPersistence = false;
            } catch (error) {
              this.retryPersistence = true;
              correctivePersistError = error;
            }
          }
        }
        if (!this.disposed && this.activeEdge === activeEdge && this.activeConfig === committed) {
          await this.syncLiveAgentNetClient(activeEdge, committed);
        }
        if (correctivePersistError !== undefined) {
          throw correctivePersistError;
        }
        if (this.disposed || generation !== this.configGeneration || this.activeEdge !== activeEdge) {
          return;
        }
      } else {
        this.activeConfig = next;
        let retryPersistError: unknown;
        if (
          this.credentialStore &&
          (this.retryPersistence || !isDeepStrictEqual(previous.desktopTurn, next.desktopTurn))
        ) {
          if (this.retryPersistence) {
            try {
              await this.persist(sanitizeAgentNetForPersistence(next));
              this.retryPersistence = false;
            } catch (error) {
              retryPersistError = error;
            }
          } else {
            await this.persist(sanitizeAgentNetForPersistence(next)).catch(() => {});
          }
          if (
            this.disposed ||
            this.activeEdge !== activeEdge ||
            this.activeConfig?.mode !== 'agent-net' ||
            this.activeConfig.certificate.signature !== next.certificate.signature
          ) {
            if (retryPersistError !== undefined) {
              throw retryPersistError;
            }
            return;
          }
        }
        if (
          !this.disposed &&
          this.activeEdge === activeEdge &&
          this.activeConfig?.mode === 'agent-net' &&
          this.pendingLiveCertSignature === next.certificate.signature
        ) {
          await this.syncLiveAgentNetClient(activeEdge, this.activeConfig);
        }
        if (retryPersistError !== undefined) {
          throw retryPersistError;
        }
        if (this.disposed || generation !== this.configGeneration || this.activeEdge !== activeEdge) {
          return;
        }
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

    if (this.credentialStore) {
      try {
        if (next.mode === 'agent-net') {
          await this.persist(sanitizeAgentNetForPersistence(next));
        } else if (next.mode === 'self-hosted-relay') {
          await this.persist(next);
        } else {
          await this.credentialStore.clear();
          this.persisted = undefined;
          this.unconfirmedWrites.clear();
        }
        this.retryPersistence = false;
      } catch (error) {
        if (!this.standby) throw error;
        this.retryPersistence = true;
      }
    }

    if (this.disposed || generation !== this.configGeneration) return;

    this.stopCurrentEdge();
    this.activeConfig = next;
    this.activeIssue = null;
    this.legacyIssue = null;
    this.daemon.setEdgeAuthMode(next.mode);
    this.daemon.setEdgeIssue(null);

    if (!this.standby) this.startEdge(next);
  }

  setStandby(standby: boolean): void {
    this.changeStandby(() => { this.attached = standby; });
  }

  yieldNetwork(yielding: boolean): void {
    this.changeStandby(() => { this.yielding = yielding; });
  }

  private changeStandby(change: () => void): void {
    if (this.disposed) return;
    const previous = this.standby;
    change();
    if (this.standby === previous) return;
    if (this.standby) {
      this.stopCurrentEdge();
    } else {
      void this.withConfigLock(async () => {
        if (this.disposed || this.standby || this.activeEdge || !this.activeConfig ||
            !this.daemon.hasAuthorizationSettings()) return;
        this.startEdge(this.validateConfig(this.activeConfig));
      }).catch(() => this.revoke('disabled'));
    }
  }

  private startEdge(next: RemoteDaemonEdgeConfig): void {
    const edgeGeneration = ++this.edgeGeneration;
    this.pendingLiveCertSignature = null;
    const edge = this.createEdge(next, edgeGeneration);
    this.activeEdge = edge;
    edge.start();
  }

  private createAgentNetClient(config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>): AgentNetClient {
    return new AgentNetClient(config.relayUrl, buildAgentNetIdentity(config, this.now()), config.certificate,
      config.rootPublicKey, undefined, { fetch: this.fetchImpl });
  }

  private createEdge(config: RemoteDaemonEdgeConfig, edgeGeneration: number): DeviceLinkEdge {
    let createdEdge: DeviceLinkEdge | null = null;
    const isCurrentEdge = () =>
      !this.disposed && this.edgeGeneration === edgeGeneration && this.activeEdge === createdEdge;
    const onConnectionIssue = (issue: { kind: string; detail?: string } | null) => {
      if (!isCurrentEdge()) return;
      this.activeIssue = issue?.kind ?? null;
      this.daemon.setEdgeIssue(this.activeIssue);
      if (issue?.kind === 'device-removed') {
        void this.revoke('device-removed');
      }
    };

    if (config.mode === 'delegated-relay') {
      createdEdge = new DeviceLinkEdge({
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
      return createdEdge;
    }

    if (config.mode === 'self-hosted-relay') {
      const frameAuth = this.createSelfHostedFrameAuth(
        config,
        () => !this.disposed && this.edgeGeneration === edgeGeneration,
      );
      createdEdge = new DeviceLinkEdge({
        daemon: this.daemon,
        initialConnectionEpoch: this.connectionEpochFloor,
        deviceName: config.deviceName,
        authorizationScheme: 'CindyRelay',
        ...(frameAuth ? { frameAuth: () => (isCurrentEdge() ? frameAuth : null) } : {}),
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
      return createdEdge;
    }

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
      if (!isCurrentEdge()) return;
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
      ...(fallbackIdentity
        ? {
            frameAuth: () => {
              if (!isCurrentEdge()) return null;
              return (frameAuth ??= this.createSelfHostedFrameAuth(fallbackIdentity, isCurrentEdge));
            },
          }
        : {}),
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
    createdEdge = edge;
    return edge;
  }

  private createSelfHostedFrameAuth(
    config: Pick<Extract<RemoteDaemonEdgeConfig, { mode: 'self-hosted-relay' }>,
      'relayId' | 'deviceId' | 'ownerPublicKey' | 'signingSeed' | 'baseUrl' | 'credential'>,
    isCurrent: () => boolean,
  ): DeviceLinkFrameAuth | null {
    if (!config.signingSeed || !config.ownerPublicKey) return null;
    if (this.relayFrameAuthTimer) {
      clearInterval(this.relayFrameAuthTimer);
      this.relayFrameAuthTimer = null;
    }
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
      if (!isCurrent()) return;
      lastRefreshAt = this.now();
      try {
        const certs = await fetchRelayCertificates(
          (url, init) => this.fetchImpl(url, init),
          config.baseUrl,
          config.credential,
          AbortSignal.timeout(10_000),
        );
        if (!isCurrent()) return;
        authenticator.setCertificates(certs);
      } catch {
      }
    };
    const scheduleRefresh = (minIntervalMs: number) => {
      if (!isCurrent() || refreshing || this.now() - lastRefreshAt < minIntervalMs) return;
      refreshing = refresh().finally(() => {
        refreshing = null;
      });
    };
    scheduleRefresh(0);
    const timer = setInterval(() => {
      if (!isCurrent()) {
        clearInterval(timer);
        if (this.relayFrameAuthTimer === timer) this.relayFrameAuthTimer = null;
        return;
      }
      scheduleRefresh(0);
    }, RELAY_CERT_REFRESH_INTERVAL_MS);
    timer.unref?.();
    this.relayFrameAuthTimer = timer;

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

  private deactivateActiveEdgeImmediate(reason: RemoteDaemonEdgeRevokeReason): void {
    this.stopCurrentEdge();
    this.activeConfig = null;
    this.activeIssue = reason === 'device-removed' ? 'device-removed' : null;
    this.legacyIssue = null;
    this.daemon.setEdgeAuthMode(null);
    this.daemon.setEdgeIssue(this.activeIssue);
    this.daemon.remoteDesktop.stop(undefined, undefined, 'host-stop');
  }

  private async revokeTurn(config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>): Promise<void> {
    if (!config.desktopTurn || config.desktopTurn.expiresAt <= this.now()) return;
    await requestDesktopTurn(this.createAgentNetClient(config), config.desktopTurn, this.fetchImpl, { action: 'revoke' });
  }

  private async persist(config: Parameters<RevocableEdgeCredentialStore['write']>[0]) {
    const target = fingerprint(config);
    if (this.unconfirmedWrites.size >= 32) throw new Error('EDGE_CONFIG_PERSISTENCE_FAILED');
    this.unconfirmedWrites.add(target);
    try {
      await this.credentialStore!.write(config);
      this.persisted = target;
      this.unconfirmedWrites.clear();
    } catch {
      throw new Error('EDGE_CONFIG_PERSISTENCE_FAILED');
    }
  }

  private readRecord(file: string): Revocation | undefined {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw new Error('INVALID_REVOCATION');
    const record: Revocation = JSON.parse(fs.readFileSync(file, 'utf8'));
    const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
    if (!digest(record.generation) || typeof record.pending !== 'boolean' ||
        (record.completed !== undefined && (!Array.isArray(record.completed) || record.completed.length > 64 || !record.completed.every(digest))) ||
        !Array.isArray(record.targets) || !record.targets.every(digest) ||
        !(record.environment === null || digest(record.environment))) throw new Error('INVALID_REVOCATION');
    return record;
  }

  private publish(file: string, record: Revocation | null) {
    if (record) {
      const tmp = file + '.' + randomUUID();
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
      } catch (error) {
        fs.rmSync(tmp, { force: true });
        throw error;
      }
    } else fs.unlinkSync(file);
    if (process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  }

  private readRevocation(): Revocation | undefined {
    const proof = this.readRecord(this.proof);
    const marker = this.readRecord(this.journal);
    if (proof?.pending) return proof;
    if (marker?.pending) return marker;
    return proof ?? marker;
  }

  async reconcileRequest(id: string): Promise<RevokeReceipt> {
    try {
      const record = this.readRevocation();
      if (record?.completed?.includes(id)) return { status: 'confirmed' };
      if (!record || record.generation !== id) return { status: 'failed', reason: 'unconfirmed' };
      if (record.pending) await this.withConfigLock(() => this.reconcile(record));
      return { status: 'confirmed' };
    } catch {
      return { status: 'failed', reason: 'unconfirmed' };
    }
  }

  private async reconcile(record: Revocation) {
    const current = () => {
      const latest = this.readRevocation();
      return !this.disposed && latest?.pending && latest.generation === record.generation;
    };
    if (!current()) {
      if (this.readRecord(this.proof)?.completed?.includes(record.generation)) return;
      throw new Error('REVOCATION_CHANGED');
    }
    if (this.credentialStore) {
      const stored = await this.credentialStore.read();
      if (!current()) throw new Error('REVOCATION_CHANGED');
      if (stored ? record.targets.includes(fingerprint(stored)) : !record.targets.length) {
        await this.credentialStore.clear();
        if (await this.credentialStore.read()) throw new Error('REVOCATION_UNCONFIRMED');
      } else if (stored && !record.targets.length) throw new Error('REVOCATION_UNIDENTIFIED');
    } else if (record.targets.length) throw new Error('REVOCATION_STORE_UNAVAILABLE');
    if (!current()) throw new Error('REVOCATION_CHANGED');
    this.unconfirmedWrites.clear();
    this.persisted = undefined;
    const completed = [...new Set([...(record.completed ?? []), record.generation])].slice(-64);
    const done = { generation: record.generation, environment: record.environment, targets: [], pending: false, completed };
    this.publish(this.proof, done);
    if (this.readRecord(this.journal)) this.publish(this.journal, record.environment ? done : null);
  }

  revoke(reason: RemoteDaemonEdgeRevokeReason, connection = this.daemon.instanceId, revision?: number): Promise<RevokeReceipt> {
    return this.requestCleanup(reason, false, revision === undefined ? undefined : fingerprint([connection, revision]));
  }

  private async requestCleanup(reason: RemoteDaemonEdgeRevokeReason, locked: boolean,
    id = fingerprint([this.daemon.instanceId, randomUUID()])): Promise<RevokeReceipt> {
    if (this.disposed) return { status: 'failed', reason: 'disconnected' };
    const generation = ++this.configGeneration;
    const config = this.activeConfig;
    this.deactivateActiveEdgeImmediate(reason);
    const remote = config?.mode === 'agent-net' && config.desktopTurn
      ? Promise.race([
          this.revokeTurn(config).catch(() => {}),
          new Promise<void>(resolve => setTimeout(resolve, 1200).unref?.()),
        ])
      : Promise.resolve();
    if (reason === 'device-removed') this.onDeviceRemoved?.();
    let record: Revocation;
    try {
      const prior = this.readRevocation();
      const env = this.environmentConfig();
      const targets = [...new Set([...(prior?.targets ?? []), this.persisted, ...this.unconfirmedWrites].filter((v): v is string => !!v))];
      if (prior?.pending && prior.generation !== id) return { status: 'failed', reason: 'unconfirmed' };
      record = prior?.pending ? prior : { generation: id, targets, completed: prior?.completed ?? [],
        environment: env ? this.environmentIdentity(env) : prior?.environment ?? null, pending: true };
      if (!prior?.pending) {
        try { this.publish(this.journal, record); }
        catch {
          this.publish(this.proof, record);
          this.daemon.setEdgeIssue('revocation-unresolved');
          return { status: 'pending_reconcile', reason: 'cleanup_failed' };
        }
      }
    } catch {
      this.daemon.setEdgeIssue('revocation-marker-failed');
      await remote;
      return { status: 'failed', reason: 'marker_failed' };
    }
    try {
      if (locked) await this.reconcile(record);
      else await this.withConfigLock(() => this.reconcile(record));
      await remote;
      return { status: 'confirmed' };
    } catch {
      if (this.configGeneration === generation) this.daemon.setEdgeIssue('revocation-unresolved');
      await remote;
      return { status: 'pending_reconcile', reason: 'cleanup_failed' };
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

    if (newlyRevoked.length > 0 || controlDisabled || desktopDisabled) {
      this.desktopTurnRevocationGeneration += 1;
      const config = this.activeConfig;
      if (config?.mode === 'agent-net' && config.desktopTurn) {
        const next = { ...config, desktopTurn: undefined };
        this.activeConfig = next;
        void this.withConfigLock(async () => {
          const current = this.activeConfig;
          if (current?.mode === 'agent-net' && !current.desktopTurn && this.credentialStore) {
            await this.persist(sanitizeAgentNetForPersistence(current)).catch(() => {});
          }
          await this.revokeTurn(config).catch(() => {});
        });
      }
    }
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

  reconcileUpstreamCapabilities(
    nextCapabilities: readonly string[],
    options?: { resetNonDesktopInboundLinks?: boolean },
  ): void {
    this.activeEdge?.reconcileUpstreamCapabilities(nextCapabilities, options);
  }

  async loadDesktopVideoIce(peer: string): Promise<DesktopVideoIceConfig> {
    const config = this.activeConfig;
    const allowed = () => {
      const settings = this.daemon.getSettings();
      return !this.disposed && this.activeConfig === config && settings.remoteControlEnabled &&
        settings.remoteDesktopEnabled && !settings.revokedControllers.includes(peer);
    };
    if (!config || !allowed()) return { kind: 'stun' };
    if (config.mode === 'agent-net' && config.desktopTurn) {
      const grant = config.desktopTurn;
      const lease = this.daemon.remoteDesktop.getActiveSummary();
      if (!lease || lease.peer !== peer || !peer.length || peer.length > 256) return { kind: 'stun' };
      if (grant.expiresAt <= this.now() || config.certificate.expiresAt <= this.now()) return { kind: 'stun' };
      const result = await resolveDesktopVideoIceConfig(() => requestDesktopTurn(
        this.createAgentNetClient(config), grant, this.fetchImpl, { action: 'ice', peerDeviceId: peer },
      ));
      return allowed() && this.daemon.remoteDesktop.getActiveSummary()?.lease === lease.lease ? result : { kind: 'stun' };
    }
    const ws = config.mode === 'agent-net' ? config.fallbackWsUrl : config.wsUrl;
    const scheme = config.mode === 'agent-net' ? config.fallbackAuthorizationScheme :
      config.mode === 'self-hosted-relay' ? 'CindyRelay' : 'Bearer';
    const token = config.mode === 'agent-net' ? config.fallbackAccessToken :
      config.mode === 'self-hosted-relay' ? config.credential : config.accessToken;
    const expires = config.mode === 'agent-net' ? config.fallbackExpiresAt :
      config.mode === 'delegated-relay' ? config.expiresAt : undefined;
    if (!ws || !scheme || !token || (expires !== undefined && expires <= this.now())) return { kind: 'stun' };
    const url = new URL(ws);
    const suffix = '/api/device-link/ws';
    if (!url.pathname.endsWith(suffix) || url.username || url.password) return { kind: 'stun' };
    const route = peer.startsWith('web:') ? REMOTE_DESKTOP_ICE_CONFIG_PATH : remoteDesktopVideoIcePath(peer);
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.search = '';
    url.hash = '';
    const endpoint = url.href.slice(0, -suffix.length) + route;
    const result = await resolveDesktopVideoIceConfig(async () => {
      const response = await this.fetchImpl(endpoint, {
        headers: { authorization: scheme + ' ' + token },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error('DAEMON_ICE_UNAVAILABLE');
      return response.json();
    });
    return allowed() ? result : { kind: 'stun' };
  }

  notifyNetworkChanged(): void {
    this.activeEdge?.notifyNetworkChanged();
  }

  private async syncLiveAgentNetClient(
    activeEdge: DeviceLinkEdge,
    config: Extract<RemoteDaemonEdgeConfig, { mode: 'agent-net' }>,
  ): Promise<void> {
    if (this.disposed || this.activeEdge !== activeEdge) return;
    const liveSocket = activeEdge.getActiveAgentNetSocket();
    if (!liveSocket) {
      if (this.pendingLiveCertSignature === config.certificate.signature) {
        this.pendingLiveCertSignature = null;
      }
      return;
    }
    try {
      await liveSocket.replaceClient(this.createAgentNetClient(config));
      if (this.pendingLiveCertSignature === config.certificate.signature) {
        this.pendingLiveCertSignature = null;
      }
    } catch {
      this.pendingLiveCertSignature = config.certificate.signature;
    }
  }

  private stopCurrentEdge(): void {
    this.edgeGeneration += 1;
    this.pendingLiveCertSignature = null;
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
    this.configGeneration += 1;
    this.stopCurrentEdge();
    this.activeConfig = null;
  }
}
