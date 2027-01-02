import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { accountVaultKey, serializeAuthSessionRecord, type AuthRegion } from '@cindy/auth-client';
import { TEST_CLIENT_ENDPOINTS } from '../../test/vitest/clientEndpointsFixture';

const h = vi.hoisted(() => ({
  root: '',
  fetch: vi.fn(),
  sent: [] as string[],
  holdNextVaultLock: false,
  expiryQueued: null as null | (() => void),
  expiryMayProceed: null as null | Promise<void>,
}));

vi.mock('node-machine-id', () => ({ machineIdSync: () => 'fixture-machine' }));

vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  const window = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel: string) => h.sent.push(channel) },
  };
  return {
    ...actual,
    app: Object.assign(actual.app, { getPath: (name: string) => path.join(h.root || os.tmpdir(), name) }),
    net: { fetch: h.fetch },
    BrowserWindow: Object.assign(actual.BrowserWindow, { getAllWindows: () => [window] }),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value, 'utf8'),
      decryptString: (value: Buffer) => value.toString('utf8'),
    },
  };
});

vi.mock('../device-link/crossProcessLock', async (original) => {
  const actual = await original<typeof import('../device-link/crossProcessLock')>();
  const withCrossProcessLock: typeof actual.withCrossProcessLock = async (lockPath, opts, task, signal) => {
    if (h.holdNextVaultLock && opts.label === 'auth-account-vault') {
      h.holdNextVaultLock = false;
      h.expiryQueued!();
      await h.expiryMayProceed;
    }
    return actual.withCrossProcessLock(lockPath, opts, task, signal);
  };
  return { ...actual, withCrossProcessLock };
});

function membership(id: string) {
  return {
    id,
    passportId: `passport-${id}`,
    kind: 'personal' as const,
    role: 'member' as const,
    displayName: id,
    email: `${id}@example.test`,
    orgId: null,
    orgName: null,
  };
}

const realm: AuthRegion = import.meta.env.VITE_CINDY_AUTH_REGION === 'global' ? 'global' : 'cn';

function stored(id: string) {
  const { id: membershipId, ...rest } = membership(id);
  return {
    realm,
    refreshToken: `refresh-${id}`,
    metadata: { ...rest, membershipId, avatarUrl: null, orgLogoUrl: null },
    lastUsedAt: 1,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const keyA = accountVaultKey(realm, 'account-a');
const keyB = accountVaultKey(realm, 'account-b');

let auth: typeof import('../authManager');
let releaseExpiry: () => void;
let expired: Set<string>;

const secretFile = (key: string) => path.join(h.root, 'userData', 'safe-storage', `${key}.enc`);
const readSecret = (key: string) =>
  fs.existsSync(secretFile(key)) ? Buffer.from(fs.readFileSync(secretFile(key), 'utf8'), 'base64').toString('utf8') : null;

async function savedState() {
  const { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } = await import('../authCredentialKeys');
  const vault = JSON.parse(readSecret(AUTH_ACCOUNT_VAULT_KEY)!) as { resources: Record<string, { refreshToken: string }> };
  return { session: readSecret(AUTH_SESSION_KEY), tokenA: vault.resources[keyA]?.refreshToken ?? null };
}

async function expireAWhileItWaitsForTheVault(): Promise<Promise<boolean>[]> {
  h.expiryMayProceed = new Promise<void>((resolve) => { releaseExpiry = resolve; });
  const queued = new Promise<void>((resolve) => { h.expiryQueued = resolve; });
  expired.add('account-a');
  h.holdNextVaultLock = true;
  const refresh = auth.refresh();
  await queued;
  expired.delete('account-a');
  h.sent.length = 0;
  return [refresh];
}

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auth-race-'));
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(h.root, 'home'));
  const { configureUserDataDir, configureAppDataDir } = await import('../userDataPath');
  configureUserDataDir(path.join(h.root, 'userData'));
  configureAppDataDir(path.join(h.root, 'appData'));
  const { resetClientEndpointsForTest } = await import('../clientEndpointsService');
  resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, { buildRegion: realm });
  auth = await import('../authManager');
}, 120_000);

