import { UNRECOVERABLE_PROVIDER_CREDENTIAL, parseCustomProviderHeaders, type UnrecoverableProviderCredential } from './providerCredentialState.js';
export { UNRECOVERABLE_PROVIDER_CREDENTIAL, type UnrecoverableProviderCredential } from './providerCredentialState.js';
import { createMcpAppRevisionKeyStore } from './mcpAppRevisionKeyCore.js';
import {
  isInstalledByokProvider,
  readByokCredential,
} from '../model-access/byokCredentials.js';
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createGhostSecretStore, credentialErrorCode } from './ghostSecretStoreCore.js';
import { createCompanionSecretIo } from './companionSecretCore.js';

import { storedCustomProviderId } from '@cindy/model-providers';
import { customMcpConnectionBinding, type CustomMcpConfig } from '../../shared/customMcp.js';

import { createLogger } from '../logger.js';
import {
  providerSecretStorageKey,
  customProviderHeaderStorageKey,
  customProviderSecretStorageKey,
  customMcpSecretStorageKey,
  customMcpPendingStorageKey,
  customMcpPendingBackupStorageKey,
  providerOAuthStorageKey,
  ghostSecretStorageKey,
  ghostSecretHintStorageKey,
  deriveGhostSecretTail,
  GHOST_QUARANTINED_OAUTH_PREFIX,
  PROVIDER_SECRET_IDS,
  DYNAMIC_SECRET_PREFIXES,
  PROVIDER_SECRET_OWNER_STORAGE_KEY,
  PI_PROXY_DERIVATION_KEY_STORAGE_KEY,
  MCP_APP_REVISION_KEY_STORAGE_KEY,
  REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY,
  type ProviderSecretId,
} from '../../shared/providerSecrets.js';
import {
  getActiveAppSession,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
} from '../appSessionState.js';
import { ownerStoragePrefix, resolveOwnerScopedSecretStorageKey } from './providerSecretOwnerKey.js';
export { resolveOwnerScopedSecretStorageKey } from './providerSecretOwnerKey.js';
import { hasLegacyOwnerNamespaceClaim } from '../ownerNamespaceMigration.js';

const log = createLogger('providerSecretStore');

const OWNER_STORAGE_KEY = PROVIDER_SECRET_OWNER_STORAGE_KEY;

export interface SecretStorageIo {
  ownerScoped?: boolean;
  isAvailable(): boolean;
  read(storageKey: string): string | null;
  write(storageKey: string, value: string): boolean;
  remove(storageKey: string): { success: boolean; error?: string };
  list(): string[];
}

function secretDir(): string {
  return path.join(app.getPath('userData'), 'safe-storage');
}

