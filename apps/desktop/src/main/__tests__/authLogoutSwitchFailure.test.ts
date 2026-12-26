import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountVaultKey, AuthApiError } from '@cindy/auth-client';
import { app, net, safeStorage } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node-machine-id', () => ({ machineIdSync: () => 'fake-machine-id' }));
vi.mock('../clientEndpointsService.js', () => ({
  activateClientEndpointRealm: vi.fn(),
  getClientEndpoint: () => 'https://service.example.invalid',
  getClientEndpointForRealm: () => 'https://auth.example.invalid',
  getClientEndpointRealmConfig: () => ({}),
  loadClientEndpointsForRealm: vi.fn(async () => ({})),
  resetClientEndpointRealm: vi.fn(),
}));

const KEY_A = accountVaultKey('cn', 'account-a');
const KEY_B = accountVaultKey('cn', 'account-b');
const KEY_C = accountVaultKey('cn', 'account-c');

function fakeAccessToken(id: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: id, exp: Math.floor(Date.now() / 1000) + 3_600 }),
  ).toString('base64url');
  return `fake.${payload}.fake`;
}

function membership(id: string) {
  return {
    id,
    passportId: `passport-${id}`,
    displayName: id,
    email: `${id}@example.invalid`,
    avatarUrl: null,
    kind: 'personal',
    role: 'owner',
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
  };
}

