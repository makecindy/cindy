import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountVaultKey, serializeAuthSessionRecord, type AuthRegion } from '@cindy/auth-client';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { ActiveAppSession } from '../appSessionState';
import { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../authCredentialKeys';
import type { AuthState } from '../authManager';
import { AUTH_ACCOUNT_VAULT_LOCK_FILE, AUTH_ACCOUNT_VAULT_VERSION, writeResourceSessionToVault } from '../authRefreshCommit';

vi.mock('../clientEndpointsService', () => ({
  loadClientEndpointsForRealm: async () => {},
  getClientEndpointForRealm: () => 'https://auth.example.invalid',
  getClientEndpoint: () => 'https://auth.example.invalid',
  resetClientEndpointRealm: vi.fn(),
}));
vi.mock('../ownerNamespaceMigration', () => ({
  claimLegacyOwnerNamespace: vi.fn(),
  recordLegacyGhostMigrationResult: vi.fn(),
}));
vi.mock('../updateService', () => ({ readReloginFlag: () => null }));
vi.mock('../secrets/providerSecretStore', () => ({ getProviderSecretStore: () => ({ reconcileOwner: vi.fn() }) }));
vi.mock('@cindy/auth-client/linux-cloud', () => ({ readCloudGuest: async () => null }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setupColdStartSession() {
  // reset-modules: start each cold-start timing case from fresh auth module state on its own userData dir
  vi.resetModules();
  vi.stubEnv('XDT_DEVICE_ID_OVERRIDE', 'test-device');
  vi.stubEnv('XDT_PASSIVE_SHARED_USER_DATA', '0');
  const dir = mkdtempSync(join(tmpdir(), 'cold-start-session-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { app, safeStorage, net } = await import('electron');
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
  vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true);
  (await import('../userDataPath')).configureUserDataDir(dir);

  const realm: AuthRegion = import.meta.env.VITE_CINDY_AUTH_REGION === 'global' ? 'global' : 'cn';
  const membership = {
    id: 'original', passportId: 'passport', kind: 'personal', role: 'owner',
    displayName: 'Original', email: null, orgId: null, orgName: null,
  } as const;
  const pair = { accessToken: 'test-access', refreshToken: 'test-refresh', membership };
  const vault = { version: AUTH_ACCOUNT_VAULT_VERSION, activeAccountKey: null, resources: {}, passports: {} };
  writeResourceSessionToVault(vault, pair, realm, membership.passportId);
  mkdirSync(join(dir, 'safe-storage'));
  const save = (key: string, data: string) =>
    writeFileSync(join(dir, 'safe-storage', `${key}.enc`), safeStorage.encryptString(data).toString('base64'));
  save(AUTH_SESSION_KEY, serializeAuthSessionRecord(realm, pair.refreshToken));
  save(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify(vault));
  writeFileSync(join(dir, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
  const boundary = await import('../authBoundaryQuarantine');
  await boundary.withGhostSkillProjectionOwnerCommit({
    previousOwnerId: null, nextOwnerId: membership.id,
    prepareTransition: async () => {}, commit: () => {},
  });

  const auth = await import('../authManager');
  onTestFinished(auth.dispose);
  const session = await import('../appSessionState');
  auth.setAccountSwitchTeardown(vi.fn());
  auth.setProjectionRepairTeardown(vi.fn());
  const commits: ActiveAppSession[] = [];
  onTestFinished(session.onAppSessionCommitted(() => commits.push(session.getActiveAppSession())));
  const requested = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  vi.spyOn(net, 'fetch').mockImplementation(async url => {
    if (!String(url).endsWith('/api/auth/refresh')) return Response.json({});
    requested.resolve();
    return response.promise;
  });
  return { dir, realm, membership, pair, safeStorage, boundary, auth, session, commits, requested, response };
}

it.each(['before', 'after'])('keeps the saved login when the vault write finishes %s the startup timeout', async timing => {
  const { dir, membership, pair, auth, session, commits, requested, response } = await setupColdStartSession();
  const { withCrossProcessLock } = await import('../device-link/crossProcessLock');

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let pending: Promise<AuthState> | undefined;
  const startup = auth.initialize({ onColdStartPending: completion => { pending = completion; } });
  await requested.promise;
  const success = Response.json({ ...pair, refreshToken: 'test-rotated' });
  if (timing === 'after') {
    await withCrossProcessLock(join(dir, AUTH_ACCOUNT_VAULT_LOCK_FILE), { label: 'test' }, async status => {
      expect(status.held).toBe(true);
      response.resolve(success);
      await vi.advanceTimersByTimeAsync(20_000);
      await startup;
    });
    await vi.waitFor(() => expect(session.getActiveAppSession().mode).toBe('cloud'));
  } else {
    response.resolve(success);
  }

  await expect(pending ?? startup).resolves.toMatchObject({
    mode: 'cloud', isAuthenticated: true, canEnterApp: true, dataOwnerId: membership.id,
  });
  expect(commits).not.toContainEqual(expect.objectContaining({ mode: 'signed-out' }));
  expect(session.getPersistedAppSessionMode()).toBe('cloud');
}, 15_000);

it('keeps the saved login when the refresh succeeds while the timeout fallback is queued', async () => {
  const { dir, realm, membership, pair, safeStorage, boundary, auth, session, commits, requested, response } = await setupColdStartSession();
  const boundaryLocked = Promise.withResolvers<void>();
  const releaseBoundary = Promise.withResolvers<void>();
  const holder = boundary.withGhostSkillProjectionOwnerCommit({
    previousOwnerId: membership.id,
    nextOwnerId: membership.id,
    prepareCommit: async () => {
      boundaryLocked.resolve();
      await releaseBoundary.promise;
    },
    commit: () => {},
  });
  await boundaryLocked.promise;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let pending: Promise<AuthState> | undefined;
  const startup = auth.initialize({ onColdStartPending: completion => { pending = completion; } });
  await requested.promise;
  await vi.advanceTimersByTimeAsync(20_000);
  await Promise.resolve();
  expect(pending).toBeDefined();
  expect(commits).toEqual([]);
  expect(session.getActiveAppSession()).toMatchObject({ mode: 'signed-out', dataOwnerId: null, generation: 0 });

  response.resolve(Response.json({ ...pair, refreshToken: 'test-rotated' }));
  const readSaved = (key: string) => JSON.parse(safeStorage.decryptString(
    Buffer.from(readFileSync(join(dir, 'safe-storage', `${key}.enc`), 'utf8'), 'base64'),
  ));
  await vi.waitFor(() => {
    expect(readSaved(AUTH_ACCOUNT_VAULT_KEY).resources[accountVaultKey(realm, membership.id)].refreshToken).toBe('test-rotated');
    expect(readSaved(AUTH_SESSION_KEY).refreshToken).toBe('test-rotated');
  });
  expect(commits).toEqual([]);

  releaseBoundary.resolve();
  await holder;
  await startup;
  await expect(pending).resolves.toMatchObject({
    mode: 'cloud', isAuthenticated: true, canEnterApp: true, dataOwnerId: membership.id,
  });
  await vi.waitFor(() => expect(session.getActiveAppSession().mode).toBe('cloud'));
  expect(commits).not.toContainEqual(expect.objectContaining({ mode: 'signed-out' }));
  expect(session.getPersistedAppSessionMode()).toBe('cloud');
}, 15_000);
