import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { isRelayPublicKey } from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { oauthSecureStorageAvailable } from '../plugin-oauth/identityStore.js';
import { DEFAULT_RELAY_PORT } from '../../shared/selfHostedRelay.js';
import { setSelfHostedRelaySource, type ActiveSelfHostedRelay } from './selfHostedRelayRouting.js';
import type { DeviceCertificate } from '@cindy/agent-net-protocol';
import { readNotificationBridgeConfig } from '@cindy/agent-net-relay/notification-bridge';

export function readHostNotificationBridgeConfig() { return readNotificationBridgeConfig(process.env); }

const log = createLogger('self-hosted-relay:config');

const DIR = 'device-link-relay';
const CONFIG_VERSION = 2;
const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RelayRole = 'owner' | 'member';
export type RelayOrigin = 'host' | 'server' | 'join';

export interface ActiveRelay {
  relayId: string;
  name: string;
  baseUrl: string;
  role: RelayRole;
  origin: RelayOrigin;
  deviceId: string;
  ownerPublicKey: string;
  shared?: { ownerName: string | null };
}

export interface RelayHostSettings {
  enabled: boolean;
  port: number;
  listenAll: boolean;
  externalUrl: string | null;
  relayId: string | null;
}

export interface RelayDeployment {
  sshHostId: string;
  kind?: 'ssh' | 'docker';
  address: string;
  baseUrl: string;
  relayId: string;
  name: string;
  ownerPublicKey: string;
  relayVersion: string;
  deployedAt: string;
  complete: boolean;
}

export interface RelayConfig {
  version: typeof CONFIG_VERSION;
  active: ActiveRelay | null;
  host: RelayHostSettings;
  deployments: RelayDeployment[];
}

export interface RelaySecrets {
  credential: string;
  seed: string;
  agentNet?: {
    version: 2;
    signingPrivateKey: string;
    transportPrivateKey: string;
    certificate: DeviceCertificate;
    rootPublicKey: string;
  };
}

const DEFAULT_CONFIG: RelayConfig = {
  version: CONFIG_VERSION,
  active: null,
  host: { enabled: false, port: DEFAULT_RELAY_PORT, listenAll: false, externalUrl: null, relayId: null },
  deployments: [],
};

interface Cache {
  scope: string;
  config: RelayConfig;
  secrets: Map<string, RelaySecrets | null>;
}

let cache: Cache | null = null;

export function relayDataPath(...parts: string[]): string {
  return ownerScopedUserDataPath(DIR, ...parts);
}

export function secureStorageAvailable(): boolean {
  const backend = (safeStorage as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend?.();
  return oauthSecureStorageAvailable({
    platform: process.platform,
    available: safeStorage.isEncryptionAvailable(),
    backend,
  });
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseActive(raw: unknown): ActiveRelay | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    !isString(a.relayId) ||
    !RELAY_ID_PATTERN.test(a.relayId) ||
    !isString(a.name) ||
    !isString(a.baseUrl) ||
    (a.role !== 'owner' && a.role !== 'member') ||
    (a.origin !== 'host' && a.origin !== 'server' && a.origin !== 'join') ||
    !isString(a.deviceId) ||
    !isRelayPublicKey(a.ownerPublicKey)
  ) {
    return null;
  }
  const shared = a.shared && typeof a.shared === 'object' ? (a.shared as Record<string, unknown>) : null;
  return {
    relayId: a.relayId,
    name: a.name,
    baseUrl: a.baseUrl,
    role: a.role,
    origin: a.origin,
    deviceId: a.deviceId,
    ownerPublicKey: a.ownerPublicKey,
    ...(shared ? { shared: { ownerName: isString(shared.ownerName) ? shared.ownerName.slice(0, 64) : null } } : {}),
  };
}

function parseDeployment(raw: unknown): RelayDeployment | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const kind = d.kind === 'docker' ? 'docker' : 'ssh';
  const sshHostOk = kind === 'docker' ? typeof d.sshHostId === 'string' : isString(d.sshHostId);
  if (
    !sshHostOk ||
    !isString(d.address) ||
    !isString(d.baseUrl) ||
    !isString(d.relayId) ||
    !RELAY_ID_PATTERN.test(d.relayId) ||
    !isString(d.name) ||
    !isRelayPublicKey(d.ownerPublicKey) ||
    typeof d.relayVersion !== 'string' ||
    !isString(d.deployedAt)
  ) {
    return null;
  }
  return {
    sshHostId: d.sshHostId as string,
    ...(kind === 'docker' ? { kind } : {}),
    address: d.address,
    baseUrl: d.baseUrl,
    relayId: d.relayId,
    name: d.name,
    ownerPublicKey: d.ownerPublicKey,
    relayVersion: d.relayVersion,
    deployedAt: d.deployedAt,
    complete: d.complete === true,
  };
}

function parseDeployments(value: Record<string, unknown>): RelayDeployment[] {
  const raw = Array.isArray(value.deployments) ? value.deployments : [value.deployment];
  const result: RelayDeployment[] = [];
  for (const item of raw) {
    const deployment = parseDeployment(item);
    if (
      deployment &&
      !result.some(
        (d) =>
          d.relayId === deployment.relayId ||
          (Boolean(d.sshHostId) && d.sshHostId === deployment.sshHostId) ||
          (d.kind === 'docker' && deployment.kind === 'docker' && d.baseUrl === deployment.baseUrl),
      )
    ) {
      result.push(deployment);
    }
  }
  return result;
}