beforeEach(async () => {
  h.sent.length = 0;
  const { AUTH_ACCOUNT_VAULT_KEY } = await import('../authCredentialKeys');
  fs.mkdirSync(path.dirname(secretFile(AUTH_ACCOUNT_VAULT_KEY)), { recursive: true });
  fs.writeFileSync(secretFile(AUTH_ACCOUNT_VAULT_KEY), Buffer.from(JSON.stringify({
    version: 2,
    activeAccountKey: null,
    resources: { [keyA]: stored('account-a'), [keyB]: stored('account-b') },
    passports: {},
  })).toString('base64'));

  expired = new Set();
  let rotation = 0;
  h.fetch.mockImplementation(async (input: string, init?: RequestInit) => {
    if (!String(input).endsWith('/api/auth/refresh')) return json(404, { error: { code: 'NOT_FOUND', message: 'fixture' } });
    const id = String(init?.body).includes('account-a') ? 'account-a' : 'account-b';
    if (expired.has(id)) return json(401, { error: { code: 'REFRESH_TOKEN_EXPIRED', message: 'fixture' } });
    rotation += 1;
    return json(200, { accessToken: `access-${id}-${rotation}`, refreshToken: `refresh-${id}-${rotation}`, membership: membership(id) });
  });

  auth.setAccountSwitchTeardown(async () => undefined);
  auth.setAuthSessionTeardown(async () => undefined);
  auth.setProjectionRepairTeardown(async () => undefined);
  await auth.switchSavedAccount(keyA);
  expect(auth.getAuthState().user?.id).toBe('account-a');
});

afterEach(async () => {
  vi.useRealTimers();
  await auth.invalidateSession('fixture-reset');
  fs.rmSync(path.join(h.root, 'userData', 'safe-storage'), { recursive: true, force: true });
});

afterAll(() => {
  auth?.dispose();
  vi.restoreAllMocks();
  fs.rmSync(h.root, { recursive: true, force: true });
});

it('keeps account B signed in when account A expired while the switch was finishing', async () => {
  const [refreshA] = await expireAWhileItWaitsForTheVault();
  await auth.switchSavedAccount(keyB);
  releaseExpiry();
  await refreshA;

  expect(auth.getAuthState()).toMatchObject({ isAuthenticated: true, user: { id: 'account-b' } });
  expect(auth.getAccessToken()).toBe('access-account-b-2');
  expect((await savedState()).session).toBe(serializeAuthSessionRecord(realm, 'refresh-account-b-2'));
  expect(h.sent).not.toContain('auth:session-expired');
});

it('keeps the new saved token when account A signed in again before its expiry was handled', async () => {
  const [refreshA] = await expireAWhileItWaitsForTheVault();
  await auth.switchSavedAccount(keyB);
  await auth.switchSavedAccount(keyA);
  releaseExpiry();
  await refreshA;

  expect(auth.getAuthState().user?.id).toBe('account-a');
  expect(await savedState()).toEqual({ session: serializeAuthSessionRecord(realm, 'refresh-account-a-3'), tokenA: 'refresh-account-a-3' });
});

it('still expires account A when the switch to account B failed', async () => {
  const [refreshA] = await expireAWhileItWaitsForTheVault();
  expired.add('account-a');
  auth.setAccountSwitchTeardown(async () => { throw new Error('fixture teardown failure'); });
  await expect(auth.switchSavedAccount(keyB)).rejects.toThrow('fixture teardown failure');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  releaseExpiry();
  await refreshA;
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toContain('auth:session-expired');
  }, { timeout: 10_000 });
  expect(auth.getAuthState().isAuthenticated).toBe(false);
  expect(await savedState()).toEqual({ session: null, tokenA: null });
});

it('expires account A when nobody else signed in', async () => {
  const [refreshA] = await expireAWhileItWaitsForTheVault();
  releaseExpiry();
  await refreshA;

  expect(auth.getAuthState().isAuthenticated).toBe(false);
  expect(h.sent).toContain('auth:session-expired');
  expect(await savedState()).toEqual({ session: null, tokenA: null });
});
