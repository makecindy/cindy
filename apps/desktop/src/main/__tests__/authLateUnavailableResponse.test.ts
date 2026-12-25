import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../authCredentialKeys';

const runtime = vi.hoisted(() => ({
  userData: `${process.env.TMPDIR ?? process.env.TEMP ?? '/tmp'}/cindy-auth-late-${process.pid}`,
  fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  sent: vi.fn(),
  loadEndpoints: vi.fn<(realm: string) => Promise<void>>(),
  instance: null as { authProtocol: string } | null,
  rotate: vi.fn(),
  claimNamespace: vi.fn<() => Promise<void>>(),
  lockTails: new Map<string, Promise<void>>(),
}));

vi.mock('electron', async (importOriginal) => {
  const original = await importOriginal<typeof import('electron')>();
  return {
    ...original,
    app: Object.assign(original.app, { getPath: () => runtime.userData }),
    net: { fetch: runtime.fetch },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (value: string) => Buffer.from(value, 'utf8'),
      decryptString: (value: Buffer) => value.toString('utf8'),
    },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: runtime.sent } }] },
  };
});
vi.mock('../clientEndpointsService.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../clientEndpointsService.js')>()),
  activateClientEndpointRealm: () => undefined,
  getClientEndpoint: () => 'https://service.example.invalid',
  getClientEndpointForRealm: () => 'https://auth.example.invalid',
  loadClientEndpointsForRealm: runtime.loadEndpoints,
}));
vi.mock('../instance-runtime/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../instance-runtime/config.js')>()),
  getInstanceConfig: () => runtime.instance,
}));
vi.mock('../instance-runtime/host.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../instance-runtime/host.js')>()),
  acknowledgeInstanceLogin: () => undefined,
  instanceAuthReady: () => true,
  assertInstanceAuthMutationAllowed: () => undefined,
  getInstanceSession: () => ({ rotate: runtime.rotate }),
}));
vi.mock('../ownerNamespaceMigration.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../ownerNamespaceMigration.js')>();
  return {
    ...original,
    claimLegacyOwnerNamespace: async (...args: Parameters<typeof original.claimLegacyOwnerNamespace>) => {
      await runtime.claimNamespace();
      return original.claimLegacyOwnerNamespace(...args);
    },
  };
});
vi.mock('../device-link/crossProcessLock.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../device-link/crossProcessLock.js')>();
  const withQueuedLock: typeof original.withCrossProcessLock = async (lockPath, options, task, signal) => {
    const previous = runtime.lockTails.get(lockPath);
    let unlock!: () => void;
    runtime.lockTails.set(lockPath, new Promise<void>((done) => { unlock = done; }));
    await previous;
    try {
      signal?.throwIfAborted();
      options.beforeAttempt?.();
      return await task({ held: true });
    } finally {
      unlock();
    }
  };
  return { ...original, withCrossProcessLock: withQueuedLock, withSecurityBoundaryLock: withQueuedLock };
});
vi.mock('../updateService', () => ({
  clearReloginFlag: () => undefined,
  enableUncustomizedBetaChannel: async () => undefined,
  readReloginFlag: () => null,
}));

import * as auth from '../authManager';
import { uploadPublicAsset } from '../ossPublicUpload';
import { createServerApiClient } from '../serverApiClient';

const RECHECK_DELAY_MS = 60_000;
const RENEWAL_DELAY_MS = 6_900_000;

type Account = 'a' | 'b';

