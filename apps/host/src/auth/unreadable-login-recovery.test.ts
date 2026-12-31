import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { accountVaultKey, parseAuthSessionRecord } from '@cindy/auth-client';
import {
  readGhostSkillProjectionBoundaryState,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import {
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';
import {
  emptyAuthAccountVault,
  readAuthAccountVaultFromStore,
  writeAuthAccountVaultToStore,
  writePassportSessionToVaultCore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { desktopCredentialKey } from '../../../desktop/src/main/desktopCredentialKey.ts';
import { recoveryStage } from '../../../desktop/src/main/handoverFailureCore.ts';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createOwnerBoundaryStop, runOwnerBoundary } from '../agent/owner-boundary.ts';
import {
  allowSkillProjectionOwnerCommit,
  reconcileHostSkillProjectionOwner,
  refuseSkillProjectionOwnerCommit,
  withHostOwnerCommit,
} from '../agent/skill-projection-owner.ts';
import { macCodec } from '../credentials/desktop-key.ts';
import { projectAdoptedSession } from '../credentials/session.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { classifyHostStartFailure } from '../start-failure.ts';
import { createHostAccountSwitcher } from './account-switch.ts';
import { serializeHostSession } from './device-identity.mjs';
import { logoutHostSession } from './logout.mjs';

function makeMembership(
  id: string,
  opts: { realm?: 'cn' | 'global'; passportId?: string; displayName?: string } = {},
) {
  const realm = opts.realm ?? 'global';
  return {
    id,
    passportId: opts.passportId ?? `passport-${id}`,
    kind: 'personal' as const,
    role: 'owner' as const,
    displayName: opts.displayName ?? id,
    email: `${id}@example.invalid`,
    avatarUrl: null,
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
    realm,
  };
}

function makeTempProfile(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-unreadable-login-'));
  const appDataDir = path.join(dir, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(dir);
  configureAppDataDir(appDataDir);
  refuseSkillProjectionOwnerCommit();
  t.after(() => {
    allowSkillProjectionOwnerCommit();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, appDataDir, safeStorageDir: path.join(dir, 'safe-storage') };
}

function listBackups(safeStorageDir: string, key: string): string[] {
  if (!fs.existsSync(safeStorageDir)) return [];
  const prefix = `${key}.enc.unreadable-`;
  return fs.readdirSync(safeStorageDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort();
}

async function seedEncryptedLogin(dir: string, keyBytes: Buffer, accounts: string[], active: string) {
  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(keyBytes) });
  const vault = emptyAuthAccountVault();
  for (const id of accounts) {
    const membership = makeMembership(id);
    writeResourceSessionToVault(
      vault,
      { accessToken: `acc-${id}`, refreshToken: `ref-${id}-old`, membership },
      'global',
      membership.passportId,
      { markActive: id === active, lastUsedAt: id === active ? 200 : 100 },
    );
    writePassportSessionToVaultCore(vault, {
      realm: 'global',
      passportId: membership.passportId,
      accountRefreshToken: `pass-${id}-old`,
      memberships: [membership],
    });
  }
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeHostSession('global', `ref-${active}-old`, 'device-old'));
  return {
    sessionRaw: fs.readFileSync(path.join(dir, 'safe-storage', `${AUTH_SESSION_KEY}.enc`), 'utf8'),
    vaultRaw: fs.readFileSync(path.join(dir, 'safe-storage', `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'),
  };
}

function createRecoverySwitcher(
  dir: string,
  codecFactory: () => ReturnType<typeof macCodec>,
  options: {
    failActivate?: () => Error | null;
    initialActiveOwner?: string | null;
    logs?: Array<{ level: string; message: string; fields?: Record<string, string | number | boolean> }>;
  } = {},
) {
  let activeOwner: string | null = options.initialActiveOwner ?? null;
  let activeRealm: 'cn' | 'global' | null = null;
  let unavailable: string | null = 'HOST_SIGN_IN_UNREADABLE';
  const activatedOwners: string[] = [];
  const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {} });
  const switcher = createHostAccountSwitcher({
    userDataDir: dir,
    packageRegion: 'global',
    getDeviceId: () => 'device-new',
    openStore: () => createCredentialStore({ userDataDir: dir, codec: codecFactory() }),
    withVaultLock: async task => task(),
    createAuthClient: () => ({
      refresh: async () => { throw new Error('unexpected refresh'); },
      refreshAccount: async () => { throw new Error('unexpected refreshAccount'); },
      getAccountMemberships: async () => [],
      exchangeAccountMembership: async () => { throw new Error('unexpected exchange'); },
    }),
    isProfileHeld: () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => activeOwner !== null,
    hasRunningTurns: () => false,
    getCurrentAccount: () => (activeOwner && activeRealm ? { ownerId: activeOwner, realm: activeRealm } : null),
    readProjectionBoundaryState: () => readGhostSkillProjectionBoundaryState(),
    runBoundary: steps => runOwnerBoundary(ownerBoundary, steps),
    beforeDispose: async () => {},
    disposeRuntime: async () => { activeOwner = null; },
    activateRuntime: async ({ ownerId, realm }) => {
      const err = options.failActivate?.();
      if (err) throw err;
      activeOwner = ownerId;
      activeRealm = realm;
      activatedOwners.push(ownerId);
    },
    reopenPreviousRuntime: async ({ ownerId, realm }) => {
      activeOwner = ownerId;
      activeRealm = realm;
    },
    commitVolatileCloud: () => {},
    enterErrorState: reason => { unavailable = reason; },
    clearUnavailable: () => { unavailable = null; },
    clearEvents: () => {},
    publishAuthChanged: () => {},
    commitOwner: withHostOwnerCommit,
    reconcileOwner: reconcileHostSkillProjectionOwner,
    log: (level, message, fields) => { options.logs?.push({ level, message, fields }); },
  });
  return {
    switcher,
    getState: () => ({ activeOwner, activeRealm, unavailable, activatedOwners }),
  };
}

test('keychain entry missing and recreated with new key allows re-login, backs up old files, and survives restart', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0x11);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, oldKey, ['owner-a'], 'owner-a');

  let keychainPassword: Buffer | number = -25300;
  const credential = desktopCredentialKey(
    'Cindy',
    async () => { keychainPassword = Buffer.from('recreated-synthetic-keychain-secret'); },
    () => () => keychainPassword,
  );
  const newKey = await credential.readOrCreate();
  assert.equal(newKey.equals(oldKey), false);

  const startupStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  let startupError: unknown;
  try {
    projectAdoptedSession(startupStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'), vaultRaw);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);

  const logs: Array<{ level: string; message: string; fields?: Record<string, string | number | boolean> }> = [];
  const { switcher, getState } = createRecoverySwitcher(dir, () => macCodec(newKey), { logs });
  const membership = makeMembership('owner-a');
  await switcher.adoptCompletedLogin({
    outcome: {
      status: 'ok',
      accessToken: 'acc-new',
      refreshToken: 'ref-a-new',
      membership,
    },
    realm: 'global',
    accountRefreshToken: 'pass-a-new',
    memberships: [membership],
  });

  assert.equal(getState().activeOwner, 'owner-a');
  assert.equal(getState().unavailable, null);

  const sessionBackups = listBackups(safeStorageDir, AUTH_SESSION_KEY);
  const vaultBackups = listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY);
  assert.equal(sessionBackups.length, 1);
  assert.equal(vaultBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, sessionBackups[0]), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, vaultBackups[0]), 'utf8'), vaultRaw);
  assert.equal(
    parseAuthSessionRecord(macCodec(oldKey).decrypt(fs.readFileSync(path.join(safeStorageDir, sessionBackups[0]), 'utf8')))?.refreshToken,
    'ref-owner-a-old',
  );

  const restartedStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  assert.deepEqual(projectAdoptedSession(restartedStore, dir), { authenticated: true, realm: 'global' });
  assert.equal(parseAuthSessionRecord(restartedStore.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-new');
  const restartedVault = readAuthAccountVaultFromStore(restartedStore);
  assert.equal(restartedVault.activeAccountKey, accountVaultKey('global', 'owner-a'));

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(dir), false);
  assert.equal(serializedLogs.includes('owner-a@example.invalid'), false);
  assert.equal(serializedLogs.includes(sessionRaw), false);
  assert.equal(serializedLogs.includes('ref-a-new'), false);
});

test('wrong key in existing keychain item allows re-login, preserves backup, and survives restart', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0x22);
  const wrongKey = Buffer.alloc(16, 0x33);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, oldKey, ['owner-a'], 'owner-a');

  const startupStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(wrongKey) });
  let startupError: unknown;
  try {
    projectAdoptedSession(startupStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);

  const { switcher } = createRecoverySwitcher(dir, () => macCodec(wrongKey));
  const membership = makeMembership('owner-a');
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-2', refreshToken: 'ref-a-2', membership },
    realm: 'global',
    accountRefreshToken: 'pass-a-2',
    memberships: [membership],
  });

  assert.equal(listBackups(safeStorageDir, AUTH_SESSION_KEY).length, 1);
  assert.equal(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY).length, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY)[0]), 'utf8'), vaultRaw);

  const restarted = await createCredentialStore({ userDataDir: dir, codec: macCodec(wrongKey) });
  assert.deepEqual(projectAdoptedSession(restarted, dir), { authenticated: true, realm: 'global' });
  assert.equal(parseAuthSessionRecord(restarted.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-2');
});

test('corrupted login ciphertext or corrupted plaintext payload allows re-login with backup and survives restart', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x44);
  fs.mkdirSync(safeStorageDir, { recursive: true, mode: 0o700 });

  const corruptCipher = 'not-valid-v10-ciphertext';
  fs.writeFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), corruptCipher, { mode: 0o600 });
  const corruptPlainVault = macCodec(key).encrypt('{not-json');
  fs.writeFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), corruptPlainVault, { mode: 0o600 });

  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  let startupError: unknown;
  try {
    projectAdoptedSession(store, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), corruptCipher);

  const { switcher } = createRecoverySwitcher(dir, () => macCodec(key));
  const membership = makeMembership('owner-c');
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-c', refreshToken: 'ref-c-1', membership },
    realm: 'global',
    accountRefreshToken: 'pass-c-1',
    memberships: [membership],
  });

  const sessionBackups = listBackups(safeStorageDir, AUTH_SESSION_KEY);
  assert.equal(sessionBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, sessionBackups[0]), 'utf8'), corruptCipher);
  const vaultBackups = listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY);
  assert.equal(vaultBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, vaultBackups[0]), 'utf8'), corruptPlainVault);

  const corruptPlainSession = macCodec(key).encrypt('{"version":999,"broken":true}');
  fs.writeFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), corruptPlainSession, { mode: 0o600 });
  const store2 = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  let parseError: unknown;
  try {
    projectAdoptedSession(store2, dir);
  } catch (error) {
    parseError = error;
  }
  assert.equal(classifyHostStartFailure(parseError), 'HOST_SIGN_IN_UNREADABLE');

  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-c2', refreshToken: 'ref-c-2', membership },
    realm: 'global',
    accountRefreshToken: 'pass-c-2',
    memberships: [membership],
  });

  assert.equal(listBackups(safeStorageDir, AUTH_SESSION_KEY).length, 1);
  assert.equal(
    fs.readFileSync(path.join(safeStorageDir, listBackups(safeStorageDir, AUTH_SESSION_KEY)[0]), 'utf8'),
    corruptPlainSession,
  );
  const restarted = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  assert.equal(parseAuthSessionRecord(restarted.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-c-2');
});

test('temporarily unavailable keychain or I/O error is never classified as undecryptable and never overwrites old login', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x55);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, key, ['owner-a'], 'owner-a');

  for (const status of [-128, -25293, -25308]) {
    let created = false;
    const cred = desktopCredentialKey(
      'Cindy',
      async () => { created = true; },
      () => () => status,
    );
    const err = await cred.readOrCreate().catch(e => e);
    assert.equal(recoveryStage(err), 'KEYCHAIN');
    assert.equal(created, false);
  }

  const unavailableCodec = {
    encrypt() { throw Object.assign(new Error('CREDENTIAL_STORE_UNAVAILABLE'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' }); },
    decrypt() { throw Object.assign(new Error('CREDENTIAL_STORE_UNAVAILABLE'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' }); },
    encryptSnapshot: async () => { throw Object.assign(new Error('CREDENTIAL_STORE_UNAVAILABLE'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' }); },
    decryptSnapshot: async () => { throw Object.assign(new Error('CREDENTIAL_STORE_UNAVAILABLE'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' }); },
  };
  const lockedStore = await createCredentialStore({ userDataDir: dir, codec: unavailableCodec });
  let startupError: unknown;
  try {
    projectAdoptedSession(lockedStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.notEqual(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');

  const { switcher } = createRecoverySwitcher(dir, () => unavailableCodec);
  const membership = makeMembership('owner-a');
  await assert.rejects(
    switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-x', refreshToken: 'ref-x', membership },
      realm: 'global',
    }),
    (error: unknown) => Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'CREDENTIAL_STORE_UNAVAILABLE'),
  );
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'), vaultRaw);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);

  const ioDir = makeTempProfile(t);
  fs.mkdirSync(path.join(ioDir.safeStorageDir, `${AUTH_SESSION_KEY}.enc`), { recursive: true });
  const ioStore = await createCredentialStore({ userDataDir: ioDir.dir, codec: macCodec(key) });
  let ioError: unknown;
  try {
    projectAdoptedSession(ioStore, ioDir.dir);
  } catch (error) {
    ioError = error;
  }
  assert.notEqual(classifyHostStartFailure(ioError), 'HOST_SIGN_IN_UNREADABLE');
  const ioSwitcher = createRecoverySwitcher(ioDir.dir, () => macCodec(key));
  await assert.rejects(
    ioSwitcher.switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-io', refreshToken: 'ref-io', membership },
      realm: 'global',
    }),
    (error: unknown) => Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'CREDENTIAL_STORE_UNAVAILABLE'),
  );
  assert.deepEqual(listBackups(ioDir.safeStorageDir, AUTH_SESSION_KEY), []);
});

test('unreadable logout tombstones with readable vault never resurrect logged-out accounts and keep only the newly signed-in account', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x66);
  const otherKey = Buffer.alloc(16, 0x77);
  await seedEncryptedLogin(dir, key, ['owner-logged-out', 'owner-other'], 'owner-other');

  const unreadableTombstone = macCodec(otherKey).encrypt(JSON.stringify({
    version: 1,
    accountKeys: [accountVaultKey('global', 'owner-logged-out')],
  }));
  fs.writeFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc`),
    unreadableTombstone,
    { mode: 0o600 },
  );

  const { switcher } = createRecoverySwitcher(dir, () => macCodec(key));
  const fresh = makeMembership('owner-fresh');
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-fresh', refreshToken: 'ref-fresh', membership: fresh },
    realm: 'global',
    accountRefreshToken: 'pass-fresh',
    memberships: [fresh],
  });

  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  const vault = readAuthAccountVaultFromStore(store);
  assert.deepEqual(Object.keys(vault.resources), [accountVaultKey('global', 'owner-fresh')]);
  assert.deepEqual(Object.keys(vault.passports), ['["global","passport-owner-fresh"]']);
  assert.equal(vault.activeAccountKey, accountVaultKey('global', 'owner-fresh'));
  assert.equal(listBackups(safeStorageDir, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY).length, 1);
  assert.equal(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY).length, 1);
});

