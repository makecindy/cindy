import files, { promises as fs, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { createScopedTtlCache } from '../authSnapshotCache.js';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { syncDesktopOrgSplashCache } from '../orgSplashCache.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { AuthApiError, serializeAccountDeletionReceiptRecord } from '@cindy/auth-client';
import { queryLifecycleDeletionStatus, readLifecycleDeletionReceipt } from '../accountLifecycleReadCore.js';
import { expect, it, vi } from 'vitest';
import {
  assertLifecycleWriteCurrent, commitLifecycleMutation, createLifecycleFlight,
  createLifecycleQrDecisions, withLifecycleWriteCheck, withoutLifecycleWriteCheck,
} from '../accountLifecycleMutationCore.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it.each([true, false])('checks the captured authority after rotation and before persist, revoked=%s', async revoked => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-vault-'));
  try {
    const file = path.join(dir, 'vault');
    await fs.writeFile(file, 'fixture-old');
    const rotated = gate();
    const unlocked = gate();
    let live = true;
    let writes = 0;
    const operation = withLifecycleWriteCheck(() => { if (!live) throw Error('lease expired'); }, () =>
      commitLifecycleMutation(async () => {
        rotated.release();
        await unlocked.wait;
        return 'fixture-rotated';
      }, result => { writeFileSync(file, result); writes++; }));
    await rotated.wait;
    live = !revoked;
    unlocked.release();
    if (revoked) await expect(operation).rejects.toThrow('lease expired');
    else await expect(operation).resolves.toBe('fixture-rotated');
    expect(writes).toBe(revoked ? 0 : 1);
    expect(await fs.readFile(file, 'utf8')).toBe(revoked ? 'fixture-old' : 'fixture-rotated');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('retains a single irreversible decision after the remote response is lost', async () => {
  const run = createLifecycleQrDecisions();
  const decide = vi.fn(async () => { throw new AuthApiError('NETWORK_ERROR', 0, 'scripted disconnect'); });
  const state = vi.fn().mockResolvedValueOnce({ status: 'pending' }).mockResolvedValue({ status: 'approved' });
  const submit = () => run(1, 'original-handoff', true, decide, state, () => true);
  await expect(submit()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  await Promise.all([submit(), submit()]);
  await submit();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(state).toHaveBeenCalledTimes(2);
});

it('keeps coalesced requests separate across generations', async () => {
  const run = createLifecycleFlight<string>();
  const done = gate();
  const a = vi.fn(async () => { await done.wait; return 'A'; });
  const b = vi.fn(async () => 'B');
  const one = run('A-1', a);
  const two = run('A-1', a);
  expect(await run('A-3', b)).toBe('B');
  done.release();
  expect(await Promise.all([one, two])).toEqual(['A', 'A']);
  expect(a).toHaveBeenCalledTimes(1);
});

it('inherits the outer lease when a vault transaction supplies an additional identity check', async () => {
  let live = true;
  await withLifecycleWriteCheck(() => { if (!live) throw Error('lost outer lease'); }, async () => {
    await withLifecycleWriteCheck(() => {}, async () => {
      await Promise.resolve();
      live = false;
      expect(assertLifecycleWriteCurrent).toThrow('lost outer lease');
    });
  });
});

function productionFunction(file: 'authManager' | 'authBoundaryQuarantine', name: string, ports: Record<string, unknown>) {
  const source = ts.createSourceFile(file + '.ts', readFileSync(new URL('../' + file + '.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!fn) throw Error(name);
  const compiled = ts.transpileModule(fn.getText(source).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  return new Function(...Object.keys(ports), compiled.outputText + '\nreturn ' + name)(...Object.values(ports));
}

it('bounds disk reads across 1000 auth snapshots and reloads on receipt invalidation or owner change', () => {
  const receipt = vi.fn(() => null as string | null);
  const canary = vi.fn(() => false);
  let generation = 1;
  const ports: Record<string, unknown> = {
    delegatedHostAuth: {}, currentUser: { id: 'a' }, accessToken: null, deviceId: 'device',
    localSessionBlock: undefined,
    getActiveAppSession: () => ({ generation, mode: 'cloud' }), isOwnerChangeShellPending: () => false,
    decodeAccessTokenOrgSlug: () => undefined, accountDeletionRestoredNoticePending: false,
    credentialStoreHealth: { unavailable: false }, app: { getPath: () => 'data' },
    getActiveAttachedClientData: () => null, resolveBusinessUserDataDir: () => 'profile',
    SAFE_STORAGE_DIR: () => 'safe', AUTH_REGION: 'cn', canaryFlagStore: { read: canary },
    readPersistedAccountDeletionReceipt: receipt,
    accountDeletionReceiptPresenceCache: createScopedTtlCache<boolean>(2000, () => 0),
    canaryFlagCache: createScopedTtlCache<boolean>(2000, () => 0),
  };
  for (const name of ['readCachedCanaryFlag', 'hasCachedAccountDeletionReceipt', 'snapshotAuthState'])
    ports[name] = productionFunction('authManager', name, ports);
  const snapshot = productionFunction('authManager', 'getAuthState', ports);
  for (let i = 0; i < 1000; i++) snapshot();
  expect(receipt).toHaveBeenCalledOnce();
  expect(canary).toHaveBeenCalledOnce();
  receipt.mockReturnValueOnce('present');
  productionFunction('authManager', 'invalidateAccountDeletionReceiptPresenceCache', ports)();
  expect(snapshot().hasAccountDeletionReceipt).toBe(true);
  expect(canary).toHaveBeenCalledOnce();
  generation++;
  expect(snapshot().hasAccountDeletionReceipt).toBe(false);
  expect(receipt).toHaveBeenCalledTimes(3);
  expect(canary).toHaveBeenCalledTimes(2);
});

it.each([true, false])('invalidates only the rejected auth session even after caller authority is revoked, current=%s', async current => {
  let lease = true;
  const cleanup = vi.fn();
  const invalidateSession = vi.fn(async () => {
    assertLifecycleWriteCurrent();
    await Promise.resolve();
    assertLifecycleWriteCurrent();
    cleanup();
  });
  const request = productionFunction('authManager', 'runProtectedAuthRequest', {
    AuthApiError, invalidateSession, withoutLifecycleWriteCheck,
  });
  const unavailable = new AuthApiError('ACCOUNT_UNAVAILABLE', 401, 'Account unavailable');
  await withLifecycleWriteCheck(() => { if (!lease) throw Error('revoked lease'); }, async () => {
    await expect(request(async () => {
      lease = false;
      throw unavailable;
    }, () => current)).rejects.toBe(unavailable);
    expect(assertLifecycleWriteCurrent).toThrow('revoked lease');
  });
  expect(invalidateSession).toHaveBeenCalledTimes(current ? 1 : 0);
  expect(cleanup).toHaveBeenCalledTimes(current ? 1 : 0);
});

it.each(['none', 'discovery', 'status'] as const)('rechecks the signed-out receipt query around endpoint discovery and status, owner change=%s', async changedAt => {
  const receipt = { version: 2 as const, realm: 'global' as const, receiptToken: 'synthetic-receipt', authIdentity: 'fixture-owner' };
  const status = { status: 'pending' };
  const baseUrl = 'https://auth.example.invalid';
  let current = true;
  const loadClientEndpointsForRealm = vi.fn(async () => {
    if (changedAt === 'discovery') current = false;
    return { authApiBaseUrl: baseUrl };
  });
  const query = vi.fn(async () => {
    if (changedAt === 'status') current = false;
    return status;
  });
  const createAuthClient = vi.fn(() => ({ getAccountDeletionStatus: query }));
  const requireLifecycleSession = productionFunction('authManager', 'requireLifecycleSession', { AuthApiError });
  const getStatus = productionFunction('authManager', 'getAccountDeletionStatus', {
    activeAuthRealm: 'cn', captureLifecycleSession: () => () => current, queryLifecycleDeletionStatus,
    readPersistedAccountDeletionReceipt: () => receipt, currentAccountDeletionAuthIdentity: () => null,
    loadClientEndpointsForRealm, requireLifecycleSession, createAuthClient,
  });
  const result = getStatus();
  if (changedAt === 'none') await expect(result).resolves.toBe(status);
  else await expect(result).rejects.toMatchObject({ code: 'AUTH_FLOW_SUPERSEDED' });
  expect(loadClientEndpointsForRealm).toHaveBeenCalledExactlyOnceWith('global', 'read-only');
  if (changedAt === 'discovery') {
    expect(createAuthClient).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  } else {
    expect(createAuthClient).toHaveBeenCalledExactlyOnceWith('global', baseUrl);
    expect(query).toHaveBeenCalledExactlyOnceWith(receipt.receiptToken);
  }
});

it('rechecks deletion authority inside the projection lock before publishing or tearing down', async () => {
  const locked = gate();
  const resume = gate();
  const publish = vi.fn();
  const teardown = vi.fn();
  let current = true;
  const commit = productionFunction('authBoundaryQuarantine', 'runGhostSkillProjectionOwnerCommit', {
    isPassiveSharedUserDataInstance: () => false, normalizeOwnerArgument: (owner: string) => owner,
    withStrictBoundaryLock: async (fn: () => Promise<void>) => { locked.release(); await resume.wait; return fn(); },
    readState: () => ({ kind: 'ok', state: { phase: 'stable', ownerId: 'A' } }), isDurablyQuarantined: () => false,
    processProjectionQuarantined: false, crypto: { randomUUID: () => 'transition' },
    writeState: publish, writeQuarantineState: publish, clearQuarantineState: publish,
  });
  const transition = productionFunction('authManager', 'withAccountFreeOwnerCommit', {
    assertNotClientModeLocalAuthWrite: vi.fn(), getActiveAppSession: () => ({ dataOwnerId: 'A' }),
    isPassiveSharedUserDataInstance: () => false, withGhostSkillProjectionOwnerCommit: commit,
    notifyRendererAuthBoundaryPending: vi.fn(), enterOwnerChangeShellPending: vi.fn(), beginAppSessionBoundary: () => vi.fn(),
    authSessionTeardown: teardown, leaveOwnerChangeShellPending: vi.fn(), notifyRenderer: vi.fn(), AuthApiError, assertLifecycleWriteCurrent,
  });
  const pending = withLifecycleWriteCheck(() => { if (!current) throw Error('expired'); }, () =>
    transition({ reason: 'account-deletion', nextMode: 'signed-out', validateBeforeCommit: () => current }));
  await locked.wait;
  current = false;
  resume.release();
  await expect(pending).rejects.toThrow();
  expect([publish.mock.calls.length, teardown.mock.calls.length]).toEqual([0, 0]);
});

it.each([false, true])('uses the email reload authority when the pending splash download completes, revoked=%s', async revoked => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'contact-splash-'));
  const download = gate();
  const finish = gate();
  let current = true;
  let sync: Promise<void> | undefined;
  const membership = { id: 'A', kind: 'org', orgId: 'org', email: 'a@example.invalid',
    orgSplash: { version: 2, desktop: { lightUrl: 'https://example.invalid/light.png' } } };
  const ports = { authStateEpoch: 1, currentUser: membership, isPassiveSharedUserDataInstance: () => false,
    app: { getPath: () => directory }, syncDesktopOrgSplashCache: (options: Parameters<typeof syncDesktopOrgSplashCache>[0]) =>
      (sync = syncDesktopOrgSplashCache(options)),
    desktopAuthFetch: async () => {
      download.release();
      await finish.wait;
      return new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'));
    } };
  const schedule = productionFunction('authManager', 'scheduleDesktopOrgSplashSync', ports);
  const reload = productionFunction('authManager', 'reloadCurrentMembershipProfile', { ...ports, accessToken: 'synthetic', activeAuthRealm: 'cn',
    captureLifecycleSession: () => () => true, assertLifecycleSession: assertLifecycleWriteCurrent,
    runProtectedAuthRequest: (fn: () => unknown) => fn(), createAuthClient: () => ({ getMe: async () => ({ membership }) }),
    scheduleDesktopOrgSplashSync: schedule,
  });
  try {
    await withLifecycleWriteCheck(() => { if (!current) throw Error('expired'); }, () => reload());
    await download.wait;
    current = !revoked;
    finish.release();
    await sync;
    const entries = await fs.readdir(directory);
    if (revoked) expect(entries).toEqual([]);
    else expect(entries).toContain('active-org-splash.json');
  } finally { finish.release(); await fs.rm(directory, { recursive: true, force: true }); }
});

it.each([true, false])('discards the previous login receipt and backup only when the login commits, commit=%s', async committed => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switch-receipt-'));
  const run = productionFunction('authManager', 'commitWithClearedAccountDeletionReceipt', {
    fs: files, path, SAFE_STORAGE_DIR: () => dir, ACCOUNT_DELETION_RECEIPT_KEY: 'receipt',
    isPassiveSharedUserDataInstance: () => false, assertNotClientModeLocalAuthWrite: vi.fn(),
    assertLifecycleWriteCurrent, atomicWriteFileSync, AuthApiError, logSafeStorageIssueOnce: vi.fn(),
    invalidateAccountDeletionReceiptPresenceCache: vi.fn(),
  });
  try {
    for (const primary of [false, true]) {
      if (primary) await fs.writeFile(path.join(dir, 'receipt.enc'), 'synthetic-primary');
      await fs.writeFile(path.join(dir, 'receipt.enc.bak'), 'synthetic-previous');
      if (committed) {
        run(() => {});
        expect(await fs.readdir(dir)).toEqual([]);
      } else {
        expect(() => run(() => { throw Error('switch rejected'); })).toThrow('switch rejected');
        expect(await fs.readFile(path.join(dir, 'receipt.enc.bak'), 'utf8')).toBe('synthetic-previous');
        if (primary) expect(await fs.readFile(path.join(dir, 'receipt.enc'), 'utf8')).toBe('synthetic-primary');
        else expect(await fs.readdir(dir)).toEqual(['receipt.enc.bak']);
      }
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it.each(['busy', 'persist-failed', 'legacy', 'other-identity', 'unreadable-vault'])('ordinary logout coordinates vault and receipt files: %s', async scenario => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'logout-receipt-'));
  const primary = path.join(dir, 'receipt.enc');
  const backup = primary + '.bak';
  const session = path.join(dir, 'session.enc');
  const matching = serializeAccountDeletionReceiptRecord('cn', 'current-proof', 'A');
  const stale = scenario === 'other-identity' ? serializeAccountDeletionReceiptRecord('cn', 'other-proof', 'B') : 'legacy-proof';
  const rejected = scenario === 'busy' || scenario === 'persist-failed';
  const readReceipt = () => readLifecycleDeletionReceipt(() => {
    const file = [primary, backup].find(p => files.existsSync(p));
    return file ? readFileSync(file, 'utf8') : null;
  }, 'cn');
  const revoke = vi.fn();
  const writeVault = vi.fn(() => { if (scenario === 'persist-failed') throw Error('persist failed'); });
  const ports: Record<string, unknown> = {
    fs: files, path, SAFE_STORAGE_DIR: () => dir, ACCOUNT_DELETION_RECEIPT_KEY: 'receipt', atomicWriteFileSync,
    assertNotClientModeLocalAuthWrite: vi.fn(), assertInstanceAuthMutationAllowed: vi.fn(), isPassiveSharedUserDataInstance: () => false,
    accessToken: 'synthetic', activeAuthRealm: 'cn', authServerUrl: () => 'https://example.invalid', AuthApiError,
    currentUser: { id: 'A', passportId: 'passport' }, authStateEpoch: 1, loginFlowEpoch: 1, stopColdStartRecovery: vi.fn(),
    logSafeStorageIssueOnce: vi.fn(), assertLifecycleWriteCurrent, commitLifecycleMutation, authAccountVaultLockPath: () => dir,
    readAuthAccountVault: () => { if (scenario === 'unreadable-vault') throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'fixture'); return { resources: {} }; },
    emptyAuthAccountVault: () => ({ resources: {} }), readAuthAccountLogoutTombstones: () => [], writeAuthAccountLogoutTombstones: () => true,
    readAtomicSafeDetailed: () => ({ status: 'absent' }), readAtomicSafe: () => null, isAtomicPersistedSecretAbsent: () => true,
    AUTH_ACCOUNT_VAULT_KEY: 'vault', AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY: 'logout', writeAuthAccountVaultOrThrow: writeVault,
    accountVaultKey: () => 'A', savedAccountSummaries: () => [], removeLoggedOutVaultAccount: vi.fn(), accountVaultLockError: () => Error('vault busy'),
    AUTH_SESSION_KEY: 'session', LEGACY_RESOURCE_REFRESH_TOKEN_KEY: 'resource', LEGACY_ACCOUNT_REFRESH_TOKEN_KEY: 'account',
    LEGACY_REFRESH_TOKEN_KEY: 'refresh', revokeLoggedOutAccountBestEffort: revoke, withAccountFreeOwnerCommit: vi.fn(),
    readPersistedAccountDeletionReceipt: readReceipt, currentAccountDeletionAuthIdentity: () => 'A',
    invalidateAccountDeletionReceiptPresenceCache: vi.fn(),
    captureLifecycleSession: () => () => true, assertLifecycleSession: assertLifecycleWriteCurrent,
    withCrossProcessLock: (_p: string, _o: unknown, op: (lock: { held: boolean }) => unknown) => op({ held: true }),
  };
  for (const name of ['removeSafe', 'withLifecycleReceiptLock', 'clearAccountDeletionReceipt', 'commitWithClearedAccountDeletionReceipt'])
    ports[name] = productionFunction('authManager', name, ports);
  ports.withCrossProcessLock = (_p: string, _o: unknown, op: (lock: { held: boolean }) => unknown) => op({ held: scenario !== 'busy' });
  for (const name of ['transactAuthAccountVault', 'mutateAuthAccountVault', 'persistLogoutTombstoneOnly', 'isLogoutBlockingError', 'assertLoginFlowCurrent'])
    ports[name] = productionFunction('authManager', name, ports);
  try {
    if (rejected || scenario === 'other-identity') await fs.writeFile(primary, rejected ? matching : stale);
    await fs.writeFile(backup, stale);
    await fs.writeFile(session, 'synthetic-session');
    const logout = productionFunction('authManager', 'logout', ports)();
    if (rejected) {
      await expect(logout).rejects.toThrow(scenario === 'busy' ? 'vault busy' : 'persist failed');
      expect(await Promise.all([primary, backup, session].map(p => fs.readFile(p, 'utf8')))).toEqual([matching, stale, 'synthetic-session']);
      expect(revoke).not.toHaveBeenCalled();
    } else {
      await logout;
      expect(readReceipt()).toBeNull();
      expect(await fs.readdir(dir)).toEqual([]);
      expect(revoke).toHaveBeenCalledOnce();
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('keeps a splash blob when deletion authority expires during path verification', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'splash-release-'));
  const store = createBlobStore({ getUserDataDir: () => dir });
  try {
    const blob = await store.writeBlob({ buffer: Buffer.from('synthetic'), mimeType: 'image/png', scope: 'org-splash' });
    let live = true;
    const pending = store.deleteBlobFile(blob.hash, blob.ext, 'org-splash', () => { if (!live) throw Error('expired'); });
    live = false;
    await expect(pending).rejects.toThrow('expired');
    expect((await store.listBlobFiles('org-splash')).entries).toHaveLength(1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('revalidates the splash publication when linking falls back to rename', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'splash-publish-'));
  const store = createBlobStore({ getUserDataDir: () => dir });
  let live = true;
  const link = vi.spyOn(fs, 'link').mockImplementationOnce(async () => {
    live = false;
    throw Object.assign(Error('fallback'), { code: 'ENOTSUP' });
  });
  try {
    await expect(store.writeBlob({ buffer: Buffer.from('synthetic'), mimeType: 'image/png', scope: 'org-splash',
      assertStillValid: () => { if (!live) throw Error('expired'); },
    })).rejects.toThrow('expired');
    expect((await store.listBlobFiles('org-splash')).entries).toEqual([]);
  } finally { link.mockRestore(); await fs.rm(dir, { recursive: true, force: true }); }
});
