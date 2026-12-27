import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('passive shared-userData instance auth isolation', () => {
  const authSource = readFileSync(
    resolve(process.cwd(), 'src/main/authManager.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const bootstrapSource = readFileSync(
    resolve(process.cwd(), 'src/main/bootstrap-electron.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const authAdapterSource = readFileSync(
    resolve(process.cwd(), 'src/main/maker-host/auth-adapters.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const sharedSkillsCoreSource = readFileSync(
    resolve(process.cwd(), 'src/main/maker-host/sharedGlobalSkillsPreparationCore.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  const sliceBody = (startAnchor: string, endAnchor: string): string => {
    const start = authSource.indexOf(startAnchor);
    expect(start, `anchor not found: ${startAnchor}`).toBeGreaterThan(-1);
    const end = authSource.indexOf(endAnchor, start);
    expect(end, `end anchor not found: ${endAnchor}`).toBeGreaterThan(start);
    return authSource.slice(start, end);
  };

  it('判定复用启动期已落地的 XDT_PASSIVE_SHARED_USER_DATA,且 packaged 无条件排除', () => {
    const body = sliceBody('function isPassiveSharedUserDataInstance(): boolean {', '\n}\n');

    expect(body).toContain('!app.isPackaged');
    expect(body).toContain("process.env.XDT_PASSIVE_SHARED_USER_DATA === '1'");
    expect(body).not.toContain('XDT_ISOLATED');
  });

  it('DEVICE_MISMATCH 只登出本进程,不删磁盘 refresh token', () => {
    expect(authSource).toContain("action.kind === 'foreign-device'");
    expect(authSource).toContain(
      'cold-start refresh: DEVICE_MISMATCH — this process starts logged out and keeps the persisted refresh token',
    );
    expect(authSource).toContain(
      'runtime refresh: DEVICE_MISMATCH — expiring this process and keeping the persisted refresh token',
    );
    const runtimeIdx = authSource.indexOf(
      'runtime refresh: DEVICE_MISMATCH — expiring this process and keeping the persisted refresh token',
    );
    const preserveIdx = authSource.indexOf('preservePersistedRefreshToken: true', runtimeIdx);
    expect(preserveIdx).toBeGreaterThan(runtimeIdx);
    expect(authSource).toContain('let foreignDeviceLocalSignOut = false');
    expect(authSource).toContain('foreignDeviceLocalSignOut = true');
    expect(authSource).toContain('if (foreignDeviceLocalSignOut) {');
  });

  it('clearAuth:passive 共享实例不删磁盘 refresh token', () => {
    const body = sliceBody('function clearAuth(', 'commitActiveAppSession');

    const guardIdx = body.indexOf('if (!opts.preservePersistedRefreshToken) {');
    const passiveIdx = body.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(passiveIdx).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(passiveIdx);
    expect(body.indexOf('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      passiveIdx,
    );
    expect(body.indexOf('removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      passiveIdx,
    );
    expect(body.indexOf('removeSafe(LEGACY_REFRESH_TOKEN_KEY);')).toBeGreaterThan(passiveIdx);
  });

  it('logout:passive 共享实例不切号或调服务端登出(会连坐作废 primary 的 device token)', () => {
    const body = sliceBody('export async function logout(): Promise<void> {', '\n}\n');

    const guardIdx = body.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(body.indexOf('await switchSavedAccount(')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('await mutateAuthAccountVault(')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('revokeLoggedOutAccountBestEffort({')).toBeGreaterThan(guardIdx);

    const revokeBody = sliceBody('function revokeLoggedOutAccountBestEffort(', '\n}\n');
    expect(revokeBody).toContain("apiFetch('/api/auth/logout'");
  });

  it('续期节奏不设闸门:passive 照常排 timer,否则 access token 过期后无自愈路径', () => {
    const scheduleBody = sliceBody('function scheduleRefresh(token: string): void {', '\n}\n');
    expect(scheduleBody).not.toContain('if (isPassiveSharedUserDataInstance()) {');
    expect(scheduleBody).toContain('refreshTimer = setTimeout(');

    const retryBody = sliceBody(
      'function scheduleRefreshRetryAfterTransientFailure(',
      '\n}\n',
    );
    expect(retryBody).not.toContain('isPassiveSharedUserDataInstance');
    expect(retryBody).toContain('scheduleRefreshRetry(epoch);');
    const armBody = sliceBody('function scheduleRefreshRetry(epoch: number): void {', '\n}\n');
    expect(armBody).not.toContain('isPassiveSharedUserDataInstance');
    expect(armBody).toContain('refreshTimer = setTimeout(');
  });

  it('refresh 本身不被 passive 拦:冷启动仍能换 access token,凭证缺席仍走过期出口', () => {
    const body = sliceBody(
      'export async function refresh(',
      'const diskTokenChangedBeforeRefresh',
    );

    expect(body).not.toContain('isPassiveSharedUserDataInstance');
    expect(body).toContain("await expireRuntimeAuth(previousUserId, 'credential-lost', {");
    expect(body).toContain('preservePersistedRefreshToken: true');
  });

  it('唤醒续期同样不设闸门', () => {
    const body = sliceBody('export function handleResume(): void {', '\n}\n');
    expect(body).not.toContain('isPassiveSharedUserDataInstance');
    expect(body).toContain('refresh();');
  });

  it('登出墓碑:passive 本地登出后 initialize 不得用 primary 的 token 登回来', () => {
    const clearBody = sliceBody('function clearAuth(', 'commitActiveAppSession');
    const passiveIdx = clearBody.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(clearBody.indexOf('passiveLocalSignOut = true;')).toBeGreaterThan(passiveIdx);

    const initBody = sliceBody(
      'export async function initialize(options: AuthInitializeOptions = {}): Promise<AuthState> {',
      'const reloginFlag = readReloginFlag();',
    );
    expect(initBody).toContain('if (passiveLocalSignOut) {');
    expect(initBody).toContain('return snapshotLoggedOutAuthState();');

    expect(authSource).toContain('passiveLocalSignOut = false;');
  });

  it('稳定登录的 passive initialize 不修复或消费本机 owner 预留', () => {
    const start = authSource.indexOf(
      'commit: () => commitCloudAppSession(currentUser!.id),\n      });\n    } else {',
    );
    expect(start).toBeGreaterThan(-1);
    const end = authSource.indexOf(
      'migrateLocalProviderBindingsAfterCloudCommit(currentUser.id);',
      start,
    );
    const body = authSource.slice(start, end);

    const passiveGuard = body.indexOf('if (!isPassiveSharedUserDataInstance()) {');
    const repair = body.indexOf('repairStableCloudOwnerDataReservations(currentUser.id);');
    expect(passiveGuard).toBeGreaterThan(-1);
    expect(repair).toBeGreaterThan(passiveGuard);
    expect(body.indexOf('commitCloudAppSession(currentUser.id);')).toBeGreaterThan(repair);

    const migrationHelper = sliceBody(
      'async function migrateLocalProviderBindingsAfterCloudCommit(ownerId: string): Promise<void> {',
      '\n}\n',
    );
    expect(migrationHelper).toContain('if (isPassiveSharedUserDataInstance()) return;');

    const beforeEnsureReadyStart = bootstrapSource.indexOf(
      'beforeEnsureReady: async (userId, recovery, request) => {',
    );
    const beforeEnsureReadyEnd = bootstrapSource.indexOf(
      '\n    },\n    onReady:',
      beforeEnsureReadyStart,
    );
    const beforeEnsureReady = bootstrapSource.slice(beforeEnsureReadyStart, beforeEnsureReadyEnd);
    const dbPassiveGuard = beforeEnsureReady.indexOf(
      'if (authManager.isPassiveSharedUserDataInstance()) {',
    );
    expect(dbPassiveGuard).toBeGreaterThan(-1);
    const passivePreflight = beforeEnsureReady.indexOf(
      'inspectPassiveLocalProfileAdoption(',
      dbPassiveGuard,
    );
    expect(passivePreflight).toBeGreaterThan(dbPassiveGuard);
    const passiveDepsEnd = beforeEnsureReady.indexOf('\n          ),', passivePreflight);
    const passiveDeps = beforeEnsureReady.slice(passivePreflight, passiveDepsEnd);
    expect(passiveDeps).toContain('() => hasExclusiveSharedLegacyUserDataAccess()');
    expect(
      beforeEnsureReady.indexOf("if (passivePreflight.status === 'required')", passivePreflight),
    ).toBeGreaterThan(passivePreflight);
    expect(beforeEnsureReady.indexOf('throw new Error(', passivePreflight)).toBeGreaterThan(
      passivePreflight,
    );
    const exclusiveAdoptionGate = beforeEnsureReady.lastIndexOf(
      '() => hasExclusiveSharedLegacyUserDataAccess()',
    );
    expect(exclusiveAdoptionGate).toBeGreaterThan(dbPassiveGuard);
    expect(beforeEnsureReady.indexOf('runLegacyUserDataMigrationForUser(user.id)')).toBeGreaterThan(
      dbPassiveGuard,
    );
    expect(beforeEnsureReady).toMatch(
      /if \(localDbGetCurrentUserId\(\) !== user\.id && getCurrentDbClientUserId\(\) !== user\.id\) \{\s+await runLegacyUserDataMigrationForUser\(user\.id\);/,
    );
    expect(beforeEnsureReady.indexOf('adoptLocalProfileDatabase(')).toBeGreaterThan(dbPassiveGuard);
    const adoptionDeps = beforeEnsureReady.indexOf(
      'const localProfileMigrationDeps = createProductionLocalProfileDataMigrationDeps(',
    );
    expect(adoptionDeps).toBeGreaterThan(dbPassiveGuard);
    expect(exclusiveAdoptionGate).toBeGreaterThan(adoptionDeps);
    expect(beforeEnsureReady.indexOf('resolveGuestAdoptionBeforeEnsure(')).toBeGreaterThan(exclusiveAdoptionGate);
    expect(
      beforeEnsureReady.indexOf('adoptLocalProfileDatabase(user.id, localProfileMigrationDeps)'),
    ).toBeGreaterThan(beforeEnsureReady.indexOf('resolveGuestAdoptionBeforeEnsure('));
    const adoptionFailure = beforeEnsureReady.indexOf(
      "if (localProfileMigration.status === 'failed') {",
    );
    expect(adoptionFailure).toBeGreaterThan(dbPassiveGuard);
    expect(beforeEnsureReady.indexOf('throw new Error(', adoptionFailure)).toBeGreaterThan(
      adoptionFailure,
    );
    expect(beforeEnsureReady).not.toContain('continuing with cloud database');
  });

  it('启动期共享 Skill 投影通过 owner 边界保护入口执行', () => {
    expect(bootstrapSource).toContain(
      'void desktopClaudeAuthAdapter.ensureSharedGlobalSkills().catch(',
    );
    expect(bootstrapSource).not.toContain('prepareBuiltInSkills({');
    expect(bootstrapSource).not.toContain('await prepareSharedGlobalSkillLinks();');
    expect(bootstrapSource).not.toContain('refreshBuiltInSharedSkillLinks');

    expect(authAdapterSource).toContain('await this.sharedGlobalSkills.ensureSharedGlobalSkills();');
    const start = sharedSkillsCoreSource.indexOf('async function runEnsureSharedGlobalSkills(');
    const end = sharedSkillsCoreSource.indexOf('\n  return { ensureSharedGlobalSkills };', start);
    expect(start).toBeGreaterThan(-1);
    const body = sharedSkillsCoreSource.slice(start, end);
    const ownerBoundary = body.indexOf('withSharedGlobalSkillProjectionMutation(ownerId');
    expect(ownerBoundary).toBeGreaterThan(-1);
    expect(body.indexOf('prepareBuiltInSkills({')).toBeGreaterThan(ownerBoundary);
    expect(body.indexOf('prepareSharedGlobalSkillLinks({')).toBeGreaterThan(ownerBoundary);
    expect(body).not.toContain('refreshBuiltInSharedSkillLinks({');
    expect(body.indexOf('migrateBuiltInGlobalSkillLinks({')).toBeGreaterThan(ownerBoundary);
    expect(body.indexOf('migrateBuiltInGlobalSkillLinks({')).toBeLessThan(body.indexOf('prepareSharedGlobalSkillLinks({'));
  });

  it('relogin marker:passive 不消费整机一份的 marker,也不删 primary 的 token', () => {
    const start = authSource.indexOf('const reloginFlag = readReloginFlag();');
    const end = authSource.indexOf(
      'if (!isPassiveSharedUserDataInstance()) {\n    removeSafe(LEGACY_REFRESH_TOKEN_KEY);',
      start,
    );
    expect(end).toBeGreaterThan(start);
    const body = authSource.slice(start, end);

    const passiveIdx = body.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(passiveIdx).toBeGreaterThan(-1);
    expect(body.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(passiveIdx);
    expect(body.indexOf('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      passiveIdx,
    );
    expect(body.indexOf('clearReloginFlag();')).toBeGreaterThan(passiveIdx);
  });

  it('legacy 凭证清理:passive 启动不得删掉老构建 primary 可能还在用的文件', () => {
    const start = authSource.indexOf(
      'if (!isPassiveSharedUserDataInstance()) {\n    removeSafe(LEGACY_REFRESH_TOKEN_KEY);',
    );
    expect(start).toBeGreaterThan(-1);
    const end = authSource.indexOf('const storedToken = persistedSession.refreshToken;', start);
    const body = authSource.slice(start, end);

    expect(body).toContain('if (!isPassiveSharedUserDataInstance()) {');
    const guardIdx = body.indexOf('if (!isPassiveSharedUserDataInstance()) {');
    expect(body.indexOf('removeSafe(LEGACY_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);
    const legacyTokenIdx = body.indexOf(
      'const legacyToken = readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);',
    );
    const ambiguousRealmGuardIdx = body.indexOf(
      'if (legacyToken && isPassiveSharedUserDataInstance()) {',
      legacyTokenIdx,
    );
    expect(ambiguousRealmGuardIdx).toBeGreaterThan(legacyTokenIdx);
    const migrationWriteIdx = body.indexOf(
      'writePersistedAuthSession(legacyToken, AUTH_REGION)',
      legacyTokenIdx,
    );
    expect(migrationWriteIdx).toBeGreaterThan(ambiguousRealmGuardIdx);
    const passiveBranch = body.slice(ambiguousRealmGuardIdx, migrationWriteIdx);
    expect(passiveBranch).toContain('passiveLocalSignOut = true;');
    expect(passiveBranch).toContain("commitActiveAppSession('signed-out');");
    expect(passiveBranch).toContain('return snapshotLoggedOutAuthState();');
    expect(passiveBranch).not.toContain('writePersistedAuthSession');
    expect(passiveBranch).not.toContain('removeSafe(');
    expect(body.indexOf('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      migrationWriteIdx,
    );
  });

  it('其余整机一份的账号派生状态:canary flag 与账号删除 receipt 都不被 passive 清掉', () => {
    const clearBody = sliceBody('function clearAuth(', 'clearPerAccountIntegrationsInBackground');
    expect(clearBody).toContain('if (!isPassiveSharedUserDataInstance()) {');
    const canaryGuardIdx = clearBody.indexOf('if (!isPassiveSharedUserDataInstance()) {');
    expect(clearBody.indexOf('canaryFlagStore.clear();')).toBeGreaterThan(canaryGuardIdx);

    const logoutBody = sliceBody('export async function logout(): Promise<void> {', '\n}\n');
    const receiptGuardIdx = logoutBody.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(receiptGuardIdx).toBeGreaterThan(-1);
    const rejectPassiveIdx = logoutBody.indexOf("'PASSIVE_AUTH_MUTATION_BLOCKED'");
    expect(rejectPassiveIdx).toBeGreaterThan(receiptGuardIdx);
    expect(logoutBody.indexOf('commitWithClearedAccountDeletionReceipt(persist);')).toBeGreaterThan(rejectPassiveIdx);
  });

  it('receipt 的显式清理不被闸门波及:renderer 主动 dismiss 在 passive 上必须照常生效', () => {
    const body = sliceBody('export function clearAccountDeletionReceipt(): Promise<void> {', '\n}\n');
    expect(body).not.toContain('isPassiveSharedUserDataInstance');
    expect(body).toContain('removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);');
  });

  it('passive 登录不得在 owner gate 前消费共享 receipt 或 relogin marker', () => {
    const acceptStart = authSource.indexOf('async function acceptLoginOutcome(');
    const acceptEnd = authSource.indexOf('\n}\n\nasync function runLoginAction', acceptStart);
    const acceptBody = authSource.slice(acceptStart, acceptEnd);
    expect(acceptBody).not.toContain('removeSafe(ACCOUNT_DELETION_RECEIPT_KEY);');
    expect(acceptBody).not.toContain('commitWithClearedAccountDeletionReceipt(');

    const completeStart = authSource.indexOf('async function completeLogin(');
    const completeEnd = authSource.indexOf(
      '\n}\n\nasync function acceptLoginOutcome',
      completeStart,
    );
    const completeBody = authSource.slice(completeStart, completeEnd);
    const completeGuard = completeBody.indexOf('if (!isPassiveSharedUserDataInstance()) {');
    expect(completeGuard).toBeGreaterThan(-1);
    expect(completeBody.indexOf('removeSafe(LEGACY_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      completeGuard,
    );
    expect(completeBody).toContain('commitWithClearedAccountDeletionReceipt(() => {');
    expect(completeBody.indexOf('clearReloginFlag();')).toBeGreaterThan(completeGuard);

    const receiptCommit = sliceBody(
      'function commitWithClearedAccountDeletionReceipt(commit: () => void): void {',
      '\n}\n',
    );
    expect(receiptCommit).toContain('if (isPassiveSharedUserDataInstance()) return commit();');
  });

  it('冷启动确定性失效:passive 不删盘,非 passive 也只做 compare-and-delete', () => {
    const start = authSource.indexOf("if (action.kind === 'definitive-failure') {");
    const end = authSource.indexOf("} else if (action.kind === 'replacement-retry') {", start);
    const body = authSource.slice(start, end);

    expect(body).toContain('if (isPassiveSharedUserDataInstance()) {');
    expect(body).toContain('clearConfirmedDeadRefreshTokens(storedRealm,');
    expect(body).not.toContain('removeSafe(AUTH_SESSION_KEY);');
    const cleanup = sliceBody('function clearConfirmedDeadRefreshTokens(', '\n}\n');
    expect(cleanup).toContain('removeSafeIfUnchanged(');
    expect(cleanup).toContain('serializeAuthSessionRecord(realm, token)');
    expect(cleanup).not.toContain('removeSafe(AUTH_SESSION_KEY);');
    expect(cleanup).toContain("case 'deleted':");
    expect(cleanup).toContain("case 'changed':");
    expect(cleanup).toContain("case 'failed':");

    const helper = sliceBody(
      'function removeSafeIfUnchanged(key: string, expected: string): RemoveIfUnchangedResult {',
      '\n}\n',
    );
    expect(helper).toContain("if (readSafe(key) !== expected) return 'changed';");
    expect(helper).toContain('const before = identity();');
    expect(helper).toContain("if (before.kind === 'absent') return 'deleted';");
    expect(helper).toContain("if (before.kind === 'error') return 'failed';");
    expect(helper).toContain("if (after.kind === 'absent') return 'deleted';");
    expect(helper).toContain("if (after.kind === 'error') return 'failed';");
    expect(helper).toContain("if (after.id !== before.id) return 'changed';");
    expect(helper.indexOf("if (after.id !== before.id) return 'changed';")).toBeLessThan(
      helper.indexOf('fs.unlinkSync(filepath);'),
    );

    expect(helper).not.toContain('removeSafe(key);');
    expect(helper).toContain(
      "if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'deleted';",
    );
    expect(helper).toContain("return 'failed';");
  });

  it('relogin marker:passive 不消费 marker,但同样保持登出(不得拿旧 token 登进去)', () => {
    const start = authSource.indexOf('const reloginFlag = readReloginFlag();');
    const end = authSource.indexOf(
      'if (!isPassiveSharedUserDataInstance()) {\n    removeSafe(LEGACY_REFRESH_TOKEN_KEY);',
      start,
    );
    expect(end).toBeGreaterThan(start);
    const body = authSource.slice(start, end);

    const passiveIdx = body.indexOf('if (isPassiveSharedUserDataInstance()) {');
    expect(passiveIdx).toBeGreaterThan(-1);
    const passiveBranch = body.slice(passiveIdx, body.indexOf('lastAcceptedRefreshToken = null;'));
    expect(passiveBranch).toContain('passiveLocalSignOut = true;');
    expect(passiveBranch).toContain('return snapshotLoggedOutAuthState();');
    expect(passiveBranch).not.toContain('removeSafe(');
    expect(passiveBranch).not.toContain('clearReloginFlag();');
  });

  it('Skill projection boundary: only bootstrap-electron installHostClientMode injects the owner-commit refusal', () => {
    const bootstrapPath = resolve(process.cwd(), 'src/main/bootstrap-electron.ts');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(full); continue; }
        if (!/\.(ts|tsx|mts|cts)$/.test(entry.name) || /\.test\.|\.d\.ts$/.test(entry.name)) continue;
        const text = readFileSync(full, 'utf8');
        const calls = text.match(/configureProjectionBoundaryOwnerCommit\(/g)?.length ?? 0;
        const definitions = text.match(/export function configureProjectionBoundaryOwnerCommit\(/g)?.length ?? 0;
        if (full === bootstrapPath) {
          expect(calls).toBe(1);
          const fnStart = text.indexOf('function installHostClientMode()');
          const callIdx = text.indexOf('configureProjectionBoundaryOwnerCommit(() => false);');
          expect(fnStart).toBeGreaterThan(-1);
          expect(callIdx).toBeGreaterThan(fnStart);
          const gatedCaller = text.indexOf('const hostClientIpcInstalled = hostClientMode && installHostClientMode();', fnStart);
          expect(gatedCaller).toBeGreaterThan(callIdx);
          expect(callIdx).toBeLessThan(text.indexOf('\n}', fnStart));
          continue;
        }
        if (calls > definitions) offenders.push(full);
      }
    };
    walk(resolve(process.cwd(), 'src/main'));
    expect(offenders).toEqual([]);
  });

  it('Skill projection boundary: the passive check is injected before bootstrap-electron loads', () => {
    const indexSource = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8').replace(
      /\r\n/g,
      '\n',
    );
    const injection =
      "configureProjectionBoundaryPassive(() => !app.isPackaged && process.env.XDT_PASSIVE_SHARED_USER_DATA === '1');";
    const injectionIdx = indexSource.indexOf(injection);
    expect(injectionIdx).toBeGreaterThan(-1);
    expect(indexSource.indexOf(injection, injectionIdx + 1)).toBe(-1);
    const pinIdx = indexSource.indexOf("configureUserDataDir(app.getPath('userData'));");
    expect(pinIdx).toBeGreaterThan(-1);
    expect(injectionIdx).toBeGreaterThan(pinIdx);
    expect(injectionIdx).toBeLessThan(indexSource.indexOf('async function dispatch(): Promise<void> {'));
    expect(indexSource.indexOf("await import('./bootstrap-electron.js')")).toBeGreaterThan(injectionIdx);
    expect(indexSource).toContain(
      "import { configureProjectionBoundaryPassive } from './authBoundaryQuarantine.js';",
    );
  });

  it('keeps a renderer fail-closed when it initializes during an owner boundary', () => {
    const initializeStart = authSource.indexOf(
      'export async function initialize(options: AuthInitializeOptions = {}): Promise<AuthState> {',
    );
    const localModeStart = authSource.indexOf(
      "if (getActiveAppSession().mode === 'local') {",
      initializeStart,
    );
    const initializePrefix = authSource.slice(initializeStart, localModeStart);
    expect(initializePrefix).toContain('if (isOwnerChangeShellPending())');
    expect(initializePrefix).toContain('return snapshotLoggedOutAuthState(true);');
  });
});
