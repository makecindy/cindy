import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_CLIENT_ENDPOINTS } from '../../test/vitest/clientEndpointsFixture';

const context = vi.hoisted(() => ({
  root: '',
  fetch: (() => { throw new Error('test-only network is not configured'); }) as (
    input: unknown,
    init?: { body?: unknown },
  ) => Promise<Response>,
}));

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  return {
    ...actual,
    app: Object.assign(actual.app, { getPath: () => context.root }),
    net: { fetch: (input: unknown, init?: { body?: unknown }) => context.fetch(input, init) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`test-only:${value}`, 'utf8'),
      decryptString: (value: Buffer) => {
        const text = value.toString('utf8');
        if (!text.startsWith('test-only:')) throw new Error('test-only ciphertext is invalid');
        return text.slice('test-only:'.length);
      },
    },
  };
});
vi.mock('node-machine-id', () => ({ machineIdSync: () => 'test-only-machine' }));

let omitPassport = false;
let auth: typeof import('../authManager.js');

const ACCOUNT_A = 'test-account-a';
const ACCOUNT_B = 'test-account-b';
const BOUNDARY_FILE = 'ghost-skill-projection-boundary.json';
const PROFILE_MARKER_SUFFIX = '.local-profile-migration.json';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function fakeAuthServer(input: unknown, init?: { body?: unknown }): Promise<Response> {
  const { pathname } = new URL(String(input));
  if (pathname === '/api/auth/providers') {
    return json(200, { region: 'cn', attribution: 'email', email: true, phone: false, social: [] });
  }
  if (pathname === '/api/auth/email/verify-code' || pathname === '/api/auth/refresh') {
    const account = String(init?.body).includes(ACCOUNT_B) ? ACCOUNT_B : ACCOUNT_A;
    return json(200, {
      status: 'ok',
      accessToken: `test-only-access-${account}`,
      refreshToken: `test-only-refresh-${account}`,
      membership: {
        id: account,
        passportId: omitPassport && account === ACCOUNT_B ? undefined : `passport-${account}`,
        kind: 'org',
        role: 'member',
        displayName: account,
        email: `${account}@example.invalid`,
        orgId: 'test-org',
        orgName: 'Test Org',
      },
    });
  }
  return json(503, { error: { code: 'TEST_ONLY_OFFLINE' } });
}

function readSecret(key: string): unknown {
  const encoded = fs.readFileSync(path.join(context.root, 'safe-storage', `${key}.enc`), 'utf8');
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8').slice('test-only:'.length));
}

function readBoundary(): { phase: string; ownerId?: string } {
  return JSON.parse(fs.readFileSync(path.join(context.root, BOUNDARY_FILE), 'utf8'));
}

function boundaryPhase(): string {
  return readBoundary().phase;
}

function persistedAccounts() {
  const session = readSecret('cindy_auth_session_v1') as { refreshToken: string };
  const vault = readSecret('cindy_auth_accounts_v1') as { activeAccountKey: string };
  return {
    session: session.refreshToken.replace('test-only-refresh-', ''),
    vault: (JSON.parse(vault.activeAccountKey) as [string, string])[1],
  };
}

async function loadAuthManager() {
  const userData = await import('../userDataPath.js');
  userData.configureUserDataDir(context.root);
  userData.configureAppDataDir(context.root);
  const endpoints = await import('../clientEndpointsService.js');
  endpoints.resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
    buildRegion: 'cn',
    realmEndpoints: { cn: TEST_CLIENT_ENDPOINTS },
  });
  auth = await import('../authManager.js');
  auth.setAccountSwitchTeardown(async () => {});
  auth.setAuthSessionTeardown(async () => {});
  auth.setProjectionRepairTeardown(async () => {});
}

async function restartApp(): Promise<void> {
  auth.dispose();
  // reset-modules: 重启后必须从磁盘恢复登录，不能沿用上一个进程的内存状态
  vi.resetModules();
  await loadAuthManager();
}

const login = (account: string) =>
  auth.dispatchLoginAction({
    type: 'verify-code',
    kind: 'email',
    identifier: `${account}@example.invalid`,
    code: '000000',
  });