test('re-login as a different account isolates original account local data and revokes previous projection boundary', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0x88);
  const newKey = Buffer.alloc(16, 0x99);
  await seedEncryptedLogin(dir, oldKey, ['owner-a', 'owner-old-2'], 'owner-a');
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-a' });

  const ownerADir = ownerScopedPath(dir, 'owner-a');
  const ownerOld2Dir = ownerScopedPath(dir, 'owner-old-2');
  fs.mkdirSync(ownerADir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ownerOld2Dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ownerADir, 'owner-a-secret.txt'), 'owner-a-only-data', 'utf8');

  const startupStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  let startupError: unknown;
  try {
    projectAdoptedSession(startupStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');
  assert.equal((startupError as { hasMultipleAccounts?: boolean })?.hasMultipleAccounts, true);

  const { switcher } = createRecoverySwitcher(dir, () => macCodec(newKey));
  const accountB = makeMembership('owner-b');
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-b', refreshToken: 'ref-b-new', membership: accountB },
    realm: 'global',
    accountRefreshToken: 'pass-b-new',
    memberships: [accountB],
  });

  const boundary = readGhostSkillProjectionBoundaryState();
  assert.equal(boundary?.phase, 'stable');
  assert.equal(boundary?.ownerId, 'owner-b');
  assert.equal(fs.readFileSync(path.join(ownerADir, 'owner-a-secret.txt'), 'utf8'), 'owner-a-only-data');
  const ownerBDir = ownerScopedPath(dir, 'owner-b');
  assert.equal(fs.existsSync(path.join(ownerBDir, 'owner-a-secret.txt')), false);

  const liveStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  await logoutHostSession({
    store: liveStore,
    ownerId: 'owner-b',
    passportId: accountB.passportId,
    refresh: async () => ({ accessToken: 'acc-b' }),
    logout: async () => {},
  });
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY), []);
});