const membership = (account: Account) => ({
  id: `member-${account}`, passportId: `passport-${account}`, kind: 'personal', role: 'owner',
  displayName: `Account ${account}`, avatarUrl: null, email: `${account}@example.invalid`,
  orgId: null, orgName: null, orgLogoUrl: null,
});
const metadata = (account: Account) => {
  const { id, ...rest } = membership(account);
  return { ...rest, membershipId: id };
};
const claims = () => {
  const iat = Math.floor(Date.now() / 1000);
  return Buffer.from(JSON.stringify({ iat, exp: iat + 7_200 })).toString('base64url');
};
const pair = (account: Account, version: number) => ({
  accessToken: `access-${account}-${version}.${claims()}.signature`,
  refreshToken: `refresh-${account}-${version}`,
  membership: membership(account),
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unavailable = () => json({ error: { code: 'ACCOUNT_UNAVAILABLE', message: 'unavailable' } }, 401);

function deferred<T = Response>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const secretPath = (key: string) => path.join(runtime.userData, 'safe-storage', `${key}.enc`);

function writeSecret(key: string, value: unknown): void {
  fs.mkdirSync(path.dirname(secretPath(key)), { recursive: true });
  fs.writeFileSync(secretPath(key), Buffer.from(JSON.stringify(value)).toString('base64'));
}

function readSecret(key: string): any {
  if (!fs.existsSync(secretPath(key))) return null;
  return JSON.parse(Buffer.from(fs.readFileSync(secretPath(key), 'utf8'), 'base64').toString('utf8'));
}

describe('late ACCOUNT_UNAVAILABLE responses', () => {
  const realm = auth.getActiveAuthRealm();
  let versions: Record<Account, number>;
  let overrides: Map<string, (init: RequestInit) => Promise<Response>>;

  const key = (account: Account) => JSON.stringify([realm, `member-${account}`]);
  const savedAccounts = () => Object.keys(readSecret(AUTH_ACCOUNT_VAULT_KEY)?.resources ?? {}).sort();
  const expiredNotices = () => runtime.sent.mock.calls.filter(([channel]) => channel === 'auth:session-expired').length;
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await auth.waitForSessionInvalidation();
  };
  const sentRefreshTokens = () => runtime.fetch.mock.calls
    .filter(([url]) => url.includes('/api/auth/refresh'))
    .map(([, init]) => JSON.parse(String(init?.body)).refreshToken);
  const hold = (route: string) => {
    const arrived = deferred<void>();
    const answer = deferred();
    overrides.set(route, () => {
      arrived.resolve();
      return answer.promise;
    });
    return { arrived: arrived.promise, resolve: answer.resolve };
  };
  const startHeldRefresh = async () => {
    const late = hold('/api/auth/refresh');
    const pending = auth.refresh();
    await late.arrived;
    overrides.delete('/api/auth/refresh');
    return { late, pending };
  };
  const failSwitch = async () => {
    auth.setAccountSwitchTeardown(async () => { throw new Error('teardown failed'); });
    await expect(auth.switchSavedAccount(key('b'))).rejects.toThrow('teardown failed');
    auth.setAccountSwitchTeardown(async () => undefined);
  };
  const expectOneRecheckOfA = async (delay: number) => {
    const sent: string[] = [];
    const answer = deferred();
    overrides.set('/api/auth/refresh', (init) => {
      sent.push(JSON.parse(String(init.body)).refreshToken);
      return answer.promise;
    });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sent).toEqual([]);
    expect(auth.getCurrentUserId()).toBe('member-a');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([expect.stringMatching(/^refresh-a-/)]);
    const recheck = auth.refresh();
    answer.resolve(unavailable());
    await expect(recheck).resolves.toBe(false);
    await auth.waitForSessionInvalidation();
    expect(auth.getCurrentUserId()).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * RENEWAL_DELAY_MS);
    expect(sent).toHaveLength(1);
    expect(savedAccounts()).toEqual([key('b')]);
    expect(expiredNotices()).toBe(1);
  };
  const expectSignedIn = (account: Account) => {
    expect(auth.getCurrentUserId()).toBe(`member-${account}`);
    expect(auth.getAccessToken()).toMatch(new RegExp(`^access-${account}-`));
    expect(readSecret(AUTH_SESSION_KEY).refreshToken).toMatch(new RegExp(`^refresh-${account}-`));
    expect(readSecret(AUTH_ACCOUNT_VAULT_KEY).activeAccountKey).toBe(key(account));
    expect(expiredNotices()).toBe(0);
  };

  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    runtime.lockTails.clear();
    runtime.sent.mockReset();
    runtime.loadEndpoints.mockReset().mockResolvedValue(undefined);
    runtime.claimNamespace.mockReset().mockResolvedValue(undefined);
    auth.setAccountSwitchTeardown(async () => undefined);
    versions = { a: 1, b: 1 };
    overrides = new Map();
    runtime.fetch.mockReset().mockImplementation(async (url, init = {}) => {
      const route = new URL(url).pathname;
      const override = overrides.get(route);
      if (override) return override(init);
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (route === '/api/auth/refresh') {
        const account = String(body.refreshToken).split('-')[1] as Account;
        return json(pair(account, ++versions[account]));
      }
      if (route === '/api/auth/providers') {
        return json({ region: realm, attribution: 'email', email: true, phone: false, social: [] });
      }
      if (route === '/api/auth/email/verify-code') return json({ status: 'ok', ...pair('a', ++versions.a) });
      return json({}, 404);
    });
    auth.setAuthSessionTeardown(async () => undefined);
    auth.setProjectionRepairTeardown(async () => undefined);
    const saved = (account: Account) => ({
      realm, refreshToken: `refresh-${account}-1`, metadata: metadata(account), lastUsedAt: 1,
    });
    writeSecret(AUTH_ACCOUNT_VAULT_KEY, {
      version: 1, activeAccountKey: null, resources: { [key('a')]: saved('a'), [key('b')]: saved('b') }, passports: {},
    });
    await auth.switchSavedAccount(key('a'));
    expectSignedIn('a');
  });

  afterEach(async () => {
    runtime.instance = null;
    overrides.clear();
    await auth.waitForSessionInvalidation();
    while (auth.getCurrentUserId()) await auth.logout();
    auth.dispose();
    for (const secret of [AUTH_SESSION_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY]) {
      fs.rmSync(secretPath(secret), { force: true });
      fs.rmSync(`${secretPath(secret)}.bak`, { force: true });
    }
    vi.mocked(Math.random).mockRestore();
    vi.useRealTimers();
  });

  afterAll(() => fs.rmSync(runtime.userData, { recursive: true, force: true }));

  it('keeps the next account signed in when the previous refresh is rejected late', async () => {
    const { late, pending } = await startHeldRefresh();
    await auth.switchSavedAccount(key('b'));
    expectSignedIn('b');
    late.resolve(unavailable());
    await expect(pending).resolves.toBe(false);
    await settle();
    expectSignedIn('b');
    expect(savedAccounts()).toContain(key('b'));
  });

  it('does not rebind a refresh that was still loading its region to the next account', async () => {
    const loading = deferred();
    const otherRealm = realm === 'cn' ? 'global' : 'cn';
    runtime.loadEndpoints.mockImplementation(async (target) => {
      if (target === otherRealm) await loading.promise;
    });
    writeSecret(AUTH_SESSION_KEY, { version: 1, realm: otherRealm, refreshToken: 'refresh-x-1' });
    const pending = auth.refresh();
    await auth.switchSavedAccount(key('b'));
    const rejected = vi.fn(async () => unavailable());
    overrides.set('/api/auth/refresh', rejected);
    loading.resolve(json({}));
    await expect(pending).resolves.toBe(false);
    await settle();
    expect(rejected).toHaveBeenCalledOnce();
    expectSignedIn('b');
    expect(savedAccounts()).toContain(key('b'));
  });

  it.each([1, 2])('rechecks and signs out the current account after %i failed switches hid its rejection', async (failures) => {
    const { late, pending } = await startHeldRefresh();
    await failSwitch();
    late.resolve(unavailable());
    await expect(pending).resolves.toBe(false);
    for (let attempt = 1; attempt < failures; attempt += 1) await failSwitch();
    expectSignedIn('a');
    await expectOneRecheckOfA(RECHECK_DELAY_MS);
  });

  describe('while the next login is still committing', () => {
    let refreshTokens: string[];
    let release: ReturnType<typeof deferred<Response>>;

    const answerRefresh = (response: () => Response | Promise<Response>) => {
      overrides.set('/api/auth/refresh', async (init) => {
        refreshTokens.push(JSON.parse(String(init.body)).refreshToken);
        return response();
      });
    };
    const beginSwitch = async (duringTeardown = async () => undefined as unknown) => {
      overrides.delete('/api/auth/refresh');
      const paused = deferred<string>();
      auth.setAccountSwitchTeardown(async () => {
        await duringTeardown();
        paused.resolve('paused');
        const outcome = await release.promise;
        if (!outcome.ok) throw new Error('teardown failed');
      });
      const result = auth.switchSavedAccount(key('b')).then(() => null, (error: Error) => error.message);
      await expect(Promise.race([paused.promise, result])).resolves.toBe('paused');
      expect(readSecret(AUTH_SESSION_KEY).refreshToken).toMatch(/^refresh-b-/);
      return {
        finish: async (succeeds: boolean) => {
          release.resolve(json({}, succeeds ? 200 : 500));
          const outcome = await result;
          auth.setAccountSwitchTeardown(async () => undefined);
          release = deferred();
          return outcome;
        },
      };
    };
    const scheduleRetry = async () => {
      answerRefresh(() => json({}, 503));
      await expect(auth.refresh()).resolves.toBe(false);
      expect(refreshTokens).toEqual([expect.stringMatching(/^refresh-a-/)]);
      refreshTokens = [];
    };

    beforeEach(() => {
      refreshTokens = [];
      release = deferred();
    });

    afterEach(() => release.resolve(json({})));

    it('sends the retry exactly when it falls due without a login in the way', async () => {
      await scheduleRetry();
      await expectOneRecheckOfA(RECHECK_DELAY_MS);
    });

    it('leaves a retry that falls due to the login once it succeeds', async () => {
      await scheduleRetry();
      const login = await beginSwitch();
      answerRefresh(unavailable);
      await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
      expect(refreshTokens).toEqual([]);
      expect(auth.getCurrentUserId()).toBe('member-a');
      await expect(login.finish(true)).resolves.toBeNull();
      const renewal = deferred();
      answerRefresh(() => renewal.promise);
      await vi.advanceTimersByTimeAsync(RENEWAL_DELAY_MS - RECHECK_DELAY_MS - 1);
      expect(refreshTokens).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshTokens).toEqual([expect.stringMatching(/^refresh-b-/)]);
      const renewed = auth.refresh();
      renewal.resolve(json(pair('b', ++versions.b)));
      await expect(renewed).resolves.toBe(true);
      expect(refreshTokens).toHaveLength(1);
      expectSignedIn('b');
      expect(savedAccounts()).toEqual([key('a'), key('b')]);
    });

    it.each([1, 2])('rechecks the original account once after %i failed logins outlast its retry', async (failures) => {
      await scheduleRetry();
      for (let attempt = 0; attempt < failures; attempt += 1) {
        const login = await beginSwitch();
        answerRefresh(unavailable);
        await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
        expect(refreshTokens).toEqual([]);
        await expect(login.finish(false)).resolves.toBe('teardown failed');
        expect(refreshTokens).toEqual([]);
        expectSignedIn('a');
      }
      await expectOneRecheckOfA(RECHECK_DELAY_MS);
    });

    it('resumes a routine renewal that fell due during a failed login', async () => {
      await expect(auth.refresh()).resolves.toBe(true);
      const login = await beginSwitch();
      answerRefresh(unavailable);
      await vi.advanceTimersByTimeAsync(RENEWAL_DELAY_MS);
      expect(refreshTokens).toEqual([]);
      await expect(login.finish(false)).resolves.toBe('teardown failed');
      expect(refreshTokens).toEqual([]);
      expectSignedIn('a');
      await expectOneRecheckOfA(RECHECK_DELAY_MS);
    });

    it('answers a renewal requested by the login teardown without waiting for the one in flight', async () => {
      runtime.fetch.mockClear();
      const { late, pending } = await startHeldRefresh();
      const requested = vi.fn();
      const login = await beginSwitch(async () => requested(await auth.refresh({ serverRejectedToken: true })));
      expect(requested).toHaveBeenCalledExactlyOnceWith(false);
      late.resolve(json(pair('a', 9)));
      await expect(login.finish(true)).resolves.toBeNull();
      await expect(pending).resolves.toBe(false);
      expect(sentRefreshTokens()).toEqual([expect.stringMatching(/^refresh-a-/), 'refresh-b-1']);
      expectSignedIn('b');
    });

    it.each([true, false])('does not let a rejected request from the original account interrupt the login (succeeds=%s)', async (succeeds) => {
      await expect(auth.refresh()).resolves.toBe(true);
      const login = await beginSwitch();
      overrides.set('/api/me/profile', async () => unavailable());
      await expect(auth.updateServerProfile({ displayName: 'Renamed' })).resolves.toMatchObject({ ok: false, status: 401 });
      await expect(login.finish(succeeds)).resolves.toBe(succeeds ? null : 'teardown failed');
      expectSignedIn(succeeds ? 'b' : 'a');
      expect(savedAccounts()).toEqual([key('a'), key('b')]);
      if (!succeeds) await expectOneRecheckOfA(RENEWAL_DELAY_MS);
    });

    it('sends nothing more after the session ends during the login', async () => {
      await scheduleRetry();
      const login = await beginSwitch();
      answerRefresh(unavailable);
      const endedEarly = vi.fn();
      const ended = auth.invalidateSession('account-unavailable');
      void ended.then(endedEarly);
      await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
      expect(endedEarly).not.toHaveBeenCalled();
      await expect(login.finish(true)).resolves.not.toBeNull();
      await ended;
      await vi.advanceTimersByTimeAsync(2 * RENEWAL_DELAY_MS);
      expect(refreshTokens).toEqual([]);
      expect(auth.getCurrentUserId()).toBeNull();
    });
  });

  it('never sends the next account credential from a refresh that lost its session', async () => {
    const { late, pending } = await startHeldRefresh();
    await auth.switchSavedAccount(key('b'));
    const stray = vi.fn(async () => unavailable());
    overrides.set('/api/auth/refresh', stray);
    late.resolve(json({ error: { code: 'INVALID_REFRESH_TOKEN', message: 'invalid' } }, 401));
    await vi.advanceTimersByTimeAsync(RECHECK_DELAY_MS);
    await expect(pending).resolves.toBe(false);
    await settle();
    expect(stray).not.toHaveBeenCalled();
    expectSignedIn('b');
  });

  it('keeps a same-account login whose commit overlapped a request with the old token', async () => {
    const late = deferred();
    const claiming = deferred<void>();
    const committing = deferred<void>();
    await auth.beginAddAccountLogin();
    runtime.claimNamespace.mockImplementation(() => {
      claiming.resolve();
      return committing.promise;
    });
    const login = auth.dispatchLoginAction({
      type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '000000',
    });
    await claiming.promise;
    const oldToken = auth.getAccessToken();
    overrides.set('/api/me/profile', () => late.promise);
    const pending = auth.updateServerProfile({ displayName: 'Renamed' });
    committing.resolve();
    await expect(login).resolves.toMatchObject({ success: true });
    expect(auth.getAccessToken()).not.toBe(oldToken);
    late.resolve(unavailable());
    await pending;
    await settle();
    expectSignedIn('a');
    expect(savedAccounts()).toContain(key('a'));
  });

  it('replays a managed instance request after its fixed account rotates', async () => {
    runtime.instance = { authProtocol: 'resource-v1' };
    runtime.rotate.mockReset().mockImplementation(async () => pair('a', ++versions.a));
    const tokens: Array<string | null> = [];
    overrides.set('/api/resource', async (init) => {
      tokens.push(new Headers(init.headers).get('authorization'));
      return tokens.length === 1
        ? json({ error: { code: 'TOKEN_EXPIRED', message: 'expired' } }, 401)
        : json({ value: 'ready' });
    });
    const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const serverApiFetch = createServerApiClient({ fetch: runtime.fetch as typeof fetch, locale: () => 'en', auth, log });
    await expect(serverApiFetch('/api/resource', { baseUrl: 'https://service.example.invalid' }))
      .resolves.toEqual({ value: 'ready' });
    expect(runtime.rotate).toHaveBeenCalledOnce();
    expect(tokens).toHaveLength(2);
    expect(tokens[1]).toBe(`Bearer ${auth.getAccessToken()}`);
    expect(tokens[1]).not.toBe(tokens[0]);
  });

  it.each([true, false])('applies an avatar upload rejection only to the account that sent it (switched=%s)', async (switched) => {
    const file = ts.createSourceFile('bootstrap.ts',
      fs.readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    let source = '';
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText(file) === 'uploadAvatar') source = node.initializer.getText(file);
      else ts.forEachChild(node, visit);
    };
    visit(file);
    const upload = new Function('authManager', 'uploadPublicAsset', 'net', 'getClientEndpoint', 'publicUploadLog',
      ts.transpileModule(`return (${source});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    )(auth, uploadPublicAsset, { fetch: runtime.fetch }, () => 'https://oss.example.invalid', { warn: vi.fn() });
    const late = deferred();
    overrides.set('/api/oss/presign-put', () => late.promise);
    const pending = upload({ buffer: new Uint8Array([1]), mimeType: 'image/png' });
    if (switched) await auth.switchSavedAccount(key('b'));
    late.resolve(unavailable());
    await expect(pending).resolves.toMatchObject({ ok: false, status: 401 });
    await settle();
    if (switched) expectSignedIn('b');
    else expect(auth.getCurrentUserId()).toBeNull();
  });

  it('keeps the next account signed in when the previous profile update is rejected late', async () => {
    const late = deferred();
    overrides.set('/api/me/profile', () => late.promise);
    const pending = auth.updateServerProfile({ displayName: 'Renamed' });
    await auth.switchSavedAccount(key('b'));
    late.resolve(unavailable());
    await expect(pending).resolves.toEqual({ ok: false, status: 401, code: 'ACCOUNT_UNAVAILABLE' });
    await settle();
    expectSignedIn('b');
    expect(savedAccounts()).toEqual([key('a'), key('b')]);
  });

  it('keeps the next account signed in when revoking the logged-out account is rejected', async () => {
    const revoke = hold('/api/auth/logout');
    await auth.logout();
    await revoke.arrived;
    revoke.resolve(unavailable());
    await settle();
    expectSignedIn('b');
    expect(savedAccounts()).toEqual([key('b')]);
  });

  it('keeps a renewed login to the same account when its earlier response is rejected late', async () => {
    const late = deferred();
    overrides.set('/api/me/profile', () => late.promise);
    const pending = auth.updateServerProfile({ displayName: 'Renamed' });
    await auth.switchSavedAccount(key('b'));
    await auth.logout();
    if (auth.getCurrentUserId()) await auth.logout();
    expect(auth.getCurrentUserId()).toBeNull();
    await auth.getLoginState();
    const login = await auth.dispatchLoginAction({
      type: 'verify-code', kind: 'email', identifier: 'a@example.invalid', code: '000000',
    });
    expect(login).toMatchObject({ success: true });
    expectSignedIn('a');
    late.resolve(unavailable());
    await pending;
    await settle();
    expectSignedIn('a');
    expect(savedAccounts()).toContain(key('a'));
  });

  it.each(['refresh', 'profile update', 'profile update after a routine renewal'])('signs the current account out once when it is unavailable during a %s', async (kind) => {
    const late = deferred();
    if (kind === 'refresh') {
      overrides.set('/api/auth/refresh', async () => unavailable());
      await expect(auth.refresh()).resolves.toBe(false);
    } else {
      overrides.set('/api/me/profile', () => late.promise);
      const pending = auth.updateServerProfile({ displayName: 'Renamed' });
      if (kind.endsWith('renewal')) await expect(auth.refresh()).resolves.toBe(true);
      late.resolve(unavailable());
      await pending;
    }
    await settle();
    expect(auth.getCurrentUserId()).toBeNull();
    expect(auth.getAccessToken()).toBeNull();
    expect(readSecret(AUTH_SESSION_KEY)).toBeNull();
    expect(savedAccounts()).toEqual([key('b')]);
    expect(expiredNotices()).toBe(1);
  });
});
