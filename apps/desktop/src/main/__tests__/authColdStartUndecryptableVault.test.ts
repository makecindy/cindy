import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountVaultKey,
  AuthApiError,
  parseAuthSessionRecord,
  passportVaultKey,
  serializeAuthSessionRecord,
} from '@cindy/auth-client';
import { loggedOutAccountKeySet } from '../authAccountLogoutPolicy';
import {
  ACCOUNT_DELETION_RECEIPT_KEY,
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
  LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
  LEGACY_REFRESH_TOKEN_KEY,
  LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
  PERSISTED_AUTH_CREDENTIAL_KEYS,
} from '../authCredentialKeys';
import { createCredentialStoreHealth } from '../authCredentialStoreHealth';
import { AuthRefreshBackoff } from '../authRefreshBackoff';
import { AUTH_ACCOUNT_VAULT_VERSION } from '../authRefreshCommit';
import {
  evaluateColdStartCredentialReadFailure,
  evaluateExplicitLoginVaultRecovery,
  isUndecryptableCredentialError,
  probeSafeStorageRoundTrip,
  readAtomicSafeRecord,
  UndecryptableCredentialError,
} from '../authSafeStorageHealth';
import {
  awaitWithStartupTimeout,
  ColdStartAuthFallbackRegistry,
  commitColdStartRefreshIfCurrent,
  resolveColdStartTimeoutRecovery,
} from '../authStartupGate';
import { linuxCredentialFailureFields } from '../linuxPasswordStore.js';
import { buildSafeStorageIssueMeta } from '../safeStorageIssueLog';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import { loginPreparingErrorState, parseDesktopAccountKey } from '../../shared/authIpc';