test('failed activation mid-recovery restores original unreadable ciphertext, projection boundary, and removes aborted backup', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0xaa);
  const newKey = Buffer.alloc(16, 0xbb);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, oldKey, ['owner-a'], 'owner-a');
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-a' });

  let activateAttempts = 0;
  const { switcher } = createRecoverySwitcher(dir, () => macCodec(newKey), {
    failActivate: () => {
      activateAttempts += 1;
      return new Error('synthetic-runtime-open-failed');
    },
  });
  const membership = makeMembership('owner-b');
  await assert.rejects(
    switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-b', refreshToken: 'ref-b-fail', membership },
      realm: 'global',
      accountRefreshToken: 'pass-b-fail',
      memberships: [membership],
    }),
  );

  assert.equal(activateAttempts, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'), vaultRaw);
  const boundary = readGhostSkillProjectionBoundaryState();
  assert.equal(boundary?.phase, 'stable');
  assert.equal(boundary.ownerId, 'owner-a');
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
});

test('failed activation from active local runtime rolls back unreadable login recovery and deletes aborted backups', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0xac);
  const newKey = Buffer.alloc(16, 0xbd);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, oldKey, ['owner-a'], 'owner-a');
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: LOCAL_PROFILE_DATA_OWNER_ID });

  const { switcher } = createRecoverySwitcher(dir, () => macCodec(newKey), {
    initialActiveOwner: LOCAL_PROFILE_DATA_OWNER_ID,
    failActivate: () => new Error('synthetic-local-to-cloud-activate-failed'),
  });
  const membership = makeMembership('owner-b');
  await assert.rejects(
    switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-b', refreshToken: 'ref-b-fail', membership },
      realm: 'global',
      accountRefreshToken: 'pass-b-fail',
      memberships: [membership],
    }),
  );

  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'), vaultRaw);
  const boundary = readGhostSkillProjectionBoundaryState();
  assert.equal(boundary?.phase, 'stable');
  assert.equal(boundary.ownerId, LOCAL_PROFILE_DATA_OWNER_ID);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
});