function failStablePublication(onFailure: () => void): void {
  const rename = fs.renameSync.bind(fs);
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (path.basename(String(to)) === BOUNDARY_FILE) {
      const state = JSON.parse(fs.readFileSync(from, 'utf8')) as { phase: string; ownerId?: string };
      if (state.phase === 'stable' && state.ownerId === ACCOUNT_B) {
        onFailure();
        throw Object.assign(new Error('test-only stable publication failed'), { code: 'EIO' });
      }
    }
    rename(from, to);
  });
}

function failReservationFinalization(onFailure: () => void, currentAccount: () => string | null): void {
  const read = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: never) => {
    if (String(file).endsWith(PROFILE_MARKER_SUFFIX) && currentAccount() === ACCOUNT_B) {
      onFailure();
      throw Object.assign(new Error('test-only reservation finalization failed'), { code: 'EIO' });
    }
    return read(file, options);
  }) as typeof fs.readFileSync);
}

vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  context.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auth-commit-split-'));
  context.fetch = fakeAuthServer;
  vi.stubEnv('HOME', context.root);
  vi.stubEnv('USERPROFILE', context.root);
  vi.stubEnv('XDT_LOGIN_SCENARIO', '');
  vi.stubGlobal('fetch', fakeAuthServer);
  await loadAuthManager();
}, 120_000);

beforeEach(async () => {
  auth.setAccountSwitchTeardown(async () => {});
  expect(await login(ACCOUNT_A)).toMatchObject({ success: true });
  expect(persistedAccounts()).toEqual({ session: ACCOUNT_A, vault: ACCOUNT_A });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await auth.invalidateSession('test-only-reset');
});

afterAll(() => {
  auth?.dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(context.root, { recursive: true, force: true });
});