function isManagedSecretStorageKey(key: string): boolean {
  return (
    PROVIDER_SECRET_IDS.some((id) => providerSecretStorageKey(id) === key) ||
    DYNAMIC_SECRET_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

const OAUTH_ACCOUNTS_CACHE_LIMIT = 256;
const oauthAccountsManifestCache = new Map<string, { stamp: string; value: string }>();

function readPhysical(storageKey: string): string | null {
  if (!safeStorage.isEncryptionAvailable()) return null;
  const filepath = path.join(secretDir(), `${storageKey}.enc`);
  if (storageKey.endsWith('-accounts')) {
    const stat = fs.statSync(filepath, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      oauthAccountsManifestCache.delete(filepath);
      return null;
    }
    const stamp = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
    const cached = oauthAccountsManifestCache.get(filepath);
    if (cached && cached.stamp === stamp) return cached.value;
    const value = safeStorage.decryptString(Buffer.from(fs.readFileSync(filepath, 'utf-8'), 'base64'));
    if (oauthAccountsManifestCache.size >= OAUTH_ACCOUNTS_CACHE_LIMIT) {
      const oldest = oauthAccountsManifestCache.keys().next().value;
      if (oldest !== undefined) oauthAccountsManifestCache.delete(oldest);
    }
    oauthAccountsManifestCache.set(filepath, { stamp, value });
    return value;
  }
  if (!fs.existsSync(filepath)) return null;
  return safeStorage.decryptString(Buffer.from(fs.readFileSync(filepath, 'utf-8'), 'base64'));
}

function writePhysical(storageKey: string, value: string): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  fs.mkdirSync(secretDir(), { recursive: true });
  const encrypted = safeStorage.encryptString(value);
  const filepath = path.join(secretDir(), `${storageKey}.enc`);
  oauthAccountsManifestCache.delete(filepath);
  fs.writeFileSync(
    filepath,
    encrypted.toString('base64'),
    'utf-8',
  );
  return true;
}

function migrateLegacySecretsForCloudOwner(ownerId: string): void {
  if (ownerId === LOCAL_DATA_OWNER_ID) return;
  if (!hasLegacyOwnerNamespaceClaim(ownerId)) return;
  let previousLegacyOwner: string | null = null;
  try {
    previousLegacyOwner = readPhysical(OWNER_STORAGE_KEY);
  } catch {
    previousLegacyOwner = null;
  }
  if (previousLegacyOwner && previousLegacyOwner !== ownerId) return;

  const targetPrefix = ownerStoragePrefix(ownerId);
  try {
    for (const fileName of fs.readdirSync(secretDir())) {
      if (!fileName.endsWith('.enc')) continue;
      const logicalKey = fileName.slice(0, -'.enc'.length);
      if (!isManagedSecretStorageKey(logicalKey)) continue;
      const source = path.join(secretDir(), fileName);
      const target = path.join(secretDir(), `${targetPrefix}${logicalKey}.enc`);
      if (fs.existsSync(target)) fs.unlinkSync(source);
      else fs.renameSync(source, target);
    }
    writePhysical(OWNER_STORAGE_KEY, ownerId);
    log.info('legacy provider secrets migrated into owner namespace', { ownerId });
  } catch (err) {
    log.warn('legacy provider secret migration failed', {
      stage: 'legacy-migration',
      code: credentialErrorCode(err),
    });
  }
}

const electronSecretIo: SecretStorageIo = {
  ownerScoped: true,
  isAvailable() {
    return safeStorage.isEncryptionAvailable();
  },
  read(storageKey) {
    const scopedKey = resolveOwnerScopedSecretStorageKey(storageKey);
    return scopedKey ? readPhysical(scopedKey) : null;
  },
  write(storageKey, value) {
    const scopedKey = resolveOwnerScopedSecretStorageKey(storageKey);
    return scopedKey ? writePhysical(scopedKey, value) : false;
  },
  remove(storageKey) {
    const scopedKey = resolveOwnerScopedSecretStorageKey(storageKey);
    if (!scopedKey) return { success: true };
    const filepath = path.join(secretDir(), `${scopedKey}.enc`);
    oauthAccountsManifestCache.delete(filepath);
    try {
      fs.unlinkSync(filepath);
      return { success: true };
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { success: true };
      }
      return { success: false, error: 'remove_failed' };
    }
  },
  list() {
    const ownerId = getActiveAppSession().dataOwnerId;
    if (!ownerId) return [];
    const prefix = ownerStoragePrefix(ownerId);
    try {
      return fs
        .readdirSync(secretDir())
        .filter((f) => f.startsWith(prefix) && f.endsWith('.enc'))
        .map((f) => f.slice(prefix.length, -'.enc'.length));
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  },
};

const secretsClearedListeners = new Set<() => void>();
export function setProviderSecretsClearedListener(listener: () => void): void {
  secretsClearedListeners.clear();
  secretsClearedListeners.add(listener);
}
export function addProviderSecretsClearedListener(listener: () => void): () => void {
  secretsClearedListeners.add(listener);
  return () => {
    secretsClearedListeners.delete(listener);
  };
}

export interface ProviderSecretStore {
  get(id: ProviderSecretId): string | null;
  set(id: ProviderSecretId, value: string): boolean;
  remove(id: ProviderSecretId): { success: boolean; error?: string };
  has(id: ProviderSecretId): boolean;
  clearAll(): void;
  invalidateCaches(): void;
  getOwnerUserId(): string | null;
  reconcileOwner(userId: string): { cleared: boolean };
}

export function createProviderSecretStore(
  io: SecretStorageIo = electronSecretIo,
): ProviderSecretStore {
  let lastReconciledOwnerId: string | null = null;
  const notifySecretsCleared = (): void => {
    mcpAppRevisionKeyStore.clear();
    for (const listener of secretsClearedListeners) {
      try {
        listener();
      } catch {
      }
    }
  };
  const clearAllSecrets = (): void => {
    for (const id of PROVIDER_SECRET_IDS) {
      io.remove(providerSecretStorageKey(id));
    }
    io.remove(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY);
    io.remove(PI_PROXY_DERIVATION_KEY_STORAGE_KEY);
    io.remove(MCP_APP_REVISION_KEY_STORAGE_KEY);
    for (const key of io.list()) {
      if (DYNAMIC_SECRET_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        io.remove(key);
      }
    }
    notifySecretsCleared();
  };
  return {
    get(id) {
      try {
        return io.read(providerSecretStorageKey(id));
      } catch (err) {
        log.warn(
          { id, err: err instanceof Error ? err.message : String(err) },
          'read provider secret failed',
        );
        return null;
      }
    },
    set(id, value) {
      try {
        return io.write(providerSecretStorageKey(id), value);
      } catch (err) {
        log.warn(
          { id, err: err instanceof Error ? err.message : String(err) },
          'write provider secret failed',
        );
        return false;
      }
    },
    remove(id) {
      return io.remove(providerSecretStorageKey(id));
    },
    has(id) {
      try {
        return io.read(providerSecretStorageKey(id)) != null;
      } catch {
        return false;
      }
    },
    clearAll() {
      clearAllSecrets();
    },
    invalidateCaches() {
      lastReconciledOwnerId = null;
      notifySecretsCleared();
    },
    getOwnerUserId() {
      if (io.ownerScoped) return getActiveAppSession().dataOwnerId;
      try {
        return io.read(OWNER_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    reconcileOwner(userId) {
      if (io.ownerScoped) {
        if (getActiveAppSession().dataOwnerId !== userId) {
          log.warn('provider secret owner does not match active app session', { userId });
          return { cleared: false };
        }
        migrateLegacySecretsForCloudOwner(userId);
        if (lastReconciledOwnerId !== userId) {
          notifySecretsCleared();
          lastReconciledOwnerId = userId;
        }
        return { cleared: false };
      }
      let prev: string | null = null;
      try {
        prev = io.read(OWNER_STORAGE_KEY);
      } catch {
        prev = null;
      }
      const cleared = prev != null && prev !== userId;
      if (cleared) {
        clearAllSecrets();
        log.info({ prevOwner: prev, userId }, 'provider secrets cleared on account switch');
      }
      try {
        io.write(OWNER_STORAGE_KEY, userId);
      } catch (err) {
        log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'write provider secret owner failed',
        );
      }
      return { cleared };
    },
  };
}

export function providerSecretSavedForSetup(id: ProviderSecretId): boolean {
  const physicalKey = resolveOwnerScopedSecretStorageKey(providerSecretStorageKey(id));
  if (!physicalKey) return false;
  try {
    fs.statSync(path.join(secretDir(), `${physicalKey}.enc`), { bigint: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

let singleton: ProviderSecretStore | null = null;

export function getProviderSecretStore(): ProviderSecretStore {
  if (!singleton) singleton = createProviderSecretStore();
  return singleton;
}

export function readCustomProviderKey(providerId: string, agent: string): string | null {
  const byok = readByokCredential(providerId, agent);
  if (byok) return byok;
  if (isInstalledByokProvider(providerId)) return null;
  const storageProviderId = storedCustomProviderId(providerId);
  try {
    return electronSecretIo.read(customProviderSecretStorageKey(storageProviderId, agent));
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'read custom provider key failed',
    );
    return null;
  }
}


export function readCustomProviderHeaders(
  providerId: string,
  agent: string,
): Record<string, string> | null {
  const storageProviderId = storedCustomProviderId(providerId);
  try {
    const raw = electronSecretIo.read(customProviderHeaderStorageKey(storageProviderId, agent));
    return raw === null ? null : parseCustomProviderHeaders(raw);
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'read custom provider headers failed',
    );
    return null;
  }
}

export function readCustomProviderKeyForMutation(
  providerId: string,
  agent: string,
): string | null | UnrecoverableProviderCredential {
  const logicalKey = customProviderSecretStorageKey(providerId, agent);
  const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
  if (!scopedKey) throw new Error('provider secret owner is unavailable');
  let encoded: string;
  try {
    encoded = fs.readFileSync(path.join(secretDir(), `${scopedKey}.enc`), 'utf-8');
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'read custom provider key snapshot failed',
    );
    throw new Error('existing provider credential is unreadable');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('provider credential encryption is unavailable');
  }
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'decrypt custom provider key snapshot failed',
    );
    return UNRECOVERABLE_PROVIDER_CREDENTIAL;
  }
}

export function readCustomProviderHeadersForMutation(
  providerId: string,
  agent: string,
): Record<string, string> | null | UnrecoverableProviderCredential {
  const logicalKey = customProviderHeaderStorageKey(providerId, agent);
  const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
  if (!scopedKey) throw new Error('provider secret owner is unavailable');
  let encoded: string;
  try {
    encoded = fs.readFileSync(path.join(secretDir(), `${scopedKey}.enc`), 'utf-8');
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('existing provider header credentials are unreadable');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('provider credential encryption is unavailable');
  }
  try {
    return parseCustomProviderHeaders(
      safeStorage.decryptString(Buffer.from(encoded, 'base64')),
    );
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'decrypt custom provider headers snapshot failed',
    );
    return UNRECOVERABLE_PROVIDER_CREDENTIAL;
  }
}

export function storeCustomProviderKey(
  providerId: string,
  agent: string,
  value: string,
): boolean {
  try {
    return electronSecretIo.write(customProviderSecretStorageKey(providerId, agent), value);
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'write custom provider key failed',
    );
    return false;
  }
}

