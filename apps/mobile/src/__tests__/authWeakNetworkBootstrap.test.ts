import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('auth weak-network bootstrap', () => {
  const authSource = readFileSync(
    resolve(process.cwd(), 'src/auth/AuthContext.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('bootstrap 只在会话 realm 端点激活后用本地痕迹恢复登录视图', () => {
    expect(authSource).toContain(
      'if (storedSession && cachedUser && cachedProfileMatchesActiveAccount) {',
    );
    expect(authSource).toContain('userRef.current = cachedUser;');
    expect(authSource).toContain('setUser(cachedUser);');
    const restoreStart = authSource.indexOf(
      'if (storedSession && cachedUser && cachedProfileMatchesActiveAccount) {',
    );
    const restoreEnd = authSource.indexOf(
      'return { did, hasSession:',
      restoreStart,
    );
    const restoreBody = authSource.slice(restoreStart, restoreEnd);
    const loadRealmAt = restoreBody.indexOf(
      'await loadMobileEndpointsForRealm(storedSession.realm);',
    );
    const activateRealmAt = restoreBody.indexOf(
      'activateMobileSessionRealm(storedSession.realm);',
    );
    const publishUserAt = restoreBody.indexOf('setUser(cachedUser);');
    const publishOwnerAt = restoreBody.indexOf('setMobileAuthOwner(cachedUser.id, storedSession.realm);');
    expect(loadRealmAt).toBeGreaterThanOrEqual(0);
    expect(activateRealmAt).toBeGreaterThan(loadRealmAt);
    expect(publishOwnerAt).toBeGreaterThan(activateRealmAt);
    expect(publishUserAt).toBeGreaterThan(publishOwnerAt);
    expect(authSource).toContain(
      'persistedAccountVault?.activeAccountKey === cachedAccountKey',
    );
    expect(authSource).toContain('cachedProfile?.accountKey === cachedAccountKey');
    expect(authSource).toContain(
      'writeCachedUserProfile(cachedUser, cachedAccountKey)',
    );
    expect(authSource).not.toContain('await refresh(did).catch(() => null)');
    expect(authSource).toMatch(
      /await awaitAuthStartupGate\(\s*refresh\(did\),\s*AUTH_STARTUP_GATE_TIMEOUT_MS,?\s*\)/,
    );
    const startupGateStart = authSource.indexOf('function awaitAuthStartupGate<T>(');
    const startupGateEnd = authSource.indexOf('\n}\n', startupGateStart);
    expect(startupGateStart).toBeGreaterThanOrEqual(0);
    expect(startupGateEnd).toBeGreaterThan(startupGateStart);
    const startupGateBody = authSource.slice(startupGateStart, startupGateEnd);
    expect(startupGateBody).toContain('timedOut = true;');
    expect(startupGateBody).toContain('resolve(null);');
    expect(startupGateBody).not.toMatch(/abort/i);
  });

  it('publishes the auth-owner generation before every user snapshot change', () => {
    const applyUserStart = authSource.indexOf('const applyUser = useCallback');
    const applyUserEnd = authSource.indexOf('\n  );', applyUserStart);
    const applyUserBody = authSource.slice(applyUserStart, applyUserEnd);
    expect(applyUserBody.indexOf('setMobileAuthOwner(next?.id, activeAuthRealmRef.current);'))
      .toBeLessThan(applyUserBody.indexOf('setUser(next);'));
    expect(applyUserBody).toContain(
      'accountVaultKey(activeAuthRealmRef.current, next.id)',
    );
    expect(applyUserBody).toContain(
      'writeCachedUserProfile(next, profileAccountKey)',
    );

  });

  it('isAuthenticated 以 user 为准,token 未刷到时不闪回登录页', () => {
    expect(authSource).toContain('isAuthenticated: user !== null');
    expect(authSource).not.toContain(
      'isAuthenticated: accessToken !== null && user !== null',
    );
  });

  it('已发布或因 realm 清单失败而延迟的降级会话都会自愈', () => {
    expect(authSource).toMatch(
      /const hasRecoverableSession\s*=\s*user !== null \|\| deferredSessionRecovery;/,
    );
    expect(authSource).toMatch(
      /if \(\s*!initialized \|\|\s*accessToken \|\|\s*!hasRecoverableSession \|\|\s*sessionRecoverySuspendedRef\.current\s*\)\s*return;/,
    );
    expect(authSource).toContain(
      'const delay = Math.min(5_000 * 2 ** attempt, 60_000);',
    );
  });

  it('用户开始新登录后立即停止旧会话自愈，迟到 refresh 也不能抢回界面', () => {
    expect(authSource).toContain(
      'const sessionRecoverySuspendedRef = useRef(false);',
    );
    expect(authSource).toContain('authGenerationRef.current += 1;');
    const dispatchStart = authSource.indexOf(
      'const dispatchLoginAction = useCallback',
    );
    const dispatchBody = authSource.slice(
      dispatchStart,
      authSource.indexOf(
        'const clearLocalSession = useCallback',
        dispatchStart,
      ),
    );
    expect(dispatchBody).toMatch(
      /action: MobileLoginAction[\s\S]*suspendSessionRecoveryForLogin\(\);[\s\S]*loginActionInFlightRef/,
    );
    const healStart = authSource.indexOf(
      'useEffect(() => {\n    const hasRecoverableSession =',
    );
    const healEnd = authSource.indexOf('\n  useEffect(() => {', healStart + 1);
    expect(healStart).toBeGreaterThanOrEqual(0);
    expect(healEnd).toBeGreaterThan(healStart);
    const healBody = authSource.slice(healStart, healEnd);
    expect(healBody).toContain('sessionRecoverySuspendedRef.current');
    expect(healBody).toContain(
      'if (cancelled || sessionRecoverySuspendedRef.current) return;',
    );
  });

  it('旧 refresh 的 realm 清单迟到时，必须先检查 generation 再激活区域', () => {
    const refreshStart = authSource.indexOf('const refresh = useCallback');
    const refreshBody = authSource.slice(
      refreshStart,
      authSource.indexOf('\n  useEffect(() => {', refreshStart),
    );
    const reconcileAt = refreshBody.indexOf(
      'reconcileMobileActiveAuthSession({',
    );
    const readCandidatesAt = refreshBody.indexOf(
      'const refreshCandidates = reconciledAuth.refreshCandidates;',
      reconcileAt,
    );
    const emptyCandidatesAt = refreshBody.indexOf(
      'if (refreshCandidates.length === 0) {',
      readCandidatesAt,
    );
    const loadRealmAt = refreshBody.indexOf(
      'await loadMobileEndpointsForRealm(candidate.realm);',
      emptyCandidatesAt,
    );
    const requestRefreshAt = refreshBody.indexOf(
      'pair = await authClientFor(did, candidate.realm).refresh(',
      loadRealmAt,
    );
    const activateRealmAt = refreshBody.indexOf(
      'activateMobileSessionRealm(session.realm);',
      requestRefreshAt,
    );
    const guards = [
      ...refreshBody.matchAll(
        /if \(authGenerationRef\.current !== generation\) return null;/g,
      ),
    ].map((match) => match.index);

    expect(reconcileAt).toBeGreaterThanOrEqual(0);
    expect(readCandidatesAt).toBeGreaterThan(reconcileAt);
    expect(
      guards.some(
        (index) => index > readCandidatesAt && index < emptyCandidatesAt,
      ),
    ).toBe(true);
    expect(loadRealmAt).toBeGreaterThan(emptyCandidatesAt);
    expect(
      guards.some((index) => index > loadRealmAt && index < requestRefreshAt),
    ).toBe(true);
    expect(activateRealmAt).toBeGreaterThan(requestRefreshAt);
  });

  it('换账号或区域时先用旧会话撤销旧区域推送，再激活新区域', () => {
    const teardownStart = authSource.indexOf(
      'const clearAccountScopedRuntimeForSwitch = useCallback',
    );
    const teardownBody = authSource.slice(
      teardownStart,
      authSource.indexOf('\n  const clearAuthError', teardownStart),
    );
    const acceptStart = authSource.indexOf('const acceptOutcome = useCallback');
    const acceptBody = authSource.slice(
      acceptStart,
      authSource.indexOf('const refresh = useCallback', acceptStart),
    );
    const teardownAt = acceptBody.indexOf(
      'await clearAccountScopedRuntimeForSwitch();',
    );
    const activateAt = acceptBody.indexOf(
      'activateMobileSessionRealm(committedRealm);',
    );
    expect(teardownBody).toContain('unregisterPushTokenBestEffort(');
    expect(teardownBody).toContain('accessTokenRef.current');
    expect(teardownBody).toContain('activeAuthRealmRef.current');
    expect(acceptBody).toContain(
      'const previousRealm = activeAuthRealmRef.current;',
    );
    expect(teardownAt).toBeGreaterThanOrEqual(0);
    expect(activateAt).toBeGreaterThan(teardownAt);
  });

  it('登出与凭证失效仍会清掉用户资料快照(applyUser(null))', () => {
    expect(authSource).toContain('setToken(null);\n    applyUser(null);');
    expect(authSource).toContain('updateLoginState(null);');
  });

  it('初始化会清理所有旧飞书登录痕迹,不复活旧账号资料', () => {
    const bootstrapStart = authSource.indexOf('useEffect(() => {');
    const bootstrapEnd = authSource.indexOf(
      'useEffect(() => {\n    const hasRecoverableSession =',
      bootstrapStart,
    );
    expect(bootstrapStart).toBeGreaterThanOrEqual(0);
    expect(bootstrapEnd).toBeGreaterThan(bootstrapStart);
    const bootstrap = authSource.slice(bootstrapStart, bootstrapEnd);
    expect(bootstrap).toContain('deleteSecureItem(LEGACY_REFRESH_TOKEN_KEY)');
    expect(bootstrap).toContain('deleteSecureItem(LEGACY_PENDING_OAUTH_KEY)');
    expect(bootstrap).toContain('deleteSecureItem(LEGACY_USER_PROFILE_KEY)');
  });
});

describe("pushNotificationsRealm.test.ts call-site contracts", () => {
it('re-registers the restored owner after an account-switch rollback', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/notifications/PushNotificationsBridge.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const registrationStart = source.indexOf(
      'if (!auth.initialized || !auth.isAuthenticated || !pushAccountId) return;',
    );
    const registrationEnd = source.indexOf(
      'if (!auth.initialized || !auth.isAuthenticated) return;',
      registrationStart,
    );
    expect(registrationStart).toBeGreaterThanOrEqual(0);
    expect(registrationEnd).toBeGreaterThan(registrationStart);
    const registrationBody = source.slice(registrationStart, registrationEnd);

    expect(registrationBody).toContain('auth.accountGeneration');
    expect(registrationBody).toContain('syncPushRegistration(');
  });
});