const source = ts.createSourceFile(
  'authManager.ts',
  fs.readFileSync(new URL('../authManager.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

const extractedFunctions = new Set([
  'noteCredentialBackendOperational',
  'isCredentialEncryptionAvailable',
  'probeCredentialEncryptionBackend',
  'needsCredentialProcessRecovery',
  'logSafeStorageIssueOnce',
  'readSafe',
  'hasPotentiallyPersistedAuthCredentials',
  'isPersistedSecretAbsent',
  'writeSafe',
  'readAtomicSafeDetailed',
  'readAtomicSafe',
  'readAtomicSafeCiphertext',
  'writeAtomicSafeCiphertext',
  'isAtomicPersistedSecretAbsent',
  'atomicPersistedSecretPresence',
  'logUnreadableEncryptedRecord',
  'writeAtomicSafe',
  'removeAtomicSafeOrThrow',
  'removeSafe',
  'emptyAuthAccountVault',
  'readAuthAccountLogoutTombstones',
  'writeAuthAccountLogoutTombstones',
  'accountVaultKey',
  'passportVaultKey',
  'isStoredAccountMetadata',
  'readAuthAccountVault',
  'writeAuthAccountVault',
  'writeAuthAccountVaultOrThrow',
  'authAccountVaultLockPath',
  'accountVaultLockError',
  'transactAuthAccountVault',
  'readPersistedAuthSession',
  'reconcileDesktopActiveAuthSession',
  'writePersistedAuthSession',
  'writePersistedAuthSessionOrThrow',
  'mirrorLegacyResourceRefreshToken',
  'finishColdStartSignedOut',
  'isRecoveringSavedSession',
  'clearColdStartNetworkWatch',
  'ensureColdStartNetworkWatch',
  'nudgeColdStartNetworkRecovery',
  'startColdStartRecoveryTask',
  'waitForColdStartRetry',
  'stopColdStartRecovery',
  'initialize',
  'runColdStartCredentialReconcileFlow',
  'runLoginAction',
]);

const extractedVars = new Set(['AUTH_ACCOUNT_LOGOUT_TOMBSTONES_VERSION']);

const extractedCode = source.statements
  .filter(
    (node) =>
      (ts.isFunctionDeclaration(node) && extractedFunctions.has(node.name?.text ?? '')) ||
      (ts.isVariableStatement(node) &&
        node.declarationList.declarations.some((d) => extractedVars.has(d.name.getText(source)))),
  )
  .map((node) => node.getText(source).replace(/^export /, ''))
  .join('\n');

const compiled = ts.transpileModule(
  `
let authStateEpoch = 0;
let loginFlowEpoch = 0;
let loginLeave;
let loginPreviewRevision = 0;
let accessToken = null;
let currentUser = null;
let activeAuthRealm = 'global';
let pendingAuthRealm = null;
let loginFlowState = null;
let providerConfig = null;
let passiveLocalSignOut = false;
let foreignDeviceLocalSignOut = false;
let coldStartAuthInFlight = null;
let localSessionBlock, coldStartRecoveryActive = false;
let coldStartGateTimedOut = false;
let coldStartRefreshAccepted = false;
let coldStartRecoveryStopped = false;
let coldStartRetryState = null;
let coldStartRetryWait = null;
let stopColdStartNetworkWatch = null;
let enterpriseGuestSignIn = null;
let cloudDesktopTestEnrollment = null;
let authRefreshOverride = null;
const delegatedHostAuth = { state: null };
const settledLoginCommitCount = 0;
const AUTH_REGION = 'global';
const COLD_START_AUTH_GATE_TIMEOUT_MS = 20_000;
const COLD_START_CREDENTIAL_RECOVERY_KEY = '__reconcile__';
const AUTH_ACCOUNT_VAULT_LOCK_FILE = 'auth-account-vault.lock';
const safeStorageIssueLogged = new Set();
let credentialEncryptionUnavailable = false;
let credentialBackendProbeFailed = false;
let credentialEncryptionFailureLogged = false;
const credentialStoreHealth = createCredentialStoreHealth();
const coldStartTimeoutFallbacks = new ColdStartAuthFallbackRegistry();
const sealedLoginFlowCommitDepths = new Set();
const ownerChangeShellGate = { isPending: () => false };
let signedOutBoundaryStable = false;

const SAFE_STORAGE_DIR = () => path.join(userDataDir, 'safe-storage');
const assertNotClientModeLocalAuthWrite = () => {};
const assertLifecycleWriteCurrent = () => {};
const commitLifecycleMutation = async (mutate, persist) => {
  const result = await mutate();
  persist();
  return result;
};
const invalidateAccountDeletionReceiptPresenceCache = () => {};
const getActiveAppSession = () => ({ mode: accessToken ? 'signed-in' : 'signed-out', dataOwnerId: currentUser?.id ?? null });
const isOwnerChangeShellPending = () => false;
const getInstanceConfig = () => null;
const startCloudGuestReconnect = () => {};
const readReloginFlag = () => null;
const clearReloginFlag = () => {};
const removeSafeIfUnchanged = () => 'changed';
const commitActiveAppSession = () => {};
const commitVolatileAppSession = () => {};
const assertLoginFlowCurrent = (epoch) => {
  if (epoch !== loginFlowEpoch) {
    throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'superseded');
  }
};
const snapshotAuthState = () => ({
  isAuthenticated: Boolean(accessToken),
  user: currentUser,
  credentialStoreUnavailable: credentialStoreHealth.unavailable,
  recoveringSession: !accessToken && isRecoveringSavedSession(),
});
const snapshotLoggedOutAuthState = (ownerBoundaryPending = false) => ({
  isAuthenticated: false,
  user: null,
  credentialStoreUnavailable: credentialStoreHealth.unavailable,
  recoveringSession: !ownerBoundaryPending && isRecoveringSavedSession(),
});
const recoverAccountFreeOwnerAtStartup = async (_mode, _reason, unavailable, options = {}) => {
  if (unavailable) credentialStoreHealth.noteStartupFailure();
  if (!signedOutBoundaryStable) {
    signedOutBoundaryStable = true;
    const epochBefore = authStateEpoch;
    authStateEpoch += 1;
    if (options.coldStartTimeoutRecovery) {
      coldStartTimeoutFallbacks.record(epochBefore, authStateEpoch);
    }
    loginFlowEpoch += 1;
  }
};
const runColdStartRefreshFlow = async (refreshToken, realm) => {
  const vault = readAuthAccountVault();
  const latest = readPersistedAuthSession();
  onRefreshFlow(refreshToken, realm, { vault, latest });
  accessToken = 'test-access-' + refreshToken;
  currentUser = { id: 'restored-user' };
  return snapshotAuthState();
};
const getLoginState = async () => ({
  success: false,
  code: 'CREDENTIAL_STORE_UNAVAILABLE',
  state: { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
});
const loadLoginProviders = async () => {
  onLoadLoginProviders();
  const state = { step: 'identifier', providers: { region: 'global' } };
  loginFlowState = state;
  return state;
};
const createAuthClient = () => ({});
const mapLoginProvidersLoadFailure = (err) => ({
  success: false,
  code: err instanceof AuthApiError ? err.code : 'AUTH_REQUEST_FAILED',
  state: { step: 'error', code: err instanceof AuthApiError ? err.code : 'AUTH_REQUEST_FAILED' },
});
const isClientAuthApiError = () => false;
const formatLoginError = (err) => ({
  code: err instanceof AuthApiError ? err.code : 'AUTH_REQUEST_FAILED',
  retryAt: undefined,
});

${extractedCode}

return {
  initialize,
  reconcileDesktopActiveAuthSession,
  transactAuthAccountVault,
  writePersistedAuthSessionOrThrow,
  readAuthAccountVault,
  readPersistedAuthSession,
  needsCredentialProcessRecovery,
  reset: () => runLoginAction({ type: 'reset' }),
  state: snapshotAuthState,
  credentialStoreHealth,
  isNetworkWatchActive: () => stopColdStartNetworkWatch !== null,
  resetSessionState: () => {
    accessToken = null;
    currentUser = null;
    coldStartAuthInFlight = null;
    coldStartRecoveryActive = false;
    coldStartGateTimedOut = false;
    coldStartRecoveryStopped = false;
    coldStartRetryState = null;
    credentialStoreHealth.reset();
    signedOutBoundaryStable = false;
  },
};
`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function makeKeyedSafeStorage(initialKey: string) {
  let activeKey = initialKey;
  let available = true;
  let encryptFails = false;
  return {
    setKey(next: string) {
      activeKey = next;
    },
    setAvailable(next: boolean) {
      available = next;
    },
    setEncryptFails(next: boolean) {
      encryptFails = next;
    },
    encryptWithKey(key: string, plainText: string): string {
      return Buffer.from(`${key}:${plainText}`, 'utf8').toString('base64');
    },
    safeStorage: {
      isEncryptionAvailable: () => available,
      encryptString: (plainText: string) => {
        if (encryptFails) {
          throw new Error('Error while encrypting the text provided to safeStorage.encryptString.');
        }
        return Buffer.from(`${activeKey}:${plainText}`, 'utf8');
      },
      decryptString: (cipher: Buffer) => {
        const decoded = cipher.toString('utf8');
        if (!decoded.startsWith(`${activeKey}:`)) {
          throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
        }
        return decoded.slice(activeKey.length + 1);
      },
    },
  };
}

function makeAccountMetadata(id: string) {
  return {
    membershipId: id,
    passportId: `passport-${id}`,
    displayName: `User ${id}`,
    email: `${id}@example.invalid`,
    avatarUrl: null,
    kind: 'personal' as const,
    role: 'owner' as const,
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
  };
}

function makeVaultJson(id: string, refreshToken: string): string {
  const key = accountVaultKey('global', id);
  return JSON.stringify({
    version: 1,
    activeAccountKey: key,
    resources: {
      [key]: {
        realm: 'global',
        refreshToken,
        metadata: makeAccountMetadata(id),
        lastUsedAt: 1_700_000_000_000,
      },
    },
    passports: {},
  });
}

describe('cold-start undecryptable vault end-to-end recovery', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupHarness(
    options: {
      initialKey?: string;
      passive?: boolean;
      injectReadError?: (target: string) => Error | null;
      injectWriteError?: (target: string) => Error | null;
    } = {},
  ) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cold-start-vault-'));
    tempDirs.push(userDataDir);
    const safeStorageDir = path.join(userDataDir, 'safe-storage');
    fs.mkdirSync(safeStorageDir, { recursive: true });
    const crypto = makeKeyedSafeStorage(options.initialKey ?? 'new-dpapi-key');
    let networkChangeListener: (() => void) | null = null;
    const onRefreshFlow = vi.fn();
    const onLoadLoginProviders = vi.fn();
    const notifyRenderer = vi.fn();
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const fsWrapper = {
      ...fs,
      readFileSync: ((target: fs.PathOrFileDescriptor, encoding?: unknown) => {
        const injected = typeof target === 'string' ? options.injectReadError?.(target) : null;
        if (injected) {
          throw injected;
        }
        return fs.readFileSync(target, encoding as BufferEncoding);
      }) as typeof fs.readFileSync,
    };
    const atomicWriteWrapper: typeof atomicWriteFileSync = (filePath, contents, opts) => {
      const injected = options.injectWriteError?.(filePath);
      if (injected) throw injected;
      atomicWriteFileSync(filePath, contents, opts);
    };

    const deps: Record<string, unknown> = {
      fs: fsWrapper,
      path,
      userDataDir,
      isPassiveSharedUserDataInstance: () => options.passive === true,
      process: { platform: 'win32', argv: [], env: {}, versions: { electron: 'test' } },
      app: { isReady: () => true, getPath: () => userDataDir, getVersion: () => '1.0.0' },
      powerMonitor: { getSystemIdleState: () => 'active' },
      safeStorage: crypto.safeStorage,
      AuthApiError,
      AuthRefreshBackoff,
      AUTH_ACCOUNT_VAULT_KEY,
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      AUTH_SESSION_KEY,
      ACCOUNT_DELETION_RECEIPT_KEY,
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
      LEGACY_REFRESH_TOKEN_KEY,
      PERSISTED_AUTH_CREDENTIAL_KEYS,
      AUTH_ACCOUNT_VAULT_VERSION,
      accountVaultKey,
      passportVaultKey,
      parseDesktopAccountKey,
      parseAuthSessionRecord,
      serializeAuthSessionRecord,
      loggedOutAccountKeySet,
      createCredentialStoreHealth,
      evaluateColdStartCredentialReadFailure,
      evaluateExplicitLoginVaultRecovery,
      isUndecryptableCredentialError,
      UndecryptableCredentialError,
      probeSafeStorageRoundTrip,
      readAtomicSafeRecord,
      linuxCredentialFailureFields,
      buildSafeStorageIssueMeta,
      atomicWriteFileSync: atomicWriteWrapper,
      readAtomicFileSync,
      awaitWithStartupTimeout,
      resolveColdStartTimeoutRecovery,
      ColdStartAuthFallbackRegistry,
      commitColdStartRefreshIfCurrent,
      loginPreparingErrorState,
      withCrossProcessLock: async (
        _lockPath: string,
        _opts: unknown,
        fn: (status: { held: true }) => Promise<unknown>,
      ) => fn({ held: true }),
      watchNetworkChanges: vi.fn((cb: () => void) => {
        networkChangeListener = cb;
        return () => {
          networkChangeListener = null;
        };
      }),
      notifyRenderer,
      onRefreshFlow,
      onLoadLoginProviders,
      log,
    };

    const harness = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    return {
      ...harness,
      userDataDir,
      safeStorageDir,
      crypto,
      log,
      notifyRenderer,
      onRefreshFlow,
      onLoadLoginProviders,
      triggerNetworkChange: () => networkChangeListener?.(),
      writeEncryptedFile: (key: string, plaintext: string, encryptKey: string, suffix = '') => {
        const filepath = path.join(safeStorageDir, `${key}.enc${suffix}`);
        fs.writeFileSync(filepath, crypto.encryptWithKey(encryptKey, plaintext), 'utf8');
        return filepath;
      },
    };
  }

  it('exits cold start to login immediately on DPAPI key mismatch, avoids reset loops, and recovers cleanly on explicit login', async () => {
    const h = setupHarness({ initialKey: 'new-dpapi-key' });
    const vaultPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('old-user', 'test-only-old-refresh'),
      'old-dpapi-key',
    );
    const vaultBakPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('old-user', 'test-only-old-refresh-bak'),
      'old-dpapi-key',
      '.bak',
    );
    const sessionPath = h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-old-refresh'),
      'old-dpapi-key',
    );
    const tombstonesPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [accountVaultKey('global', 'signed-out-user')] }),
      'old-dpapi-key',
    );

    const oldVaultCipher = fs.readFileSync(vaultPath, 'utf8');
    const oldSessionCipher = fs.readFileSync(sessionPath, 'utf8');

    const coldStartState = await h.initialize();
    expect(coldStartState).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(h.isNetworkWatchActive()).toBe(false);
    expect(h.needsCredentialProcessRecovery()).toBe(false);
    expect(h.onRefreshFlow).not.toHaveBeenCalled();
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(oldVaultCipher);
    expect(fs.readFileSync(sessionPath, 'utf8')).toBe(oldSessionCipher);
    expect(fs.existsSync(vaultBakPath)).toBe(true);

    const retryResult = await h.reset();
    expect(retryResult).toEqual({
      success: true,
      state: { step: 'identifier', providers: { region: 'global' } },
    });
    expect(h.onLoadLoginProviders).toHaveBeenCalledTimes(1);

    await h.transactAuthAccountVault(
      (vault: {
        activeAccountKey: string | null;
        resources: Record<string, unknown>;
      }) => {
        const key = accountVaultKey('global', 'new-user');
        vault.activeAccountKey = key;
        vault.resources[key] = {
          realm: 'global',
          refreshToken: 'test-only-new-refresh',
          metadata: makeAccountMetadata('new-user'),
          lastUsedAt: 1_700_000_001_000,
        };
      },
      () => {
        h.writePersistedAuthSessionOrThrow('test-only-new-refresh', 'global');
      },
      { recoverInvalidForExplicitLogin: true },
    );

    expect(fs.existsSync(tombstonesPath)).toBe(false);
    expect(fs.existsSync(vaultBakPath)).toBe(false);

    h.resetSessionState();
    const restartedState = await h.initialize();
    expect(restartedState).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(h.onRefreshFlow).toHaveBeenCalledWith(
      'test-only-new-refresh',
      'global',
      expect.objectContaining({
        latest: { version: 1, realm: 'global', refreshToken: 'test-only-new-refresh' },
      }),
    );
  });

  it('clears credentialStoreUnavailable on retry once backend recovers even when old vault stays undecryptable', async () => {
    const h = setupHarness({ initialKey: 'new-dpapi-key' });
    const vaultPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('old-user', 'test-only-old-refresh'),
      'old-dpapi-key',
    );
    const oldVaultCipher = fs.readFileSync(vaultPath, 'utf8');
    h.crypto.setEncryptFails(true);

    const first = await h.initialize();
    expect(first).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: true,
    });
    expect(h.credentialStoreHealth.unavailable).toBe(true);
    expect(h.needsCredentialProcessRecovery()).toBe(true);

    h.crypto.setEncryptFails(false);
    h.notifyRenderer.mockClear();
    const retry = await h.reset();
    expect(retry).toEqual({
      success: true,
      state: { step: 'identifier', providers: { region: 'global' } },
    });
    expect(h.credentialStoreHealth.unavailable).toBe(false);
    expect(h.needsCredentialProcessRecovery()).toBe(false);
    expect(h.notifyRenderer).toHaveBeenCalled();
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(oldVaultCipher);
  });

  it('preserves credentials and surfaces credentialStoreUnavailable when decrypt fails and backend probe fails (probeOk === false)', async () => {
    const h = setupHarness({ initialKey: 'locked-keychain-key' });
    const vaultPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-saved-refresh'),
      'original-keychain-key',
    );
    const oldVaultCipher = fs.readFileSync(vaultPath, 'utf8');
    h.crypto.setEncryptFails(true);

    const state = await h.initialize();
    expect(state).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: true,
    });
    expect(h.needsCredentialProcessRecovery()).toBe(true);
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(oldVaultCipher);
    expect(h.onRefreshFlow).not.toHaveBeenCalled();
  });

  it('preserves credentials and surfaces credentialStoreUnavailable when safeStorage backend is unavailable', async () => {
    const h = setupHarness({ initialKey: 'dpapi-key' });
    const vaultPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-saved-refresh'),
      'dpapi-key',
    );
    const oldVaultCipher = fs.readFileSync(vaultPath, 'utf8');
    h.crypto.setAvailable(false);

    const state = await h.initialize();
    expect(state).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: true,
    });
    expect(h.needsCredentialProcessRecovery()).toBe(true);
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(oldVaultCipher);
  });

  it('keeps retrying and recovers automatically on transient io-error without clearing credentials', async () => {
    let ioError: Error | null = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    const h = setupHarness({
      initialKey: 'dpapi-key',
      injectReadError: (target) => (target.includes(AUTH_ACCOUNT_VAULT_KEY) ? ioError : null),
    });
    const vaultPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-saved-refresh'),
      'dpapi-key',
    );
    h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-saved-refresh'),
      'dpapi-key',
    );
    const oldVaultCipher = fs.readFileSync(vaultPath, 'utf8');

    const startup = h.initialize();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(startup).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: true,
      credentialStoreUnavailable: false,
    });
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(oldVaultCipher);

    ioError = null;
    h.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(h.state()).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(h.onRefreshFlow).toHaveBeenCalledWith(
      'test-only-saved-refresh',
      'global',
      expect.objectContaining({
        latest: { version: 1, realm: 'global', refreshToken: 'test-only-saved-refresh' },
      }),
    );
  });

  it('repairs corrupt primary vault and tombstones from valid backups so downstream reads and rotations succeed', async () => {
    const h = setupHarness({ initialKey: 'dpapi-key' });
    const loggedOutKey = accountVaultKey('global', 'logged-out-user');
    const activeKey = accountVaultKey('global', 'saved-user');
    const vaultBakPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-valid-backup'),
      'dpapi-key',
      '.bak',
    );
    h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-corrupt-primary'),
      'broken-key',
    );
    const tombstonesBakPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [loggedOutKey] }),
      'dpapi-key',
      '.bak',
    );
    h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [] }),
      'broken-key',
    );

    const state = await h.initialize();
    expect(state).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(h.onRefreshFlow).toHaveBeenCalledWith(
      'test-only-valid-backup',
      'global',
      expect.objectContaining({
        vault: expect.objectContaining({
          activeAccountKey: activeKey,
          loggedOutAccountKeys: [loggedOutKey],
        }),
      }),
    );
    expect(fs.existsSync(vaultBakPath)).toBe(false);
    expect(fs.existsSync(tombstonesBakPath)).toBe(false);

    const rereadVault = h.readAuthAccountVault();
    expect(rereadVault.resources[activeKey]?.refreshToken).toBe('test-only-valid-backup');
    expect(rereadVault.loggedOutAccountKeys).toEqual([loggedOutKey]);

    await h.transactAuthAccountVault((vault: { resources: Record<string, { refreshToken: string }> }) => {
      vault.resources[activeKey].refreshToken = 'test-only-rotated-after-repair';
    });
    expect(h.readAuthAccountVault().resources[activeKey]?.refreshToken).toBe(
      'test-only-rotated-after-repair',
    );
  });

  it('keeps passive shared-userData instances read-only during reconcile and completes real transaction rotation from backups', async () => {
    const h = setupHarness({ initialKey: 'dpapi-key', passive: true });
    const loggedOutKey = accountVaultKey('global', 'logged-out-user');
    const activeKey = accountVaultKey('global', 'saved-user');
    h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-corrupt-primary'),
      'broken-key',
    );
    const vaultBakPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-valid-backup'),
      'dpapi-key',
      '.bak',
    );
    h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [] }),
      'broken-key',
    );
    const tombstonesBakPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [loggedOutKey] }),
      'dpapi-key',
      '.bak',
    );
    h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-corrupt-session'),
      'broken-key',
    );
    const sessionBakPath = h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-valid-backup'),
      'dpapi-key',
      '.bak',
    );

    const snapshotDir = () =>
      Object.fromEntries(
        fs
          .readdirSync(h.safeStorageDir)
          .sort()
          .map((name) => [name, fs.readFileSync(path.join(h.safeStorageDir, name), 'utf8')]),
      );
    const beforeReconcile = snapshotDir();

    const state = await h.initialize();
    expect(state).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(snapshotDir()).toEqual(beforeReconcile);
    expect(fs.existsSync(vaultBakPath)).toBe(true);
    expect(fs.existsSync(tombstonesBakPath)).toBe(true);
    expect(fs.existsSync(sessionBakPath)).toBe(true);
    expect(h.readPersistedAuthSession()).toEqual({
      version: 1,
      realm: 'global',
      refreshToken: 'test-only-valid-backup',
    });
    expect(h.readAuthAccountVault().loggedOutAccountKeys).toEqual([loggedOutKey]);

    await h.transactAuthAccountVault(
      (vault: { resources: Record<string, { refreshToken: string }> }) => {
        vault.resources[activeKey].refreshToken = 'test-only-passive-rotated';
      },
      () => {
        h.writePersistedAuthSessionOrThrow('test-only-passive-rotated', 'global');
      },
    );
    expect(fs.existsSync(vaultBakPath)).toBe(false);
    expect(fs.existsSync(tombstonesBakPath)).toBe(false);
    expect(h.readAuthAccountVault().resources[activeKey]?.refreshToken).toBe(
      'test-only-passive-rotated',
    );
    expect(h.readAuthAccountVault().loggedOutAccountKeys).toEqual([loggedOutKey]);
    expect(h.readPersistedAuthSession()).toEqual({
      version: 1,
      realm: 'global',
      refreshToken: 'test-only-passive-rotated',
    });
  });

  it('prevents passive shared-userData instances from synthesizing sessions or deleting shared credentials on signedOutAt backups', async () => {
    const synthHarness = setupHarness({ initialKey: 'dpapi-key', passive: true });
    synthHarness.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-corrupt-primary'),
      'broken-key',
    );
    synthHarness.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-valid-backup'),
      'dpapi-key',
      '.bak',
    );
    const snapshotSynth = () =>
      Object.fromEntries(
        fs
          .readdirSync(synthHarness.safeStorageDir)
          .sort()
          .map((name) => [name, fs.readFileSync(path.join(synthHarness.safeStorageDir, name), 'utf8')]),
      );
    const beforeSynth = snapshotSynth();
    await expect(synthHarness.initialize()).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(snapshotSynth()).toEqual(beforeSynth);
    expect(fs.existsSync(path.join(synthHarness.safeStorageDir, `${AUTH_SESSION_KEY}.enc`))).toBe(false);

    const signedOutHarness = setupHarness({ initialKey: 'dpapi-key', passive: true });
    signedOutHarness.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('saved-user', 'test-only-corrupt-primary'),
      'broken-key',
    );
    signedOutHarness.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      JSON.stringify({
        version: 1,
        activeAccountKey: null,
        resources: {},
        passports: {},
        signedOutAt: 1_700_000_000_000,
      }),
      'dpapi-key',
      '.bak',
    );
    signedOutHarness.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-newer-primary-session'),
      'dpapi-key',
    );
    signedOutHarness.writeEncryptedFile(
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      'test-only-legacy-token',
      'dpapi-key',
    );
    const snapshotSignedOut = () =>
      Object.fromEntries(
        fs
          .readdirSync(signedOutHarness.safeStorageDir)
          .sort()
          .map((name) => [
            name,
            fs.readFileSync(path.join(signedOutHarness.safeStorageDir, name), 'utf8'),
          ]),
      );
    const beforeSignedOut = snapshotSignedOut();
    await expect(signedOutHarness.initialize()).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(snapshotSignedOut()).toEqual(beforeSignedOut);
  });

  it('protects mixed undecryptable session plus readable legacy token on probe failure and legacy migration write failures', async () => {
    const probeFail = setupHarness({ initialKey: 'dpapi-key' });
    const probeFailSession = probeFail.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-old-session'),
      'old-dpapi-key',
    );
    const probeFailLegacy = probeFail.writeEncryptedFile(
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      'test-only-readable-legacy',
      'dpapi-key',
    );
    const sessionCipherBefore = fs.readFileSync(probeFailSession, 'utf8');
    const legacyCipherBefore = fs.readFileSync(probeFailLegacy, 'utf8');
    probeFail.crypto.setEncryptFails(true);

    await expect(probeFail.initialize()).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: true,
    });
    expect(probeFail.needsCredentialProcessRecovery()).toBe(true);
    expect(fs.readFileSync(probeFailSession, 'utf8')).toBe(sessionCipherBefore);
    expect(fs.readFileSync(probeFailLegacy, 'utf8')).toBe(legacyCipherBefore);

    const probePass = setupHarness({ initialKey: 'dpapi-key' });
    probePass.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-old-session'),
      'old-dpapi-key',
    );
    const probePassLegacy = probePass.writeEncryptedFile(
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      'test-only-readable-legacy',
      'dpapi-key',
    );
    await expect(probePass.initialize()).resolves.toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(fs.existsSync(probePassLegacy)).toBe(false);
    expect(probePass.readPersistedAuthSession()).toEqual({
      version: 1,
      realm: 'global',
      refreshToken: 'test-only-readable-legacy',
    });

    const encryptFailMigrate = setupHarness({ initialKey: 'dpapi-key' });
    const encryptFailLegacy = encryptFailMigrate.writeEncryptedFile(
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      'test-only-legacy-encrypt-fail',
      'dpapi-key',
    );
    const encryptFailBefore = fs.readFileSync(encryptFailLegacy, 'utf8');
    encryptFailMigrate.crypto.setEncryptFails(true);
    await expect(encryptFailMigrate.initialize()).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: true,
    });
    expect(encryptFailMigrate.needsCredentialProcessRecovery()).toBe(true);
    expect(fs.readFileSync(encryptFailLegacy, 'utf8')).toBe(encryptFailBefore);

    let writeErr: Error | null = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    const ioFailMigrate = setupHarness({
      initialKey: 'dpapi-key',
      injectWriteError: (target) => (target.includes(AUTH_SESSION_KEY) ? writeErr : null),
    });
    const ioFailLegacy = ioFailMigrate.writeEncryptedFile(
      LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      'test-only-legacy-io-fail',
      'dpapi-key',
    );
    const ioStart = ioFailMigrate.initialize();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(ioStart).resolves.toMatchObject({
      isAuthenticated: false,
      recoveringSession: true,
      credentialStoreUnavailable: false,
    });
    expect(fs.existsSync(ioFailLegacy)).toBe(true);

    writeErr = null;
    ioFailMigrate.triggerNetworkChange();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(ioFailMigrate.state()).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(fs.existsSync(ioFailLegacy)).toBe(false);
    expect(ioFailMigrate.readPersistedAuthSession()).toEqual({
      version: 1,
      realm: 'global',
      refreshToken: 'test-only-legacy-io-fail',
    });
  });

  it.each([
    ['session-only', AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'test-only-session')],
    ['legacy-resource-only', LEGACY_RESOURCE_REFRESH_TOKEN_KEY, 'test-only-legacy'],
  ] as const)(
    'protects %s credentials on probe failure, backend-unavailable, and io-error while allowing explicit login when probe passes',
    async (_label, key, plaintext) => {
      const probeFail = setupHarness({ initialKey: 'locked-key' });
      const probeFailPath = probeFail.writeEncryptedFile(key, plaintext, 'old-key');
      const probeFailCipher = fs.readFileSync(probeFailPath, 'utf8');
      probeFail.crypto.setEncryptFails(true);
      await expect(probeFail.initialize()).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: false,
        credentialStoreUnavailable: true,
      });
      expect(probeFail.needsCredentialProcessRecovery()).toBe(true);
      expect(fs.readFileSync(probeFailPath, 'utf8')).toBe(probeFailCipher);

      const backendDown = setupHarness({ initialKey: 'dpapi-key' });
      const backendDownPath = backendDown.writeEncryptedFile(key, plaintext, 'dpapi-key');
      const backendDownCipher = fs.readFileSync(backendDownPath, 'utf8');
      backendDown.crypto.setAvailable(false);
      await expect(backendDown.initialize()).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: false,
        credentialStoreUnavailable: true,
      });
      expect(fs.readFileSync(backendDownPath, 'utf8')).toBe(backendDownCipher);

      let ioErr: Error | null = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      const ioHarness = setupHarness({
        initialKey: 'dpapi-key',
        injectReadError: (target) => (target.includes(key) ? ioErr : null),
      });
      ioHarness.writeEncryptedFile(key, plaintext, 'dpapi-key');
      const ioStart = ioHarness.initialize();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(ioStart).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: true,
        credentialStoreUnavailable: false,
      });
      ioErr = null;
      ioHarness.triggerNetworkChange();
      await vi.advanceTimersByTimeAsync(3_500);
      expect(ioHarness.state()).toMatchObject({
        isAuthenticated: true,
        recoveringSession: false,
        credentialStoreUnavailable: false,
      });

      const keyMismatch = setupHarness({ initialKey: 'new-dpapi-key' });
      const mismatchPath = keyMismatch.writeEncryptedFile(key, plaintext, 'old-dpapi-key');
      const mismatchCipher = fs.readFileSync(mismatchPath, 'utf8');
      await expect(keyMismatch.initialize()).resolves.toMatchObject({
        isAuthenticated: false,
        recoveringSession: false,
        credentialStoreUnavailable: false,
      });
      expect(keyMismatch.isNetworkWatchActive()).toBe(false);
      expect(keyMismatch.needsCredentialProcessRecovery()).toBe(false);
      expect(fs.readFileSync(mismatchPath, 'utf8')).toBe(mismatchCipher);
    },
  );

  it('repairs a corrupt primary session-only file from its valid backup', async () => {
    const h = setupHarness({ initialKey: 'dpapi-key' });
    h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-corrupt-session'),
      'broken-key',
    );
    const sessionBakPath = h.writeEncryptedFile(
      AUTH_SESSION_KEY,
      serializeAuthSessionRecord('global', 'test-only-valid-session-bak'),
      'dpapi-key',
      '.bak',
    );

    const state = await h.initialize();
    expect(state).toMatchObject({
      isAuthenticated: true,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(fs.existsSync(sessionBakPath)).toBe(false);
    expect(h.readPersistedAuthSession()).toEqual({
      version: 1,
      realm: 'global',
      refreshToken: 'test-only-valid-session-bak',
    });
  });

  it('exits cold start to login when only logout tombstones are permanently undecryptable and recovers on explicit login', async () => {
    const h = setupHarness({ initialKey: 'new-dpapi-key' });
    h.writeEncryptedFile(
      AUTH_ACCOUNT_VAULT_KEY,
      makeVaultJson('existing-user', 'test-only-existing-refresh'),
      'new-dpapi-key',
    );
    const tombstonesPath = h.writeEncryptedFile(
      AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
      JSON.stringify({ version: 1, accountKeys: [accountVaultKey('global', 'old-logged-out')] }),
      'old-dpapi-key',
    );

    const coldStartState = await h.initialize();
    expect(coldStartState).toMatchObject({
      isAuthenticated: false,
      recoveringSession: false,
      credentialStoreUnavailable: false,
    });
    expect(h.isNetworkWatchActive()).toBe(false);

    await h.transactAuthAccountVault(
      (vault: {
        activeAccountKey: string | null;
        resources: Record<string, unknown>;
      }) => {
        const key = accountVaultKey('global', 'new-user');
        vault.activeAccountKey = key;
        vault.resources[key] = {
          realm: 'global',
          refreshToken: 'test-only-new-refresh',
          metadata: makeAccountMetadata('new-user'),
          lastUsedAt: 1_700_000_002_000,
        };
      },
      () => {
        h.writePersistedAuthSessionOrThrow('test-only-new-refresh', 'global');
      },
      { recoverInvalidForExplicitLogin: true },
    );

    expect(fs.existsSync(tombstonesPath)).toBe(false);
    const savedVault = h.readAuthAccountVault();
    expect(Object.keys(savedVault.resources)).toContain(accountVaultKey('global', 'existing-user'));
    expect(Object.keys(savedVault.resources)).toContain(accountVaultKey('global', 'new-user'));
  });
});