export function storeCustomProviderHeaders(
  providerId: string,
  agent: string,
  headers: Record<string, string>,
): boolean {
  try {
    return electronSecretIo.write(
      customProviderHeaderStorageKey(providerId, agent),
      JSON.stringify(headers),
    );
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'write custom provider headers failed',
    );
    return false;
  }
}

export function readRemoteMcpBridgeToken(): string | null {
  try {
    return electronSecretIo.read(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'read remote mcp bridge token failed',
    );
    return null;
  }
}

export function writeRemoteMcpBridgeToken(value: string): boolean {
  try {
    return electronSecretIo.write(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY, value);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'write remote mcp bridge token failed',
    );
    return false;
  }
}

export function readPiProxyDerivationKey(): string | null {
  try {
    return electronSecretIo.read(PI_PROXY_DERIVATION_KEY_STORAGE_KEY);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'read pi proxy derivation key failed',
    );
    return null;
  }
}

export function writePiProxyDerivationKey(value: string): boolean {
  try {
    return electronSecretIo.write(PI_PROXY_DERIVATION_KEY_STORAGE_KEY, value);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'write pi proxy derivation key failed',
    );
    return false;
  }
}

const mcpAppRevisionKeyStore = createMcpAppRevisionKeyStore({
  filePath: () => {
    const storageKey = resolveOwnerScopedSecretStorageKey(MCP_APP_REVISION_KEY_STORAGE_KEY);
    if (!storageKey || isAppSessionBoundaryPending()) throw new Error('owner unavailable');
    return path.join(secretDir(), `${storageKey}.enc`);
  },
  available: () => safeStorage.isEncryptionAvailable(),
  read: () => readPhysical(resolveOwnerScopedSecretStorageKey(MCP_APP_REVISION_KEY_STORAGE_KEY)!),
  encrypt: value => safeStorage.encryptString(value).toString('base64'),
});
export function getMcpAppRevisionKey(): string { return mcpAppRevisionKeyStore.get(); }