for (const signedInBefore of [true, false]) {
  test(`a new Linux keyring key never locks the user out ${signedInBefore ? 'when no saved record opens' : 'when only other records are left'}`, async (t) => {
    const { dir, safeStorageDir } = makeTempProfile(t);
    const oldKey = Buffer.alloc(16, 0x31);
    const linuxCodec = () => ({ ...macCodec(Buffer.alloc(16, 0x32)), keepsUnreadable: true });
    if (signedInBefore) await seedEncryptedLogin(dir, oldKey, ['owner-a', 'owner-b'], 'owner-a');
    const oldStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(oldKey) });
    for (const name of ['a-channel', 'z-channel']) oldStore.write(name, name);
    const records = () => Object.fromEntries(fs.readdirSync(safeStorageDir)
      .map(name => [name, fs.readFileSync(path.join(safeStorageDir, name), 'utf8')]));
    const before = records();
    const refuses = async () => {
      const store = await createCredentialStore({ userDataDir: dir, codec: linuxCodec() });
      assert.throws(() => store.write('z-channel', 'new'));
      assert.throws(() => store.encrypt('new'));
      assert.deepEqual(records(), before);
    };
    let failing = signedInBefore;
    const { switcher, getState } = createRecoverySwitcher(dir, linuxCodec, {
      failActivate: () => (failing ? new Error('synthetic-runtime-open-failed') : null),
    });
    const membership = makeMembership('owner-a');
    const signIn = () => switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-new', refreshToken: 'ref-new', membership },
      realm: 'global',
      accountRefreshToken: 'pass-new',
      memberships: [membership],
    });
    await refuses();
    if (failing) {
      await assert.rejects(signIn());
      await refuses();
      failing = false;
    }
    await signIn();
    assert.equal(getState().activeOwner, 'owner-a');
    const restarted = await createCredentialStore({ userDataDir: dir, codec: linuxCodec() });
    assert.deepEqual(projectAdoptedSession(restarted, dir), { authenticated: true, realm: 'global' });
    restarted.write('z-channel', 'connected-again');
    assert.equal(restarted.read('z-channel'), 'connected-again');
    const kept = Object.values(records());
    for (const ciphertext of Object.values(before)) assert.ok(kept.includes(ciphertext));
  });
}

