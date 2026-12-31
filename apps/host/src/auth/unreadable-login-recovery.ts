import fs from 'node:fs';
import path from 'node:path';
import { AuthApiError, parseAuthSessionRecord, type AuthRegion } from '@cindy/auth-client';
import { loggedOutAccountKeySet } from '../../../desktop/src/main/authAccountLogoutPolicy.ts';
import {
  emptyAuthAccountVault,
  listSavedAccountsFromVault,
  readAuthAccountVaultFromStore,
  type AuthVaultStore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import {
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';
import type { AuthAccountVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { UndecryptableCredentialError } from '../../../desktop/src/main/authSafeStorageHealth.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.ts';
import { SafeStorageUnavailableError } from '../credentials/store.mjs';

export type DetailedStoreRead =
  | { readonly status: 'ok'; readonly value: string; readonly rawCiphertext?: string }
  | { readonly status: 'absent' }
  | { readonly status: 'io-error'; readonly error: unknown }
  | { readonly status: 'decrypt-failed'; readonly ciphertext: string; readonly error: unknown };

export interface RecoverableAuthStore extends AuthVaultStore {
  probe?(): { readonly ok: boolean };
  readDetailed?(key: string): DetailedStoreRead;
  setSigningInAgain?(active: boolean): void;
  writeRawBackup?(key: string, rawCiphertext: string): string;
  removeRawBackup?(backupPath: string): void;
  pruneRawBackups?(key: string, keepPath?: string | null): void;
  restoreRawCiphertext?(key: string, rawCiphertext: string): void;
}

export type RecoveryLogger = (
  level: 'info' | 'warn',
  message: string,
  fields?: Record<string, string | number | boolean>,
) => void;

const RECOVERABLE_AUTH_KEYS = [
  AUTH_SESSION_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
] as const;

const FIXED_CODE_RE = /^[A-Z0-9_]{2,64}$/;

function safeErrorCode(error: unknown, fallback = 'CREDENTIAL_STORE_UNAVAILABLE'): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  return typeof code === 'string' && FIXED_CODE_RE.test(code) ? code : fallback;
}

function logSanitized(log: RecoveryLogger | undefined, stage: string, key: string, code: string): void {
  log?.('warn', 'host unreadable login recovery', { key, stage, code });
}

export class HostUnreadableSignInError extends UndecryptableCredentialError {
  readonly hasMultipleAccounts: boolean;

  constructor(options: { hasMultipleAccounts?: boolean } = {}) {
    super('Saved account credentials cannot be decrypted with the active encryption key');
    this.name = 'HostUnreadableSignInError';
    this.hasMultipleAccounts = options.hasMultipleAccounts === true;
  }
}

function tryReadValidVault(vaultRaw: string | null, tombstonesRaw: string | null): AuthAccountVault | null {
  try {
    return readAuthAccountVaultFromStore({
      read: key => (key === AUTH_ACCOUNT_VAULT_KEY ? vaultRaw : key === AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY ? tombstonesRaw : null),
    });
  } catch {
    return null;
  }
}

export function detectMultipleSavedAccounts(userDataDir?: string, store?: RecoverableAuthStore): boolean {
  if (store?.readDetailed) {
    const vaultRead = store.readDetailed(AUTH_ACCOUNT_VAULT_KEY);
    const tombstonesRead = store.readDetailed(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
    const tombstonesValid = tombstonesRead.status === 'absent'
      || (tombstonesRead.status === 'ok' && isValidLogoutTombstonesJson(tombstonesRead.value));
    if (vaultRead.status === 'ok' && tombstonesValid) {
      const vault = tryReadValidVault(vaultRead.value, tombstonesRead.status === 'ok' ? tombstonesRead.value : null);
      if (vault) return listSavedAccountsFromVault(vault, null, false).accounts.length >= 2;
    }
  }
  if (!userDataDir) return false;
  const localOwnerStorageKey = dataOwnerStorageKey(LOCAL_PROFILE_DATA_OWNER_ID);
  try {
    let cloudOwners = 0;
    for (const entry of fs.readdirSync(path.join(userDataDir, 'owners'), { withFileTypes: true })) {
      if (
        !entry.isDirectory()
        || entry.name.startsWith('.')
        || entry.name === LOCAL_PROFILE_DATA_OWNER_ID
        || entry.name === localOwnerStorageKey
      ) continue;
      if (++cloudOwners >= 2) return true;
    }
  } catch {
  }
  return false;
}

export function inspectAdoptedSession(
  store: RecoverableAuthStore,
  userDataDir?: string,
  log?: RecoveryLogger,
): { authenticated: boolean; realm: AuthRegion | null } {
  if (!store.readDetailed || !store.probe) {
    const record = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
    return record ? { authenticated: true, realm: record.realm } : { authenticated: false, realm: null };
  }
  const read = store.readDetailed(AUTH_SESSION_KEY);
  if (read.status === 'absent') return { authenticated: false, realm: null };
  if (read.status === 'io-error') {
    logSanitized(log, 'startup-read', AUTH_SESSION_KEY, safeErrorCode(read.error));
    throw new SafeStorageUnavailableError('Saved sign-in could not be read');
  }
  if (read.status === 'ok') {
    const record = parseAuthSessionRecord(read.value);
    if (record) return { authenticated: true, realm: record.realm };
  }
  if (!store.probe().ok) {
    logSanitized(log, 'startup-probe', AUTH_SESSION_KEY, 'CREDENTIAL_STORE_UNAVAILABLE');
    throw new SafeStorageUnavailableError('Credential store is temporarily unavailable');
  }
  logSanitized(log, read.status === 'ok' ? 'startup-parse' : 'startup-decrypt', AUTH_SESSION_KEY, 'CREDENTIAL_STORE_UNDECRYPTABLE');
  throw new HostUnreadableSignInError({ hasMultipleAccounts: detectMultipleSavedAccounts(userDataDir, store) });
}

function isValidLogoutTombstonesJson(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; accountKeys?: unknown } | null;
    return Boolean(parsed && parsed.version === 1 && Array.isArray(parsed.accountKeys));
  } catch {
    return false;
  }
}

type SavedRecordState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'plain'; readonly value: string }
  | { readonly kind: 'raw'; readonly rawCiphertext: string; readonly plain?: string };