export function removeCustomProviderKey(
  providerId: string,
  agent: string,
): { success: boolean; error?: string } {
  try {
    return electronSecretIo.remove(customProviderSecretStorageKey(providerId, agent));
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'remove custom provider key failed',
    );
    return { success: false, error: 'remove_failed' };
  }
}

export function removeCustomProviderHeaders(
  providerId: string,
  agent: string,
): { success: boolean; error?: string } {
  try {
    return electronSecretIo.remove(customProviderHeaderStorageKey(providerId, agent));
  } catch (err) {
    log.warn(
      { providerId, agent, err: err instanceof Error ? err.message : String(err) },
      'remove custom provider headers failed',
    );
    return { success: false, error: 'remove_failed' };
  }
}

export function customMcpOAuthStorage(digest: string) {
  const key = 'private_mcp_oauth_' + digest;
  const physical = resolveOwnerScopedSecretStorageKey(key);
  function check() {
    if (!physical || physical !== resolveOwnerScopedSecretStorageKey(key) || isAppSessionBoundaryPending())
      throw new Error('MCP_OAUTH_OWNER_CHANGED');
  }
  return {
    read() { check(); return electronSecretIo.read(key) ?? ''; },
    write(value: string) {
      check();
      if (!(value ? electronSecretIo.write(key, value) : electronSecretIo.remove(key).success))
        throw new Error('MCP_OAUTH_STORAGE_FAILED');
    },
  };
}

const customMcpTokenReadOverrides = new Map<string, {
  value: string | null;
  committedValue: string | null;
  committed: boolean;
}>();

export function readCustomMcpTokenCommitted(mcpId: string): string | null {
  try {
    const logicalKey = customMcpSecretStorageKey(mcpId);
    const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
    const override = scopedKey ? customMcpTokenReadOverrides.get(scopedKey) : undefined;
    if (override) {
      if (override.committed) return override.committedValue;
      if (scopedKey && !activeCustomMcpTokenMutations.has(scopedKey)) {
        throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      }
      return override.value;
    }
    const pendingScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(mcpId));
    const backupScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(mcpId));
    if ((pendingScopedKey && pendingFileExists(pendingScopedKey))
      || (backupScopedKey && pendingFileExists(backupScopedKey))) {
      throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'MCP_TOKEN_PROMOTION_FAILED') throw error;
  }
  return readCustomMcpToken(mcpId);
}

export function releaseCommittedCustomMcpTokenOverrides(): void {
  for (const [key, override] of customMcpTokenReadOverrides) {
    if (override.committed) customMcpTokenReadOverrides.delete(key);
  }
}

export function readCustomMcpToken(mcpId: string): string | null {
  try {
    const logicalKey = customMcpSecretStorageKey(mcpId);
    const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
    if (scopedKey && customMcpTokenReadOverrides.has(scopedKey)) {
      return customMcpTokenReadOverrides.get(scopedKey)?.value ?? null;
    }
    return electronSecretIo.read(logicalKey);
  } catch (err) {
    log.warn(
      { mcpId, err: err instanceof Error ? err.message : String(err) },
      'read custom mcp token failed',
    );
    return null;
  }
}

const customMcpTokenLogAt = new Map<string, number>();
const CUSTOM_MCP_TOKEN_LOG_INTERVAL_MS = 60_000;

function logCustomMcpTokenMutationFailure(operation: 'write' | 'remove', stage: string, reason: string): void {
  const key = `${operation}:${stage}:${reason}`;
  const now = Date.now();
  if (now - (customMcpTokenLogAt.get(key) ?? 0) < CUSTOM_MCP_TOKEN_LOG_INTERVAL_MS) return;
  customMcpTokenLogAt.set(key, now);
  log.warn('custom mcp token mutation failed', { operation, stage, reason });
}

function isCustomMcpTokenEncryptionAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  const backend = typeof safeStorage.getSelectedStorageBackend === 'function'
    ? safeStorage.getSelectedStorageBackend()
    : undefined;
  return !(process.platform === 'linux' && backend === 'basic_text');
}

function writeScopedCustomMcpToken(scopedKey: string, value: string): boolean {
  if (!isCustomMcpTokenEncryptionAvailable()) {
    logCustomMcpTokenMutationFailure('write', 'encrypt', 'encryption_unavailable');
    return false;
  }
  let encrypted: string;
  try {
    encrypted = safeStorage.encryptString(value).toString('base64');
  } catch {
    logCustomMcpTokenMutationFailure('write', 'encrypt', 'encrypt_failed');
    return false;
  }
  try {
    const directory = secretDir();
    const target = path.join(directory, `${scopedKey}.enc`);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${target}.${randomBytes(16).toString('hex')}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, encrypted, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, target);
      return true;
    } finally {
      try {
        fs.unlinkSync(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logCustomMcpTokenMutationFailure('write', 'cleanup', 'cleanup_failed');
        }
      }
    }
  } catch {
    logCustomMcpTokenMutationFailure('write', 'write', 'write_failed');
    return false;
  }
}

export function storeCustomMcpToken(mcpId: string, value: string): boolean {
  const scopedKey = resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey(mcpId));
  if (!scopedKey) return false;
  return writeScopedCustomMcpToken(scopedKey, value);
}

function readScopedCustomMcpToken(scopedKey: string): string | null {
  const filepath = path.join(secretDir(), `${scopedKey}.enc`);
  try {
    return fs.readFileSync(filepath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function restoreScopedCustomMcpToken(scopedKey: string, ciphertext: string | null): void {
  const directory = secretDir();
  const target = path.join(directory, `${scopedKey}.enc`);
  oauthAccountsManifestCache.delete(target);
  if (ciphertext === null) {
    try {
      fs.unlinkSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return;
  }
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${target}.${randomBytes(16).toString('hex')}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, ciphertext, 'utf-8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
    }
  }
}

export interface CustomMcpTokenMutationResult {
  commit(): void;
  release(): void;
  rollback(): void;
}

export interface CustomMcpTokenMutation {
  write(token: string): CustomMcpTokenMutationResult | null;
  remove(): CustomMcpTokenMutationResult | null;
}

type PendingCustomMcpToken = {
  binding: string | null;
  action: 'write';
  token: string;
} | {
  binding: string | null;
  action: 'remove';
};

const activeCustomMcpTokenMutations = new Set<string>();

function readPendingCustomMcpToken(pendingScopedKey: string): PendingCustomMcpToken | null {
  try {
    const raw = readPhysical(pendingScopedKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingCustomMcpToken> | null;
    if (!parsed || (parsed.binding !== null && typeof parsed.binding !== 'string')) return null;
    const binding = parsed.binding ?? null;
    if (parsed.action === 'remove') return { binding, action: 'remove' };
    if (parsed.action === 'write' && typeof parsed.token === 'string') {
      return { binding, action: 'write', token: parsed.token };
    }
    return null;
  } catch {
    return null;
  }
}

function removePendingCustomMcpToken(pendingScopedKey: string): void {
  restoreScopedCustomMcpToken(pendingScopedKey, null);
}

function writePendingCustomMcpToken(pendingScopedKey: string, payload: PendingCustomMcpToken): boolean {
  return writeScopedCustomMcpToken(pendingScopedKey, JSON.stringify(payload));
}

function pendingFileExists(scopedKey: string): boolean {
  try {
    return fs.existsSync(path.join(secretDir(), `${scopedKey}.enc`));
  } catch {
    return true;
  }
}

function applyCustomMcpTokenPayload(scopedKey: string, pending: PendingCustomMcpToken): boolean {
  if (pending.action === 'write') {
    if (!writeScopedCustomMcpToken(scopedKey, pending.token)) {
      logCustomMcpTokenMutationFailure('write', 'apply', 'write_failed');
      return false;
    }
  } else {
    const filepath = path.join(secretDir(), `${scopedKey}.enc`);
    oauthAccountsManifestCache.delete(filepath);
    try {
      fs.unlinkSync(filepath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logCustomMcpTokenMutationFailure('remove', 'apply', 'remove_failed');
        return false;
      }
    }
  }
  return true;
}

function applyPendingCustomMcpToken(scopedKey: string, pendingScopedKey: string, backupScopedKey?: string): boolean {
  const pending = readPendingCustomMcpToken(pendingScopedKey);
  if (!pending) return false;
  if (!applyCustomMcpTokenPayload(scopedKey, pending)) return false;
  removePendingCustomMcpToken(pendingScopedKey);
  if (backupScopedKey) {
    try {
      removePendingCustomMcpToken(backupScopedKey);
    } catch {
      logCustomMcpTokenMutationFailure('write', 'backup-cleanup', 'remove_failed');
    }
  }
  return true;
}

export function clearCustomMcpTokenState(mcpId: string): void {
  if (!/^[a-z0-9_-]{1,40}$/.test(mcpId)) return;
  try {
    const scopedKey = resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey(mcpId));
    const pendingScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(mcpId));
    const backupScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(mcpId));
    if (scopedKey) {
      const override = customMcpTokenReadOverrides.get(scopedKey);
      if (override) {
        customMcpTokenReadOverrides.set(scopedKey, {
          value: override.value,
          committedValue: override.value,
          committed: true,
        });
      }
    }
    if (pendingScopedKey) removePendingCustomMcpToken(pendingScopedKey);
    if (backupScopedKey) removePendingCustomMcpToken(backupScopedKey);
  } catch {
    logCustomMcpTokenMutationFailure('remove', 'clear', 'remove_failed');
  }
}