test('unreadable vault with readable logout tombstones preserves tombstones and does not resurrect logged-out sibling', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0xcd);
  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  store.write(
    AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
    JSON.stringify({ version: 1, accountKeys: [accountVaultKey('global', 'owner-logged-out')] }),
  );
  fs.writeFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'corrupted-vault', { mode: 0o600 });

  const loggedOutSibling = makeMembership('owner-logged-out', { passportId: 'passport-shared' });
  const freshAccount = makeMembership('owner-fresh', { passportId: 'passport-shared' });
  const { switcher } = createRecoverySwitcher(dir, () => macCodec(key));
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-fresh', refreshToken: 'ref-fresh', membership: freshAccount },
    realm: 'global',
    accountRefreshToken: 'pass-shared',
    memberships: [freshAccount, loggedOutSibling],
  });

  const liveStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  const vault = readAuthAccountVaultFromStore(liveStore);
  assert.deepEqual(vault.loggedOutAccountKeys, [accountVaultKey('global', 'owner-logged-out')]);
  const passport = vault.passports['["global","passport-shared"]'];
  assert.deepEqual(passport.memberships.map(m => m.membershipId), ['owner-fresh']);
  assert.equal(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY).length, 1);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY), []);
});

test('unreadable tombstones with multi-membership passport login keeps only the newly signed-in membership', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0xde);
  await seedEncryptedLogin(dir, key, ['owner-old'], 'owner-old');
  fs.writeFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc`),
    'corrupted-tombstones',
    { mode: 0o600 },
  );

  const loggedOutSibling = makeMembership('owner-sibling', { passportId: 'passport-shared' });
  const freshAccount = makeMembership('owner-fresh', { passportId: 'passport-shared' });
  const { switcher } = createRecoverySwitcher(dir, () => macCodec(key));
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-fresh', refreshToken: 'ref-fresh', membership: freshAccount },
    realm: 'global',
    accountRefreshToken: 'pass-shared',
    memberships: [freshAccount, loggedOutSibling],
  });

  const liveStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  const vault = readAuthAccountVaultFromStore(liveStore);
  const passport = vault.passports['["global","passport-shared"]'];
  assert.deepEqual(passport.memberships.map(m => m.membershipId), ['owner-fresh']);
});

test('single cloud owner alongside hashed local-v1 owner directory does not report multiple accounts', async (t) => {
  const { dir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0xef);
  const newKey = Buffer.alloc(16, 0xf0);
  await seedEncryptedLogin(dir, oldKey, ['owner-only'], 'owner-only');
  fs.mkdirSync(ownerScopedPath(dir, 'owner-only'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(ownerScopedPath(dir, LOCAL_PROFILE_DATA_OWNER_ID), { recursive: true, mode: 0o700 });

  const startupStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  let startupError: unknown;
  try {
    projectAdoptedSession(startupStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');
  assert.equal((startupError as { hasMultipleAccounts?: boolean })?.hasMultipleAccounts, false);
});

test('rollback retains original recovery backup when restoring the old ciphertext fails', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0x33);
  const newKey = Buffer.alloc(16, 0x44);
  await seedEncryptedLogin(dir, oldKey, ['owner-a'], 'owner-a');
  const realStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  const failingRestoreStore = {
    ...realStore,
    restoreRawCiphertext(key: string, rawCiphertext: string) {
      if (key === AUTH_SESSION_KEY) {
        const err = new Error('no space left on device') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      realStore.restoreRawCiphertext(key, rawCiphertext);
    },
  };
  const { prepareExplicitLoginRecovery } = await import('./unreadable-login-recovery.ts');
  const handle = prepareExplicitLoginRecovery(failingRestoreStore);
  assert.equal(listBackups(safeStorageDir, AUTH_SESSION_KEY).length, 1);
  assert.equal(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY).length, 1);
  handle.rollback();
  assert.equal(listBackups(safeStorageDir, AUTH_SESSION_KEY).length, 1);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
});

test('transient native-codec helper failure is treated as unavailable even if a subsequent probe succeeds', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x55);
  const { sessionRaw } = await seedEncryptedLogin(dir, key, ['owner-a'], 'owner-a');
  const { createNativeCredentialCodec } = await import('../credentials/native-codec.mjs');
  let decryptCalls = 0;
  const nativeCodec = createNativeCredentialCodec({
    userDataDir: dir,
    electronBinary: process.execPath,
    run: (_binary: string, _args: string[], options: { input?: string }) => {
      const req = JSON.parse(options.input ?? '{}') as { operation: string; value: string };
      if (req.operation === 'decrypt') {
        decryptCalls += 1;
        if (decryptCalls === 1) {
          return { status: null, error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '' };
        }
        return { status: 0, error: undefined, stdout: JSON.stringify({ value: macCodec(key).decrypt(req.value) }) };
      }
      return { status: 0, error: undefined, stdout: JSON.stringify({ value: macCodec(key).encrypt(req.value) }) };
    },
  });
  const store = await createCredentialStore({ userDataDir: dir, codec: nativeCodec });
  assert.throws(
    () => projectAdoptedSession(store, dir),
    (error: unknown) => (error as { code?: string })?.code === 'CREDENTIAL_STORE_UNAVAILABLE',
  );
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), sessionRaw);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
});

test('backup-only readable .enc.bak is still recognized as signed in by readDetailed and startup adoption', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x61);
  await seedEncryptedLogin(dir, key, ['owner-bak-ok'], 'owner-bak-ok');
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`),
  );
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`),
  );

  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  const detailed = store.readDetailed(AUTH_SESSION_KEY);
  assert.equal(detailed.status, 'ok');
  assert.equal(store.revision(AUTH_SESSION_KEY)?.startsWith('bak:'), true);
  assert.deepEqual(projectAdoptedSession(store, dir), { authenticated: true, realm: 'global' });
  const vault = readAuthAccountVaultFromStore(store);
  assert.equal(vault.activeAccountKey, accountVaultKey('global', 'owner-bak-ok'));
});

test('backup-only unreadable .enc.bak is classified unreadable and explicit re-login recovers cleanly without leaving .enc.bak', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const oldKey = Buffer.alloc(16, 0x62);
  const newKey = Buffer.alloc(16, 0x63);
  const { sessionRaw, vaultRaw } = await seedEncryptedLogin(dir, oldKey, ['owner-old'], 'owner-old');
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`),
  );
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`),
  );

  const startupStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  let startupError: unknown;
  try {
    projectAdoptedSession(startupStore, dir);
  } catch (error) {
    startupError = error;
  }
  assert.equal(classifyHostStartFailure(startupError), 'HOST_SIGN_IN_UNREADABLE');

  const membership = makeMembership('owner-recovered');
  const { switcher } = createRecoverySwitcher(dir, () => macCodec(newKey));
  await switcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-rec', refreshToken: 'ref-rec', membership },
    realm: 'global',
    accountRefreshToken: 'pass-rec',
    memberships: [membership],
  });

  const liveStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(newKey) });
  assert.equal(parseAuthSessionRecord(liveStore.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-rec');
  assert.equal(fs.existsSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`)), false);
  assert.equal(fs.existsSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`)), false);
  const sessionBackups = listBackups(safeStorageDir, AUTH_SESSION_KEY);
  const vaultBackups = listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY);
  assert.equal(sessionBackups.length, 1);
  assert.equal(vaultBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, sessionBackups[0]), 'utf8'), sessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, vaultBackups[0]), 'utf8'), vaultRaw);
});

test('failed re-login midway rolls back backup-only readable vault and unreadable session without leaving .enc.bak or absent tombstones', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x64);
  const oldKey = Buffer.alloc(16, 0x65);
  await seedEncryptedLogin(dir, key, ['owner-keep'], 'owner-keep');
  const unreadableSessionRaw = macCodec(oldKey).encrypt(serializeHostSession('global', 'ref-old-unreadable', 'dev-old'));
  fs.rmSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`));
  fs.writeFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`), unreadableSessionRaw, { mode: 0o600 });
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`),
  );

  const membership = makeMembership('owner-fail');
  const { switcher } = createRecoverySwitcher(dir, () => macCodec(key), {
    failActivate: () => new Error('activate_failed_midway'),
  });
  await assert.rejects(() =>
    switcher.adoptCompletedLogin({
      outcome: { status: 'ok', accessToken: 'acc-fail', refreshToken: 'ref-fail', membership },
      realm: 'global',
      accountRefreshToken: 'pass-fail',
      memberships: [membership],
    }),
  );

  const liveStore = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  const restoredSession = liveStore.readDetailed(AUTH_SESSION_KEY);
  assert.equal(restoredSession.status, 'decrypt-failed');
  assert.equal(restoredSession.ciphertext, unreadableSessionRaw);
  const restoredVault = readAuthAccountVaultFromStore(liveStore);
  assert.equal(restoredVault.activeAccountKey, accountVaultKey('global', 'owner-keep'));
  assert.deepEqual(liveStore.readDetailed(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY), { status: 'absent' });
  assert.equal(fs.existsSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`)), false);
  assert.equal(fs.existsSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`)), false);
  assert.equal(fs.existsSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc.bak`)), false);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
});

test('logout clears both .enc.bak and .enc.unreadable-*.bak files from safe-storage', async (t) => {
  const { dir, safeStorageDir } = makeTempProfile(t);
  const key = Buffer.alloc(16, 0x66);
  await seedEncryptedLogin(dir, key, ['owner-logout'], 'owner-logout');
  const store = await createCredentialStore({ userDataDir: dir, codec: macCodec(key) });
  store.writeRawBackup(AUTH_SESSION_KEY, 'old-unreadable-session');
  store.writeRawBackup(AUTH_ACCOUNT_VAULT_KEY, 'old-unreadable-vault');
  store.writeRawBackup(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, 'old-unreadable-tombstones');
  fs.renameSync(
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`),
  );
  fs.copyFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`),
  );
  fs.writeFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc.bak`),
    store.encrypt(JSON.stringify({ version: 1, accountKeys: [] })),
    { mode: 0o600 },
  );

  await logoutHostSession({
    ownerId: 'owner-logout',
    passportId: 'passport-owner-logout',
    store,
    refresh: async () => ({ accessToken: 'acc-logout' }),
    logout: async () => undefined,
  });

  const remaining = fs.readdirSync(safeStorageDir);
  assert.deepEqual(remaining.filter(name => name.endsWith('.bak')), []);
  assert.deepEqual(store.readDetailed(AUTH_SESSION_KEY), { status: 'absent' });
});