describe('login failure after the in-memory account was committed', () => {
  it('moves memory and disk to the next account when every write succeeds', async () => {
    expect(await login(ACCOUNT_B)).toMatchObject({ success: true });
    expect(auth.getCurrentUserId()).toBe(ACCOUNT_B);
    expect(persistedAccounts()).toEqual({ session: ACCOUNT_B, vault: ACCOUNT_B });
  });

  it.each(['stable publication', 'reservation finalization'])(
    'keeps memory and disk on the new account when %s fails, also after a restart',
    async (failure) => {
      const memoryAtFailure: Array<string | null> = [];
      const recordFailure = () => memoryAtFailure.push(auth.getCurrentUserId());
      if (failure === 'stable publication') failStablePublication(recordFailure);
      else failReservationFinalization(recordFailure, auth.getCurrentUserId);
      const result = await login(ACCOUNT_B);
      vi.restoreAllMocks();

      expect(memoryAtFailure[0]).toBe(ACCOUNT_B);
      expect(auth.getAuthState()).toMatchObject({ user: { id: ACCOUNT_B }, dataOwnerId: ACCOUNT_B });
      expect(persistedAccounts()).toEqual({ session: ACCOUNT_B, vault: ACCOUNT_B });
      expect(result).toMatchObject({ success: true });
      expect(boundaryPhase()).toBe('pending');

      await restartApp();
      expect(await auth.initialize()).toMatchObject({ isAuthenticated: true, user: { id: ACCOUNT_B } });
      expect(boundaryPhase()).toBe('stable');
    },
  );

  it('returns to the previous account when the switch fails before it was committed', async () => {
    auth.setAccountSwitchTeardown(async () => { throw new Error('test-only teardown failed'); });
    expect(await login(ACCOUNT_B)).toMatchObject({ success: false });
    expect(auth.getCurrentUserId()).toBe(ACCOUNT_A);
    expect(persistedAccounts()).toEqual({ session: ACCOUNT_A, vault: ACCOUNT_A });
  });

  it('repairs a pending boundary for the new owner on a normal refresh', async () => {
    failStablePublication(() => {});
    expect(await login(ACCOUNT_B)).toMatchObject({ success: true });
    vi.restoreAllMocks();
    expect(boundaryPhase()).toBe('pending');
    expect(await auth.refresh()).toBe(true);
    expect(readBoundary()).toMatchObject({ phase: 'stable', ownerId: ACCOUNT_B });
    expect(auth.getAuthState()).toMatchObject({ canEnterApp: true, user: { id: ACCOUNT_B }, dataOwnerId: ACCOUNT_B });
  });

  it('restores the previous owner after teardown fails and the session is reloaded', async () => {
    auth.setAccountSwitchTeardown(async () => { throw new Error('test-only teardown failed'); });
    expect(await login(ACCOUNT_B)).toMatchObject({ success: false });
    expect(auth.getAuthState()).toMatchObject({ user: { id: ACCOUNT_A }, dataOwnerId: ACCOUNT_A, canEnterApp: true });
    expect(persistedAccounts()).toEqual({ session: ACCOUNT_A, vault: ACCOUNT_A });
    await restartApp();
    await auth.initialize();
    expect(readBoundary()).toMatchObject({ phase: 'stable', ownerId: ACCOUNT_A });
  });

  it('continues stable notifications and allows entry when a listener throws after commit', async () => {
    const { onAppSessionStable } = await import('../appSessionState.js');
    const notified: string[] = [];
    const offFailing = onAppSessionStable(() => {
      if (auth.getCurrentUserId() !== ACCOUNT_B) return;
      notified.push('throwing');
      throw new Error('test-only listener failure');
    });
    const offNext = onAppSessionStable(() => {
      if (auth.getCurrentUserId() === ACCOUNT_B) notified.push('next');
    });
    try {
      expect(await login(ACCOUNT_B)).toMatchObject({ success: true });
      expect(auth.getAuthState()).toMatchObject({ canEnterApp: true, user: { id: ACCOUNT_B }, dataOwnerId: ACCOUNT_B });
      expect(notified).toEqual(['throwing', 'next']);
    } finally {
      offNext();
      offFailing();
    }
  });

  it.each(['missing passport ID', 'previous vault', 'vault read error'])(
    'keeps the committed login after publication fails with %s',
    async (scenario) => {
      const vaultPath = path.join(context.root, 'safe-storage', 'cindy_auth_accounts_v1.enc');
      const read = fs.readFileSync.bind(fs);
      const previousVault = read(vaultPath, 'utf8');
      let publicationFailed = false;
      let reads = 0;
      const readAfterFailure = () => {
        reads++;
        if (scenario === 'vault read error') {
          throw Object.assign(new Error('test-only account vault read failed'), { code: 'EIO' });
        }
        return previousVault;
      };
      omitPassport = scenario === 'missing passport ID';
      failStablePublication(() => { publicationFailed = true; });
      vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: never) => {
        if (!omitPassport && publicationFailed && reads === 0 &&
            String(file) === vaultPath) return readAfterFailure();
        return read(file, options);
      }) as typeof fs.readFileSync);
      try {
        const result = await login(ACCOUNT_B);
        vi.restoreAllMocks();
        expect(publicationFailed).toBe(true);
        expect({
          success: result.success,
          live: auth.getCurrentUserId(),
          owner: auth.getAuthState().dataOwnerId,
          ...persistedAccounts(),
          reads,
        }).toEqual({
          success: true,
          live: ACCOUNT_B,
          owner: ACCOUNT_B,
          session: ACCOUNT_B,
          vault: omitPassport ? ACCOUNT_A : ACCOUNT_B,
          reads: 0,
        });
        expect(boundaryPhase()).toBe('pending');
      } finally {
        omitPassport = false;
        vi.restoreAllMocks();
      }
    },
  );

  it('leaves the same saved session and vault as a successful login without a passport ID', async () => {
    const credentials = () => ({
      session: readSecret('cindy_auth_session_v1'),
      vault: readSecret('cindy_auth_accounts_v1'),
    });
    omitPassport = true;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      expect(await login(ACCOUNT_A)).toMatchObject({ success: true });
      expect(await login(ACCOUNT_B)).toMatchObject({ success: true });
      expect(persistedAccounts()).toEqual({ session: ACCOUNT_B, vault: ACCOUNT_A });
      expect(boundaryPhase()).toBe('stable');
      const normal = credentials();

      expect(await login(ACCOUNT_A)).toMatchObject({ success: true });
      const failed = vi.fn();
      failStablePublication(failed);
      const result = await login(ACCOUNT_B);
      expect(failed).toHaveBeenCalled();
      expect(result).toMatchObject({ success: true });
      expect(auth.getAuthState()).toMatchObject({ user: { id: ACCOUNT_B }, dataOwnerId: ACCOUNT_B });
      expect(credentials()).toEqual(normal);
      expect(boundaryPhase()).toBe('pending');
    } finally {
      omitPassport = false;
    }
  });
});