function readRecordCompat(store: RecoverableAuthStore, key: string): DetailedStoreRead {
  if (store.readDetailed) return store.readDetailed(key);
  const value = store.read(key);
  return value === null ? { status: 'absent' } : { status: 'ok', value };
}

function captureState(read: DetailedStoreRead): SavedRecordState {
  if (read.status === 'decrypt-failed') return { kind: 'raw', rawCiphertext: read.ciphertext };
  if (read.status === 'ok') {
    return read.rawCiphertext !== undefined
      ? { kind: 'raw', rawCiphertext: read.rawCiphertext, plain: read.value }
      : { kind: 'plain', value: read.value };
  }
  return { kind: 'absent' };
}

function rawCiphertextOf(read: DetailedStoreRead): string | undefined {
  if (read.status === 'decrypt-failed') return read.ciphertext;
  return read.status === 'ok' ? read.rawCiphertext : undefined;
}

function restoreState(store: RecoverableAuthStore, key: string, state: SavedRecordState): void {
  if (state.kind === 'absent') store.remove(key);
  else if (state.kind === 'raw' && store.restoreRawCiphertext) store.restoreRawCiphertext(key, state.rawCiphertext);
  else if (state.kind === 'raw' && state.plain !== undefined) store.write(key, state.plain);
  else if (state.kind === 'plain') store.write(key, state.value);
}

export interface ExplicitLoginRecoveryHandle {
  readonly baseVault: AuthAccountVault;
  readonly recovered: boolean;
  readonly tombstonesUnreadable: boolean;
  replaceVaultAndTombstones(nextVault: AuthAccountVault): void;
  finalizeSuccess(): void;
  rollback(): void;
}