function storedResource(id: string, lastUsedAt: number) {
  const { id: membershipId, ...metadata } = membership(id);
  return {
    realm: 'cn',
    refreshToken: `fake-refresh-${id}`,
    metadata: { membershipId, ...metadata },
    lastUsedAt,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.setConfig({ testTimeout: 30_000 });
describe('logging out account A when switching to saved account B fails', () => {
  let root: string;
  let auth: typeof import('../authManager');
  let refreshB: () => Response;
  let accountSwitchTeardown: ReturnType<typeof vi.fn<() => Promise<void>>>;

  function secretPath(key: string): string {
    return path.join(root, 'safe-storage', `${key}.enc`);
  }

  function writeSecret(key: string, value: string): void {
    fs.mkdirSync(path.dirname(secretPath(key)), { recursive: true });
    fs.writeFileSync(secretPath(key), Buffer.from(value, 'utf8').toString('base64'));
  }

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-logout-switch-'));
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('VITE_CINDY_AUTH_REGION', 'cn');
    vi.stubEnv('XDT_LOGIN_SCENARIO', '');
    vi.stubEnv('XDT_PASSIVE_SHARED_USER_DATA', '');
    expect(os.homedir()).toBe(root);

    const electron = await import('electron');
    for (const target of new Set([app, electron.app])) {
      vi.spyOn(target, 'getPath').mockReturnValue(root);
    }
    for (const target of new Set([safeStorage, electron.safeStorage])) {
      vi.spyOn(target, 'isEncryptionAvailable').mockReturnValue(true);
    }
    const fakeFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
      if (String(input) !== 'https://auth.example.invalid/api/auth/refresh') return json({}, 503);
      const { refreshToken } = JSON.parse(String(init?.body)) as { refreshToken: string };
      if (refreshToken.includes('account-b')) return refreshB();
      const id = refreshToken.includes('account-c') ? 'account-c' : 'account-a';
      return json({
        accessToken: fakeAccessToken(id),
        refreshToken: `fake-refresh-${id}-rotated`,
        membership: membership(id),
      });
    };
    for (const target of new Set([net, electron.net])) {
      vi.spyOn(target, 'fetch').mockImplementation(fakeFetch as typeof fetch);
    }
    vi.stubGlobal('fetch', fakeFetch);

    const { configureAppDataDir, configureUserDataDir } = await import('../userDataPath');
    configureUserDataDir(root);
    configureAppDataDir(root);
    auth = await import('../authManager');
    auth.setAuthSessionTeardown(async () => {});
    auth.setProjectionRepairTeardown(async () => {});
  }, 120_000);

  beforeEach(async () => {
    refreshB = () => json({ error: { code: 'INTERNAL', message: 'fake outage' } }, 503);
    const keys = await import('../authCredentialKeys');
    writeSecret(
      keys.AUTH_ACCOUNT_VAULT_KEY,
      JSON.stringify({
        version: 1,
        activeAccountKey: KEY_A,
        resources: {
          [KEY_A]: storedResource('account-a', 2),
          [KEY_B]: storedResource('account-b', 1),
        },
        passports: {},
      }),
    );

    accountSwitchTeardown = vi.fn(async () => {});
    auth.setAccountSwitchTeardown(accountSwitchTeardown);
    await auth.switchSavedAccount(KEY_A);
    expect(auth.getAuthState()).toMatchObject({ isAuthenticated: true, user: { id: 'account-a' } });
    expect(auth.listSavedAccounts().accounts.map((item) => item.accountKey)).toEqual([KEY_A, KEY_B]);
    accountSwitchTeardown.mockClear();
  });

  afterEach(async () => {
    if (auth.getAuthState().isAuthenticated) await auth.invalidateSession('fake-reset');
    fs.rmSync(path.join(root, 'safe-storage'), { recursive: true, force: true });
  });

  afterAll(() => {
    auth?.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function logoutAndInspect() {
    const error = await auth.logout().then(
      () => null,
      (reason: unknown) => String(reason),
    );
    const state = auth.getAuthState();
    return {
      error,
      isAuthenticated: state.isAuthenticated,
      userId: state.user?.id ?? null,
      mode: state.mode,
      savedAccounts: auth.listSavedAccounts().accounts.map((item) => item.accountKey),
    };
  }

  const signedOutWithBKept = {
    error: null,
    isAuthenticated: false,
    userId: null,
    mode: 'signed-out',
    savedAccounts: [KEY_B],
  };

  it('signs A out and keeps B saved when B is temporarily unavailable', async () => {
    expect(await logoutAndInspect()).toEqual(signedOutWithBKept);
  });

  it('signs A out and keeps B saved when B is refused with an unlisted 403', async () => {
    refreshB = () => json({ error: { code: 'FORBIDDEN', message: 'fake refusal' } }, 403);

    expect(await logoutAndInspect()).toEqual(signedOutWithBKept);
  });

  it('signs A out and keeps B saved when the switch teardown to B fails', async () => {
    refreshB = () =>
      json({
        accessToken: fakeAccessToken('account-b'),
        refreshToken: 'fake-refresh-account-b-rotated',
        membership: membership('account-b'),
      });
    accountSwitchTeardown.mockRejectedValue(new Error('fake teardown failure'));

    const result = await logoutAndInspect();
    expect(accountSwitchTeardown).toHaveBeenCalledOnce();
    expect(result).toEqual(signedOutWithBKept);
    const keys = await import('../authCredentialKeys');
    expect(fs.existsSync(secretPath(keys.AUTH_SESSION_KEY))).toBe(false);
    const vault = Buffer.from(fs.readFileSync(secretPath(keys.AUTH_ACCOUNT_VAULT_KEY), 'utf8'), 'base64').toString('utf8');
    expect(vault).toContain('fake-refresh-account-b-rotated');
    expect(vault).not.toContain('fake-refresh-account-a');
  });

  it('switches to the next saved account when B is refused', async () => {
    refreshB = () => json({ error: { code: 'FORBIDDEN', message: 'fake refusal' } }, 403);
    const keys = await import('../authCredentialKeys');
    const vault = JSON.parse(Buffer.from(fs.readFileSync(secretPath(keys.AUTH_ACCOUNT_VAULT_KEY), 'utf8'), 'base64').toString('utf8'));
    vault.resources[KEY_C] = storedResource('account-c', 0);
    writeSecret(keys.AUTH_ACCOUNT_VAULT_KEY, JSON.stringify(vault));

    expect(await logoutAndInspect()).toMatchObject({ error: null, userId: 'account-c', savedAccounts: [KEY_C, KEY_B] });
  });

  it.each(['another sign-in started', 'the credential store failed'])('reports the failure and keeps A when %s', async (reason) => {
    refreshB = () => json({ accessToken: fakeAccessToken('account-b'), refreshToken: 'fake-refresh-account-b-rotated', membership: membership('account-b') });
    accountSwitchTeardown.mockImplementation(async () => {
      if (reason === 'another sign-in started') void auth.beginAddAccountLogin().catch(() => undefined);
      else throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, 'fake store failure');
    });

    expect(await logoutAndInspect()).toMatchObject({ error: expect.any(String), userId: 'account-a', savedAccounts: [KEY_A, KEY_B] });
  });

  it('stops an older logout if adding an account starts and switch teardown then rejects', async () => {
    refreshB = () => json({
      accessToken: fakeAccessToken('account-b'),
      refreshToken: 'fake-refresh-account-b-rotated',
      membership: membership('account-b'),
    });
    accountSwitchTeardown.mockImplementationOnce(async () => {
      void auth.beginAddAccountLogin().catch(() => undefined);
      throw new Error('fake teardown failure after later sign-in');
    });
    const result = await logoutAndInspect();
    expect(accountSwitchTeardown).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      error: expect.stringContaining('superseded'),
      userId: 'account-a',
      savedAccounts: [KEY_A, KEY_B],
    });
  });

  it('stops an older logout if adding an account starts and endpoint loading then rejects', async () => {
    const endpoints = await import('../clientEndpointsService.js');
    vi.mocked(endpoints.loadClientEndpointsForRealm).mockImplementationOnce(async () => {
      void auth.beginAddAccountLogin().catch(() => undefined);
      throw new Error('fake endpoint load failure after later sign-in');
    });
    const result = await logoutAndInspect();
    expect(accountSwitchTeardown).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      error: expect.stringContaining('superseded'),
      userId: 'account-a',
      savedAccounts: [KEY_A, KEY_B],
    });
  });
});
