import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

/**
 * 会话失效感知链路的回归守卫(authManager / device-link 依赖 Electron,无法在 node
 * 测试环境直接 import,沿用 authAccountDeletionLifecycle.test.ts 的源码守卫模式)。
 *
 * 守护的契约:任何「权威拒绝 / 凭证确定性失效」都必须汇入会话过期出口
 * (expireRuntimeAuth / invalidateSession → auth:session-expired 弹窗),不允许再有
 * 静默半死路径——2026-07-23 事故:共享 userData 的 dev 实例登出删掉磁盘 refresh
 * token 后,正式版进程自以为登录,模型源静默消失、device-link 无限 401。
 */
describe('desktop auth session-expiry detection', () => {
  const authSource = readFileSync(
    resolve(process.cwd(), 'src/main/authManager.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const deviceLinkSource = readFileSync(
    resolve(process.cwd(), 'src/main/device-link/index.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  // Recovery safety contract (guard harness): execute the real synchronous
  // callback, not a copied implementation. Before this change timer refresh did
  // not notify device-link; online/self-hosted/demoted connections must stay intact.
  const linkSource = ts.createSourceFile(
    'index.ts',
    deviceLinkSource,
    ts.ScriptTarget.Latest,
    true,
  );
  const reconnectDeclaration = linkSource.statements.find(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'reconnectAfterAccessTokenRefresh',
  )!;
  const reconnectCode = ts.transpileModule(reconnectDeclaration.getText(linkSource), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  it.each([
    [false, false, 'delegated-relay', false, true, false],
    [true, false, 'self-hosted-relay', false, true, true],
    [false, true, 'agent-net', false, false, false],
    [true, true, 'agent-net', false, false, true],
    [false, false, null, false, false, false],
    [true, false, null, false, false, true],
    [false, true, 'agent-net', true, true, false],
    [true, true, 'agent-net', true, true, true],
    [true, true, 'agent-net', false, true, false],
    [false, true, 'agent-net', false, false, false, true],
  ] as const)('selects a permitted daemon transport (self-hosted=%s, enrolled=%s, mode=%s, fallback=%s, legacy=%s, signed=%s)', async (
    selfHosted, enrolled, expectedMode, fallback, allowsLegacy, signed, renewOfficial: boolean = false,
  ) => {
    const names = new Set(['buildDesktopRemoteDaemonEdgeConfig', 'decodeJwtExpiresAtMs']);
    const source = linkSource.statements.filter((node) =>
      ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text),
    ).map((node) => node.getText(linkSource).replace(/^export /, '')).join('\n');
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    let certificate = { expiresAt: Date.now() + (renewOfficial ? -60_000 : 60_000), serial: 'initial' };
    const ensureOfficialAgentNetClient = vi.fn(async () => {
      certificate = { expiresAt: Date.now() + 60_000, serial: 'renewed' };
    });
    const ports = {
      authManager: { getAuthState: () => ({ isAuthenticated: true }), getAccessToken: vi.fn(() => 'fixture-access'), refresh: vi.fn() },
      isAppSessionBoundaryPending: () => false,
      normalizeAgentNetReportedName: (name: string) => name,
      deviceName: () => 'fixture',
      activeSelfHostedRelay: () => selfHosted ? {
        relayId: 'test-relay', baseUrl: 'https://relay.example.test', credential: 'fixture-relay',
        deviceId: 'test-device', ownerPublicKey: 'test-public-key',
        ...(signed ? { signingSeed: 'test-signing-seed' } : {}),
      } : null,
      agentNetAllowsLegacy: () => allowsLegacy,
      isAgentNetActive: () => true,
      readRelaySecrets: () => ({ agentNet: enrolled ? { certificate } : undefined }),
      OFFICIAL_AGENT_NET_RENEWAL_MARGIN_MS: 86_400_000,
      ensureOfficialAgentNetClient,
      officialAgentNetBase: () => 'https://official.example.test',
      officialAgentNetSlot: () => 'official',
      officialWsUrl: () => 'wss://official.example.test',
      wsUrl: () => 'wss://relay.example.test',
    };
    const build = new Function(...Object.keys(ports), code + '\nreturn buildDesktopRemoteDaemonEdgeConfig;')(...Object.values(ports));
    const config = await build(renewOfficial);
    expect(config?.mode ?? null).toBe(expectedMode);
    expect(ensureOfficialAgentNetClient).toHaveBeenCalledTimes(renewOfficial ? 1 : 0);
    if (renewOfficial) expect(config?.certificate.serial).toBe('renewed');
    expect(Boolean(config?.fallbackWsUrl)).toBe(fallback);
    if (selfHosted && fallback) expect(config.fallbackRelayIdentity).toEqual({
      relayId: 'test-relay', deviceId: 'test-device', ownerPublicKey: 'test-public-key', signingSeed: 'test-signing-seed',
    });
    if (!allowsLegacy) expect(ports.authManager.getAccessToken).not.toHaveBeenCalled();
  });

  it('drops a legacy config that finishes after encryption is required and withdraws the old edge without an encrypted identity', async () => {
    const declaration = linkSource.statements.find((node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'syncDesktopEdgeConfigToDaemon',
    )!;
    const code = ts.transpileModule(declaration.getText(linkSource).replace(/^export /, ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    let allowsLegacy = true;
    const legacyConfig = { mode: 'delegated-relay' };
    let completeConfig!: (config: typeof legacyConfig) => void;
    const inFlight = new Promise<typeof legacyConfig>((resolve) => { completeConfig = resolve; });
    const send = vi.fn();
    const ports = {
      delegatedToDaemon: true,
      isRemoteDesktopDelegatedToDaemon: () => true,
      authManager: { getAuthState: () => ({ isAuthenticated: true }) },
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => 'fixture-owner',
      agentNetSelectionKey: () => allowsLegacy ? 'normal' : 'encrypted-only',
      agentNetAllowsLegacy: () => allowsLegacy,
      daemonEdgeState: null,
      buildDesktopRemoteDaemonEdgeConfig: () => allowsLegacy ? inFlight : Promise.resolve(null),
      syncEdgeConfigToRemoteDaemon: send,
    };
    const sync = new Function(...Object.keys(ports), code + '\nreturn syncDesktopEdgeConfigToDaemon;')(...Object.values(ports));
    const stale = sync();
    allowsLegacy = false;
    await sync();
    completeConfig(legacyConfig);
    await stale;
    expect(send.mock.calls).toEqual([[null]]);
  });

  it.each([
    ['official', false],
    ['official', true],
    ['self-hosted', false],
    ['self-hosted', true],
    ['demoted', true],
    ['torn-down', true],
    ['boundary', true],
    ['online', true],
    ['daemon', true],
  ] as const)(
    'token refresh reconnects only current rejected official connections (%s, separate=%s)',
    (mode, separate) => {
      const issue = mode === 'online' ? null : { kind: 'auth-failed' };
      const crossAccount = { getConnectionIssue: () => issue, connectNow: vi.fn() };
      const client = {
        getConnectionIssue: () => issue,
        connectNow: vi.fn(),
        crossAccountConnection: (): unknown => (separate ? crossAccount : client),
      };
      const syncDesktopEdgeConfigToDaemon = vi.fn();
      const run = new Function(
        'delegatedToDaemon',
        'syncDesktopEdgeConfigToDaemon',
        'client',
        'linkTornDown',
        'isAppSessionBoundaryPending',
        'arbiter',
        'activeSelfHostedRelay',
        reconnectCode + '\nreturn reconnectAfterAccessTokenRefresh;',
      )(
        mode === 'daemon',
        syncDesktopEdgeConfigToDaemon,
        client,
        mode === 'torn-down',
        () => mode === 'boundary',
        { isOwner: () => mode !== 'demoted' },
        () => mode === 'self-hosted',
      );
      run();
      expect(syncDesktopEdgeConfigToDaemon).toHaveBeenCalledTimes(mode === 'daemon' ? 1 : 0);
      if (mode === 'daemon') expect(syncDesktopEdgeConfigToDaemon).toHaveBeenCalledWith(true);
      expect(client.connectNow).toHaveBeenCalledTimes(mode === 'official' ? 1 : 0);
      expect(crossAccount.connectNow).toHaveBeenCalledTimes(
        separate && ['official', 'self-hosted'].includes(mode) ? 1 : 0,
      );
    },
  );

  it('runtime refresh 发现磁盘 token 消失但会话活着时,按确定性失效走会话过期出口', () => {
    const start = authSource.indexOf('export async function refresh(');
    const end = authSource.indexOf('const diskTokenChangedBeforeRefresh', start);
    const body = authSource.slice(start, end);

    // 活会话 + 磁盘 token 缺失 → 不是 debug 跳过,而是 expireRuntimeAuth('credential-lost')。
    expect(body).toContain('if (currentUser !== null) {');
    expect(body).toContain("await expireRuntimeAuth(previousUserId, 'credential-lost', {");
    // 共享 userData 下另一个实例可能在登出→重登间隙写入了新 token:过期时不得删磁盘
    // token 文件(磁盘上已没有属于本进程的 token 可清,删了就是把别人踢成半死)。
    expect(body).toContain('preservePersistedRefreshToken: true');
    // 竞态守卫:logout 与 refresh 并发时让位给 logout 路径,不重复过期。
    expect(body).toContain("refreshWasSuperseded('missing-persisted-token')");
    // 防误踢:文件还在但读/解密失败(或加密暂不可用)是瞬时故障,按 transient 处理,
    // 不得 expireRuntimeAuth——否则密钥链一次抖动就会把有效用户强制登出。
    expect(body).toContain('isPersistedSecretAbsent(AUTH_SESSION_KEY)');
    expect(body).toContain('treating as transient');
    // 瞬时分支必须重排 refresh 重试:正常 timer 已触发过,不重排则密钥链/IO 抖动
    // 后有效会话在 access token 到期前没有任何后续 refresh(半死)。
    expect(body).toContain('scheduleRefreshRetryAfterTransientFailure(refreshEpoch);');
    expect(body.indexOf('isPersistedSecretAbsent(AUTH_SESSION_KEY)')).toBeLessThan(
      body.indexOf("await expireRuntimeAuth(previousUserId, 'credential-lost', {"),
    );
    // 无活会话(冷启动 / 已登出)保持静默跳过。
    expect(body).toContain("log.debug('runtime refresh skipped: no persisted refresh token');");
    // 顺序:活会话分支必须先于 debug 分支判定。
    expect(body.indexOf('if (currentUser !== null) {')).toBeLessThan(
      body.indexOf("log.debug('runtime refresh skipped: no persisted refresh token');"),
    );
  });

  it('clearAuth 在 preservePersistedRefreshToken 时不删除磁盘 refresh token 文件', () => {
    const start = authSource.indexOf('function clearAuth(');
    const end = authSource.indexOf('commitActiveAppSession', start);
    const body = authSource.slice(start, end);

    // 三个 refresh token 相关文件的删除必须整体收在 preserve 守卫之内。
    expect(body).toContain('if (!opts.preservePersistedRefreshToken) {');
    const guardIdx = body.indexOf('if (!opts.preservePersistedRefreshToken) {');
    expect(body.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      guardIdx,
    );
    expect(body.indexOf('removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(LEGACY_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);

    // expireRuntimeAuth 必须把 preserve 选项透传给 clearAuth。
    const expireStart = authSource.indexOf('async function expireRuntimeAuth(');
    const expireEnd = authSource.indexOf('if (accountSwitchTeardown)', expireStart);
    const expireBody = authSource.slice(expireStart, expireEnd);
    expect(expireBody).toContain(
      'preservePersistedRefreshToken: opts.preservePersistedRefreshToken',
    );
  });

  it('isPersistedSecretAbsent 只在文件确定不存在(ENOENT)时判缺席', () => {
    const start = authSource.indexOf('function isPersistedSecretAbsent(key: string): boolean {');
    const end = authSource.indexOf('\n}\n', start);
    const body = authSource.slice(start, end);

    // 加密不可用不判缺席;existsSync 对 EPERM/EACCES 也返回 false,必须用
    // accessSync 并只认 ENOENT 为真缺席,其它错误一律按瞬时故障。
    expect(body).toContain('if (!isCredentialEncryptionAvailable()) return false;');
    const probe = authSource.slice(
      authSource.indexOf('function isCredentialEncryptionAvailable()'),
      authSource.indexOf('/** Main-process recovery signal'),
    );
    expect(probe).toContain('const available = safeStorage.isEncryptionAvailable();');
    expect(probe).toContain('return available;');
    expect(body).toContain('fs.accessSync(');
    expect(body).toContain("=== 'ENOENT'");
    expect(body).not.toContain('existsSync');
  });

  it('服务器确定性拒绝把失效码归类为展示 reason 后走会话过期出口', () => {
    // 锚定 runtime refresh 分支(cold-start 也有同名 if,用日志文案区分)。
    const anchor = authSource.indexOf('runtime refresh: definitive credential failure');
    const start = authSource.lastIndexOf("if (action.kind === 'definitive-failure') {", anchor);
    const end = authSource.indexOf("} else if (action.kind === 'replacement-retry') {", anchor);
    const body = authSource.slice(start, end);

    expect(body).toContain(
      'await expireRuntimeAuth(previousUserId, resolveSessionExpiredReason(code));',
    );
  });

  it('session-expired 广播携带客户端内部分类 reason,不透传服务端原文', () => {
    const start = authSource.indexOf('function notifySessionExpired(');
    const end = authSource.indexOf('\n}\n', start);
    const body = authSource.slice(start, end);

    expect(body).toContain("reason: SessionExpiredReason = 'unknown'");
    expect(body).toContain(
      "broadcastToRenderers('auth:session-expired', { message: '', reason });",
    );
  });

  it('invalidateSession 只显式归类 account-unavailable,其余走通用文案', () => {
    const start = authSource.indexOf('export function invalidateSession(');
    const end = authSource.indexOf('\n}\n\n/** Ensure a terminal auth teardown', start);
    const body = authSource.slice(start, end);

    expect(body).toContain(
      "notifySessionExpired(reason === 'account-unavailable' ? 'account-unavailable' : 'unknown');",
    );
    expect(body).toContain('await withAccountFreeOwnerCommit({');
    expect(body).toContain('clearOnFailure: true');
  });

  it('device-link 收到 relay auth-failed 时主动 refresh,把被顶下线汇入会话过期出口', () => {
    // 接线:onConnectionIssue 的 auth-failed 分支调用自救函数(broadcast 行内含 '});',
    // 不能直接拿它当切片终点,锚到下一个订阅器)。
    const issueStart = deviceLinkSource.indexOf('client.onConnectionIssue((issue) => {');
    const issueEnd = deviceLinkSource.indexOf('client.onPresenceChanged', issueStart);
    const issueBody = deviceLinkSource.slice(issueStart, issueEnd);
    expect(issueBody).toContain(
      "if (issue?.kind === 'auth-failed') recoverFromRelayAuthFailure();",
    );

    // 自救函数:节流(token-rotating 端点不能每次重连都打)+ refresh 成功后立即重连。
    const recoverStart = deviceLinkSource.indexOf(
      'function recoverFromRelayAuthFailure(crossAccount = false, freshRejection = true): void {',
    );
    const recoverEnd = deviceLinkSource.indexOf('\n}\n', recoverStart);
    const recoverBody = deviceLinkSource.slice(recoverStart, recoverEnd);
    expect(recoverBody).toContain('elapsed < RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS');
    // 节流窗内必须补排延迟自救:client 对同类 issue 去重不重复通知,直接 return
    // 会让自救在首次尝试后永久停摆,退回无限 401。延迟触发前复查 issue 仍在,
    // 避免已自愈后多余轮换 token。
    expect(recoverBody).toContain('relayAuthRecoveryRetryTimer = setTimeout(');
    expect(recoverBody).toContain("connection()?.getConnectionIssue()?.kind !== 'auth-failed'");
    expect(recoverBody).toContain('authManager');
    // 只有刚转为 auth-failed 的通知算新 401 证据;延迟自救复用的是旧 401,不能提前快速续期。
    expect(recoverBody).toContain('recoverFromRelayAuthFailure(crossAccount, false);');
    expect(recoverBody).toContain('.refresh({ serverRejectedToken: freshRejection })');
    // Token-rotation notification also covers timer-initiated refresh. Identity
    // notifications intentionally remain separate from ordinary token rotation.
    expect(deviceLinkSource).toContain(
      'authManager.onAccessTokenRefreshed(reconnectAfterAccessTokenRefresh)',
    );
    expect(authSource).toContain('notifyAccessTokenRefreshed();');

    // teardown 必须清掉延迟自救 timer,避免登出/掉持有权后迟到触发。
    const teardownStart = deviceLinkSource.indexOf('function teardownActiveLink(): void {');
    const teardownEnd = deviceLinkSource.indexOf('\n}\n', teardownStart);
    const teardownBody = deviceLinkSource.slice(teardownStart, teardownEnd);
    expect(teardownBody).toContain('clearTimeout(relayAuthRecoveryRetryTimer);');
  });

  it('routes replacement refresh through the durable Ghost projection owner boundary', () => {
    const refreshStart = authSource.indexOf('export async function refresh(');
    const refreshEnd = authSource.indexOf('\n}\n\nexport async function logout()', refreshStart);
    const refreshBody = authSource.slice(refreshStart, refreshEnd);

    expect(authSource).toContain('withGhostSkillProjectionOwnerCommit,');
    expect(authSource).toContain("from './authBoundaryQuarantine.js';");
    expect(refreshBody).toContain('await commitDesktopRefreshCredentials(');
    expect(refreshBody).toContain('await withCloudOwnerCommit({');
    expect(refreshBody).toContain('nextOwnerId: nextUser.id');
    expect(refreshBody.indexOf('await commitDesktopRefreshCredentials(')).toBeLessThan(
      refreshBody.indexOf('await withCloudOwnerCommit({'),
    );
  });

  it('keeps the Ghost sweep inside the shared owner state machine', () => {
    const ghostSource = readFileSync(
      resolve(process.cwd(), 'src/main/cindy-brain/index.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const start = ghostSource.indexOf('export async function suspendAllGhosts(): Promise<void> {');
    const end = ghostSource.indexOf('\n}\n', start);
    const body = ghostSource.slice(start, end);

    expect(body).toContain('const roots = listGhostOwnerProjectionRoots();');
    expect(body).toContain('withSharedSkillRootsLock);');
    expect(body).toContain('removeGhostSkillLinksForRoots(roots, undefined,');
    expect(body).toContain("roots.map((root) => path.join(ghostSkillPluginRoot(root), 'skills'))");
    expect(body).toContain('throw new Error(`ghost owner skill cleanup incomplete');
    expect(body).not.toContain('AuthBoundaryQuarantine');

    expect(ghostSource).toContain('await withGhostSkillProjectionReconcile(');
    expect(ghostSource).toContain('releaseLease = beginGhostMutation(owner);');
    expect(ghostSource.indexOf('await withGhostSkillProjectionReconcile(')).toBeLessThan(
      ghostSource.indexOf('releaseLease = beginGhostMutation(owner);'),
    );
  });

  it('gates Ghost runtime lookups only on the process-local AppSession boundary', () => {
    const ghostSource = readFileSync(
      resolve(process.cwd(), 'src/main/cindy-brain/index.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    // The availability check is shared with the Node Host (ghostAvailability.ts); the desktop
    // export forwards to it with this process's manager.
    const start = ghostSource.indexOf('export function isGhostAvailableForActiveSession(');
    const end = ghostSource.indexOf('\n}\n', start);
    expect(ghostSource.slice(start, end)).toContain('return isGhostAvailableForSessionIn(managerSingleton, id);');
    const availabilitySource = readFileSync(
      resolve(process.cwd(), 'src/main/cindy-brain/ghostAvailability.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const coreStart = availabilitySource.indexOf('export function isGhostAvailableForSessionIn(');
    expect(coreStart).toBeGreaterThan(-1);
    const body = availabilitySource.slice(coreStart, availabilitySource.indexOf('\n}\n', coreStart));
    expect(body).toContain('isAppSessionBoundaryPending()');
    expect(body).toContain('getAppCapabilities().canUseCindyAccountServices');
    expect(body).not.toContain('isGhostSkillProjectionBoundaryStableForOwner');

    const requireStart = ghostSource.indexOf('function requireGhostAvailableForActiveSession(');
    const requireEnd = ghostSource.indexOf('\n}\n', requireStart);
    const requireBody = ghostSource.slice(requireStart, requireEnd);
    expect(requireBody).toContain("throwIpcError(\n        'PRECONDITION_FAILED'");
    expect(requireBody).toContain('isAppSessionBoundaryPending()');
    expect(requireBody).not.toContain('isGhostSkillProjectionBoundaryStableForOwner');
    // The durable Ghost projection is shared by sibling instances and is not a
    // runtime authorization source. Only this process's active owner switch is
    // retryable; a settled session without account capability remains denied.
    const boundaryPendingIndex = requireBody.indexOf('isAppSessionBoundaryPending()');
    const permissionDeniedIndex = requireBody.indexOf("'PERMISSION_DENIED'");
    expect(boundaryPendingIndex).toBeGreaterThan(-1);
    expect(permissionDeniedIndex).toBeGreaterThan(-1);
    expect(boundaryPendingIndex).toBeLessThan(permissionDeniedIndex);
  });
});