function parseConfig(raw: unknown): RelayConfig {
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_CONFIG);
  const value = raw as Record<string, unknown>;
  const host = (value.host ?? {}) as Partial<RelayHostSettings>;
  const current = value.version === CONFIG_VERSION;
  return {
    version: CONFIG_VERSION,
    active: current ? parseActive(value.active) : null,
    host: {
      enabled: current && host.enabled === true,
      port: typeof host.port === 'number' && Number.isInteger(host.port) ? host.port : DEFAULT_RELAY_PORT,
      listenAll: host.listenAll === true,
      externalUrl: typeof host.externalUrl === 'string' && host.externalUrl ? host.externalUrl : null,
      relayId: current && isString(host.relayId) && RELAY_ID_PATTERN.test(host.relayId) ? host.relayId : null,
    },
    deployments: current ? parseDeployments(value) : [],
  };
}

function legacyDeployment(config: RelayConfig): RelayDeployment | null {
  return config.deployments.find((d) => d.relayId === config.active?.relayId) ?? config.deployments[0] ?? null;
}

function secretsFile(relayId: string): string {
  return relayDataPath('secrets', `${relayId}.enc`);
}

function readSecretsFile(relayId: string): RelaySecrets | null {
  if (!RELAY_ID_PATTERN.test(relayId) || !secureStorageAvailable()) return null;
  try {
    const encrypted = fs.readFileSync(secretsFile(relayId), 'utf8');
    const parsed = JSON.parse(safeStorage.decryptString(Buffer.from(encrypted, 'base64'))) as Partial<RelaySecrets>;
    const credentialOk = isString(parsed.credential) || (parsed.credential === '' && Boolean(parsed.agentNet));
    return credentialOk && typeof parsed.credential === 'string' && isString(parsed.seed)
      ? { credential: parsed.credential, seed: parsed.seed, ...(parsed.agentNet ? { agentNet: parsed.agentNet } : {}) } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('relay secrets unreadable');
    return null;
  }
}

function removeLegacySecrets(): void {
  for (const name of ['credential.enc', 'owner-credential.enc']) {
    try {
      fs.rmSync(relayDataPath(name), { force: true });
    } catch {
    }
  }
}

function load(): Cache {
  const scope = activeOwnerScopeKey();
  if (cache?.scope === scope) return cache;
  let config = structuredClone(DEFAULT_CONFIG);
  if (getActiveAppSession().dataOwnerId) {
    try {
      const raw = JSON.parse(fs.readFileSync(relayDataPath('config.json'), 'utf8')) as Record<string, unknown>;
      config = parseConfig(raw);
      if (raw.version !== CONFIG_VERSION) removeLegacySecrets();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('relay config unreadable, using official relay');
    }
  }
  cache = { scope, config, secrets: new Map() };
  return cache;
}

function cachedSecrets(state: Cache, relayId: string): RelaySecrets | null {
  if (!state.secrets.has(relayId)) state.secrets.set(relayId, readSecretsFile(relayId));
  return state.secrets.get(relayId) ?? null;
}

export function readRelayConfig(): RelayConfig {
  return structuredClone(load().config);
}

export function readRelaySecrets(relayId: string, options?: { fresh?: boolean }): RelaySecrets | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  if (options?.fresh) load().secrets.delete(relayId);
  return cachedSecrets(load(), relayId);
}

export function activeSelfHostedRelay(): ActiveSelfHostedRelay | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  const state = load();
  const active = state.config.active;
  const secrets = active ? cachedSecrets(state, active.relayId) : null;
  if (!active || !secrets) return null;
  return {
    relayId: active.relayId,
    scopeKey: activeOwnerScopeKey(),
    name: active.name,
    baseUrl: active.baseUrl,
    role: active.role,
    credential: secrets.credential,
    deviceId: active.deviceId,
    signingSeed: secrets.seed,
    ownerPublicKey: active.ownerPublicKey,
  };
}

export function activeRelayOrigin(): RelayOrigin | null {
  return activeSelfHostedRelay() ? load().config.active!.origin : null;
}

export function installSelfHostedRelayRouting(): void {
  setSelfHostedRelaySource(activeSelfHostedRelay);
}

function writeAtomically(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function requireSignedIn(): void {
  if (!getActiveAppSession().dataOwnerId) throw new Error('NOT_SIGNED_IN');
}

export function writeRelayConfig(next: RelayConfig): void {
  requireSignedIn();
  const state = load();
  writeAtomically(relayDataPath('config.json'), JSON.stringify({ ...next, deployment: legacyDeployment(next) }, null, 2));
  state.config = structuredClone(next);
}

export function writeRelaySecrets(relayId: string, secrets: RelaySecrets): void {
  requireSignedIn();
  if (!RELAY_ID_PATTERN.test(relayId)) throw new Error('INVALID_RELAY_ID');
  if (!secureStorageAvailable()) throw new Error('SECURE_STORAGE_UNAVAILABLE');
  writeAtomically(secretsFile(relayId), safeStorage.encryptString(JSON.stringify(secrets)).toString('base64'));
  load().secrets.set(relayId, { ...secrets });
}

export function deleteRelaySecrets(relayId: string): void {
  if (!getActiveAppSession().dataOwnerId || !RELAY_ID_PATTERN.test(relayId)) return;
  fs.rmSync(secretsFile(relayId), { force: true });
  load().secrets.set(relayId, null);
}

export function invalidateRelayConfigCache(): void {
  cache = null;
}