export function hasPendingCustomMcpToken(mcpId: string): boolean {
  try {
    const pendingScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(mcpId));
    const backupScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(mcpId));
    return Boolean(
      (pendingScopedKey && pendingFileExists(pendingScopedKey))
      || (backupScopedKey && pendingFileExists(backupScopedKey)),
    );
  } catch {
    return true;
  }
}

export function resolvePendingCustomMcpTokens(
  configs: readonly Pick<CustomMcpConfig, 'id' | 'transport' | 'url' | 'headers' | 'stdio'>[],
): void {
  for (const config of configs) {
    const scopedKey = resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey(config.id));
    const pendingScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(config.id));
    const backupScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(config.id));
    if (!scopedKey || !pendingScopedKey || activeCustomMcpTokenMutations.has(scopedKey)) continue;
    const binding = customMcpConnectionBinding(config);
    const pendingExists = pendingFileExists(pendingScopedKey);
    const backupExists = Boolean(backupScopedKey && pendingFileExists(backupScopedKey));
    if (!pendingExists) {
      if (backupScopedKey && backupExists) removePendingCustomMcpToken(backupScopedKey);
      continue;
    }
    const pending = readPendingCustomMcpToken(pendingScopedKey);
    if (!pending) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    const backup = backupScopedKey && backupExists ? readPendingCustomMcpToken(backupScopedKey) : null;
    if (backupScopedKey && backupExists && !backup) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    const chosen = pending.binding === binding
      ? pending
      : backup && backup.binding === binding ? backup : null;
    if (!chosen) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    if (!applyCustomMcpTokenPayload(scopedKey, chosen)) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    const override = customMcpTokenReadOverrides.get(scopedKey);
    if (override) {
      override.committed = true;
      override.committedValue = chosen.action === 'write' ? chosen.token : null;
    }
    let pendingRemoved = false;
    try {
      removePendingCustomMcpToken(pendingScopedKey);
      pendingRemoved = true;
    } catch {
      logCustomMcpTokenMutationFailure('write', 'pending-cleanup', 'remove_failed');
    }
    if (pendingRemoved && backupScopedKey && backupExists) {
      try {
        removePendingCustomMcpToken(backupScopedKey);
      } catch {
        logCustomMcpTokenMutationFailure('write', 'backup-cleanup', 'remove_failed');
      }
    }
  }
}

