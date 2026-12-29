import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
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

it.each(['before', 'after'])('keeps the saved login when the vault write finishes %s the startup timeout', async timing => {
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

  const realm = import.meta.env.VITE_CINDY_AUTH_REGION === 'global' ? 'global' : 'cn';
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
  const { withCrossProcessLock } = await import('../device-link/crossProcessLock');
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