export function prepareExplicitLoginRecovery(
  store: RecoverableAuthStore,
  log?: RecoveryLogger,
): ExplicitLoginRecoveryHandle {
  const sessionRead = readRecordCompat(store, AUTH_SESSION_KEY);
  const vaultRead = readRecordCompat(store, AUTH_ACCOUNT_VAULT_KEY);
  const tombstonesRead = readRecordCompat(store, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);

  for (const [key, read] of [
    [AUTH_SESSION_KEY, sessionRead],
    [AUTH_ACCOUNT_VAULT_KEY, vaultRead],
    [AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, tombstonesRead],
  ] as const) {
    if (read.status === 'io-error') {
      logSanitized(log, 'relogin-read', key, safeErrorCode(read.error));
      throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Saved account credentials could not be read safely');
    }
  }

  const sessionUnreadable = sessionRead.status === 'decrypt-failed'
    || (sessionRead.status === 'ok' && parseAuthSessionRecord(sessionRead.value) === null);
  const tombstonesUnreadable = tombstonesRead.status === 'decrypt-failed'
    || (tombstonesRead.status === 'ok' && !isValidLogoutTombstonesJson(tombstonesRead.value));
  const parsedVault = !tombstonesUnreadable && vaultRead.status !== 'decrypt-failed'
    ? tryReadValidVault(
      vaultRead.status === 'ok' ? vaultRead.value : null,
      tombstonesRead.status === 'ok' ? tombstonesRead.value : null,
    )
    : null;
  const vaultUnreadable = vaultRead.status === 'decrypt-failed'
    || (vaultRead.status === 'ok' && !tombstonesUnreadable && parsedVault === null);

  const needsRecovery = sessionUnreadable || vaultUnreadable || tombstonesUnreadable;
  if (needsRecovery && store.probe && !store.probe().ok) {
    const key = sessionUnreadable ? AUTH_SESSION_KEY : tombstonesUnreadable ? AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY : AUTH_ACCOUNT_VAULT_KEY;
    logSanitized(log, 'relogin-probe', key, 'CREDENTIAL_STORE_UNAVAILABLE');
    throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Credential store is temporarily unavailable');
  }

  const baseVault = vaultUnreadable
    ? (tombstonesUnreadable
      ? emptyAuthAccountVault()
      : (tryReadValidVault(null, tombstonesRead.status === 'ok' ? tombstonesRead.value : null) ?? emptyAuthAccountVault()))
    : (tombstonesUnreadable || !parsedVault ? emptyAuthAccountVault() : parsedVault);
  const prevSession = captureState(sessionRead);
  const prevVault = captureState(vaultRead);
  const prevTombstones = captureState(tombstonesRead);

  const createdBackups: Array<{ key: string; backupPath: string }> = [];
  if (store.writeRawBackup) {
    const targets: Array<[string, DetailedStoreRead, boolean]> = [
      [AUTH_SESSION_KEY, sessionRead, sessionUnreadable],
      [AUTH_ACCOUNT_VAULT_KEY, vaultRead, vaultUnreadable || (tombstonesUnreadable && vaultRead.status === 'ok')],
      [AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, tombstonesRead, tombstonesUnreadable],
    ];
    let currentBackupKey: string = AUTH_SESSION_KEY;
    try {
      for (const [key, read, shouldBackup] of targets) {
        const raw = shouldBackup ? rawCiphertextOf(read) : undefined;
        if (raw === undefined) continue;
        currentBackupKey = key;
        createdBackups.push({ key, backupPath: store.writeRawBackup(key, raw) });
        logSanitized(log, 'backup-old-record', key, 'CREDENTIAL_STORE_UNDECRYPTABLE');
      }
    } catch (error) {
      for (const item of createdBackups) {
        try { store.removeRawBackup?.(item.backupPath); } catch { }
      }
      logSanitized(log, 'backup-failed', currentBackupKey, safeErrorCode(error));
      throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'Could not back up unreadable credentials');
    }
  }

  store.setSigningInAgain?.(true);
  return {
    baseVault,
    recovered: needsRecovery,
    tombstonesUnreadable,
    replaceVaultAndTombstones(nextVault) {
      const loggedOutKeys = [...loggedOutAccountKeySet(nextVault)];
      if (loggedOutKeys.length > 0) {
        store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, JSON.stringify({ version: 1, accountKeys: loggedOutKeys }));
      } else if (prevTombstones.kind !== 'absent') {
        store.remove(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY);
      }
      store.write(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify({ ...nextVault, version: 1 }));
    },
    finalizeSuccess() {
      for (const item of createdBackups) {
        try { store.pruneRawBackups?.(item.key, item.backupPath); } catch { }
      }
    },
    rollback() {
      const restored = new Set<string>();
      for (const [key, state] of [
        [AUTH_SESSION_KEY, prevSession],
        [AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, prevTombstones],
        [AUTH_ACCOUNT_VAULT_KEY, prevVault],
      ] as const) {
        try {
          restoreState(store, key, state);
          restored.add(key);
        } catch {
        }
      }
      for (const item of createdBackups) {
        if (!restored.has(item.key)) continue;
        try { store.removeRawBackup?.(item.backupPath); } catch { }
      }
      store.setSigningInAgain?.(false);
    },
  };
}

export function clearUnreadableLoginBackups(
  store: Pick<RecoverableAuthStore, 'pruneRawBackups'> | null | undefined,
  log?: RecoveryLogger,
): void {
  if (!store?.pruneRawBackups) return;
  for (const key of RECOVERABLE_AUTH_KEYS) {
    try {
      store.pruneRawBackups(key, null);
    } catch (error) {
      logSanitized(log, 'clear-backups', key, safeErrorCode(error));
    }
  }
}