export function captureCustomMcpTokenMutation(mcpId: string, binding?: string): CustomMcpTokenMutation | null {
  const logicalKey = customMcpSecretStorageKey(mcpId);
  const ownerId = getActiveAppSession().dataOwnerId;
  const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
  const pendingScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(mcpId));
  const backupScopedKey = resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(mcpId));
  if (!ownerId || !scopedKey || !pendingScopedKey || !backupScopedKey) return null;
  const current = () =>
    !isAppSessionBoundaryPending()
    && getActiveAppSession().dataOwnerId === ownerId
    && resolveOwnerScopedSecretStorageKey(logicalKey) === scopedKey
    && resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey(mcpId)) === pendingScopedKey
    && resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey(mcpId)) === backupScopedKey;
  const result = (
    previousOverride: { value: string | null; committedValue: string | null; committed: boolean } | undefined,
    previousPending: string | null,
  ): CustomMcpTokenMutationResult => ({
    commit() {
      let applied = false;
      try {
        applied = applyPendingCustomMcpToken(scopedKey, pendingScopedKey, backupScopedKey);
      } finally {
        activeCustomMcpTokenMutations.delete(scopedKey);
      }
      if (!applied) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      const override = customMcpTokenReadOverrides.get(scopedKey);
      if (override) override.committed = true;
    },
    release() {
      activeCustomMcpTokenMutations.delete(scopedKey);
      const override = customMcpTokenReadOverrides.get(scopedKey);
      if (override?.committed) customMcpTokenReadOverrides.delete(scopedKey);
    },
    rollback() {
      activeCustomMcpTokenMutations.delete(scopedKey);
      try {
        if (previousPending !== null) {
          restoreScopedCustomMcpToken(pendingScopedKey, previousPending);
          removePendingCustomMcpToken(backupScopedKey);
        } else {
          removePendingCustomMcpToken(pendingScopedKey);
          removePendingCustomMcpToken(backupScopedKey);
        }
      } catch {
        logCustomMcpTokenMutationFailure('write', 'rollback', 'rollback_failed');
      }
      if (previousOverride) customMcpTokenReadOverrides.set(scopedKey, previousOverride);
      else customMcpTokenReadOverrides.delete(scopedKey);
    },
  });
  const stage = (
    payload: PendingCustomMcpToken,
    previousOverride: { value: string | null; committedValue: string | null; committed: boolean } | undefined,
  ): CustomMcpTokenMutationResult | null => {
    if (pendingFileExists(backupScopedKey)) {
      logCustomMcpTokenMutationFailure(payload.action, 'pending-backup', 'existing');
      return null;
    }
    let previousPending: string | null;
    try {
      previousPending = readScopedCustomMcpToken(pendingScopedKey);
    } catch {
      logCustomMcpTokenMutationFailure(payload.action, 'pending-snapshot', 'read_failed');
      return null;
    }
    if (previousPending !== null) {
      try {
        restoreScopedCustomMcpToken(backupScopedKey, previousPending);
      } catch {
        logCustomMcpTokenMutationFailure(payload.action, 'pending-backup', 'write_failed');
        return null;
      }
    }
    if (!writePendingCustomMcpToken(pendingScopedKey, payload)) {
      if (previousPending !== null) removePendingCustomMcpToken(backupScopedKey);
      return null;
    }
    activeCustomMcpTokenMutations.add(scopedKey);
    return result(previousOverride, previousPending);
  };
  return {
    write(token: string): CustomMcpTokenMutationResult | null {
      if (!current()) {
        logCustomMcpTokenMutationFailure('write', 'owner', 'owner_changed');
        return null;
      }
      try {
        readScopedCustomMcpToken(scopedKey);
      } catch {
        logCustomMcpTokenMutationFailure('write', 'snapshot', 'read_failed');
        return null;
      }
      const previousReadable = readCustomMcpToken(mcpId);
      const previousOverride = customMcpTokenReadOverrides.get(scopedKey);
      const trimmed = token.trim();
      customMcpTokenReadOverrides.set(scopedKey, { value: previousReadable, committedValue: trimmed, committed: false });
      const staged = stage({ binding: binding ?? null, action: 'write', token: trimmed }, previousOverride);
      if (!staged) {
        if (previousOverride) customMcpTokenReadOverrides.set(scopedKey, previousOverride);
        else customMcpTokenReadOverrides.delete(scopedKey);
      }
      return staged;
    },
    remove(): CustomMcpTokenMutationResult | null {
      if (!current()) {
        logCustomMcpTokenMutationFailure('remove', 'owner', 'owner_changed');
        return null;
      }
      try {
        readScopedCustomMcpToken(scopedKey);
      } catch {
        logCustomMcpTokenMutationFailure('remove', 'snapshot', 'read_failed');
        return null;
      }
      const previousOverride = customMcpTokenReadOverrides.get(scopedKey);
      customMcpTokenReadOverrides.set(scopedKey, { value: null, committedValue: null, committed: false });
      const staged = stage({ binding: binding ?? null, action: 'remove' }, previousOverride);
      if (!staged) {
        if (previousOverride) customMcpTokenReadOverrides.set(scopedKey, previousOverride);
        else customMcpTokenReadOverrides.delete(scopedKey);
        logCustomMcpTokenMutationFailure('remove', 'pending', 'write_failed');
      }
      return staged;
    },
  };
}

