import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { oauthSecureStorageAvailable } from '../plugin-oauth/identityStore.js';
import { setSelfHostedRelaySource, type ActiveSelfHostedRelay } from './selfHostedRelayRouting.js';
import { readNotificationBridgeConfig } from '@cindy/agent-net-relay/notification-bridge';
import {
  defaultRelayConfig,
  isCurrentRelayConfigVersion,
  parseRelayConfig,
  parseRelaySecrets,
  RELAY_CONFIG_DIR,
  RELAY_CONFIG_FILE,
  RELAY_ID_PATTERN,
  serializeRelayConfig,
  type RelayConfig,
  type RelayOrigin,
  type RelaySecrets,
} from './selfHostedRelayConfigCore.js';

export type {
  ActiveRelay,
  RelayConfig,
  RelayDeployment,
  RelayHostSettings,
  RelayOrigin,
  RelayRole,
  RelaySecrets,
} from './selfHostedRelayConfigCore.js';

export function readHostNotificationBridgeConfig() { return readNotificationBridgeConfig(process.env); }

const log = createLogger('self-hosted-relay:config');

const DIR = RELAY_CONFIG_DIR;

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

function secretsFile(relayId: string): string {
  return relayDataPath('secrets', `${relayId}.enc`);
}

function readSecretsFile(relayId: string): RelaySecrets | null {
  if (!RELAY_ID_PATTERN.test(relayId) || !secureStorageAvailable()) return null;
  try {
    const encrypted = fs.readFileSync(secretsFile(relayId), 'utf8');
    return parseRelaySecrets(safeStorage.decryptString(Buffer.from(encrypted, 'base64')));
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
  let config = defaultRelayConfig();
  if (getActiveAppSession().dataOwnerId) {
    try {
      const raw = JSON.parse(fs.readFileSync(relayDataPath(RELAY_CONFIG_FILE), 'utf8')) as Record<string, unknown>;
      config = parseRelayConfig(raw);
      if (!isCurrentRelayConfigVersion(raw)) removeLegacySecrets();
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

export function readRelaySecrets(relayId: string, options?: { fresh?: boolean; retryMissingAgentNet?: boolean }): RelaySecrets | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  const state = load();
  if (options?.fresh) state.secrets.delete(relayId);
  if (options?.retryMissingAgentNet && state.secrets.has(relayId) && !state.secrets.get(relayId)?.agentNet) {
    // A failed media lookup must not evict the active relay's legacy credentials.
    const latest = readSecretsFile(relayId);
    if (latest) state.secrets.set(relayId, latest);
  }
  return cachedSecrets(state, relayId);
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
  writeAtomically(relayDataPath(RELAY_CONFIG_FILE), serializeRelayConfig(next));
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