const ghostSecretStore = createGhostSecretStore({
  ...electronSecretIo,
  readStrict(key) {
    const physicalKey = resolveOwnerScopedSecretStorageKey(key);
    if (!physicalKey) return null;
    let encoded: string;
    try { encoded = fs.readFileSync(path.join(secretDir(), `${physicalKey}.enc`), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage is unavailable');
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  },
  saved(key) {
    const physicalKey = resolveOwnerScopedSecretStorageKey(key);
    if (!physicalKey) return false;
    try { fs.statSync(path.join(secretDir(), `${physicalKey}.enc`), { bigint: true }); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  },
}, log);
export const { legacyPluginAccountRecord, migrateInstalledGhostSecretAliases, readGhostSecret, readGhostSecretStrict, ghostSecretSaved, storeGhostSecret, readGhostSecretTailFromIo, readGhostSecretTail, removeGhostSecret, removeGhostSecrets, listGhostAccountReferenceKeys, assertGhostSecretsCanRelocate, migrateGhostSecrets } = ghostSecretStore;

export function readGhostOauthManifestForUninstall(instanceKey: string, storageKey: string): string | null {
  if (!storageKey.endsWith('-accounts')) throw new Error('Expected an OAuth account manifest');
  const active = resolveOwnerScopedSecretStorageKey(ghostSecretStorageKey(instanceKey, storageKey));
  if (!active || isAppSessionBoundaryPending()) throw new Error('Plugin OAuth owner unavailable');
  try {
    return readGhostSecretStrict(instanceKey, storageKey);
  } catch (error) {
    if (!(error instanceof Error) ||
        error.message !== 'Error while decrypting the ciphertext provided to safeStorage.decryptString.') throw error;
    const quarantine = resolveOwnerScopedSecretStorageKey(`${GHOST_QUARANTINED_OAUTH_PREFIX}${randomBytes(16).toString('hex')}`);
    if (!quarantine || isAppSessionBoundaryPending() ||
        resolveOwnerScopedSecretStorageKey(ghostSecretStorageKey(instanceKey, storageKey)) !== active) throw error;
    fs.renameSync(path.join(secretDir(), `${active}.enc`), path.join(secretDir(), `${quarantine}.enc`));
    log.warn('Quarantined an unreadable plugin OAuth manifest during uninstall');
    return null;
  }
}

function readOAuthBlobStrict(providerId: string, logicalKey: string): string | null {
  const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
  if (!scopedKey) throw new Error('provider secret owner is unavailable');
  let encoded: string;
  try {
    encoded = fs.readFileSync(path.join(secretDir(), `${scopedKey}.enc`), 'utf-8');
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    log.warn(
      { providerId, err: err instanceof Error ? err.message : String(err) },
      'read generic oauth blob snapshot failed',
    );
    throw new Error('existing OAuth credential is unreadable');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('provider credential encryption is unavailable');
  }
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  } catch (err) {
    log.warn(
      { providerId, err: err instanceof Error ? err.message : String(err) },
      'decrypt generic oauth blob snapshot failed',
    );
    throw new Error('existing OAuth credential is unreadable');
  }
}

export const readStoredGrokLogin = (providerId: string): string | null =>
  readOAuthBlobStrict(
    providerId,
    providerId === 'xai' ? providerSecretStorageKey('xai') : providerOAuthStorageKey(providerId),
  );

export const genericOAuthSecretIo = {
  read(providerId: string): string | null {
    try {
      return electronSecretIo.read(providerOAuthStorageKey(providerId));
    } catch (err) {
      log.warn(
        { providerId, err: err instanceof Error ? err.message : String(err) },
        'read generic oauth blob failed',
      );
      return null;
    }
  },
  readStrict: (providerId: string): string | null =>
    readOAuthBlobStrict(providerId, providerOAuthStorageKey(providerId)),
  write(providerId: string, value: string): boolean {
    try {
      return electronSecretIo.write(providerOAuthStorageKey(providerId), value);
    } catch (err) {
      log.warn(
        { providerId, err: err instanceof Error ? err.message : String(err) },
        'write generic oauth blob failed',
      );
      return false;
    }
  },
  remove(providerId: string): boolean {
    try {
      const result = electronSecretIo.remove(providerOAuthStorageKey(providerId));
      if (!result.success) {
        log.warn(
          { providerId, error: result.error ?? 'remove_failed' },
          'remove generic oauth blob failed',
        );
      }
      return result.success;
    } catch (err) {
      log.warn(
        { providerId, err: err instanceof Error ? err.message : String(err) },
        'remove generic oauth blob failed',
      );
      return false;
    }
  },
};

export const byokSnapshotSecretIo = {
  read(key: string): string | null {
    if (!/^byok_cache_[a-f0-9]{64}$/.test(key)) return null;
    return electronSecretIo.read(key);
  },
  write(key: string, value: string): boolean {
    if (!/^byok_cache_[a-f0-9]{64}$/.test(key)) return false;
    return electronSecretIo.write(key, value);
  },
};

export const botEnvironmentSecretIo = createCompanionSecretIo({
  dir: secretDir,
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  cipher: { encrypt: value => safeStorage.encryptString(value), decrypt: value => safeStorage.decryptString(value) },
});
export const cloudMcpCredentialStore = {
  has(id: string): boolean {
    if (!electronSecretIo.isAvailable() || !getActiveAppSession().dataOwnerId) throw new Error('MCP_CREDENTIAL_STORAGE_UNAVAILABLE');
    return electronSecretIo.read(customMcpSecretStorageKey(id)) !== null;
  },
  set(id: string, value: string): void {
    if (!value.trim() || value.length > 8192 || !electronSecretIo.write(customMcpSecretStorageKey(id), value.trim())) throw new Error('MCP_CREDENTIAL_WRITE_FAILED');
  },
  remove(id: string): void {
    if (!electronSecretIo.remove(customMcpSecretStorageKey(id)).success) throw new Error('MCP_CREDENTIAL_REMOVE_FAILED');
  },
};
