import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

describe('desktop auth session-expiry detection', () => {
  const authSource = readFileSync(
    resolve(process.cwd(), 'src/main/authManager.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const deviceLinkSource = readFileSync(
    resolve(process.cwd(), 'src/main/device-link/index.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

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
    [false, true, 'agent-net', false, true, false, false, true],
    [false, false, null, false, true, false, false, true],
  ] as const)('selects a permitted daemon transport (self-hosted=%s, enrolled=%s, mode=%s, fallback=%s, legacy=%s, signed=%s, renew=%s, desktop-only=%s)', async (
    selfHosted, enrolled, expectedMode, fallback, allowsLegacy, signed, renewOfficial: boolean = false, desktopOnly: boolean = false,
  ) => {
    const names = new Set(['buildDesktopRemoteDaemonEdgeConfig', 'decodeJwtExpiresAtMs']);
    const source = linkSource.statements.filter((node) =>
      ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text),
    ).map((node) => node.getText(linkSource).replace(/^export /, '')).join('\n');
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    let certificate = {
      subject: 'fixture-user', deviceId: 'fixture-device', networkId: 'account:fixture-user',
      expiresAt: Date.now() + (renewOfficial ? -60_000 : 60_000), serial: 'initial',
    };
    const ensureOfficialAgentNetClient = vi.fn(async () => {
      certificate = { ...certificate, expiresAt: Date.now() + 60_000, serial: 'renewed' };
    });
    const ports = {
      mayConnect: () => true,
      authManager: {
        getAuthState: () => ({ isAuthenticated: true }),
        getCurrentUserId: () => 'fixture-user',
        getDeviceId: () => 'fixture-device',
        getAccessToken: vi.fn(() => 'fixture-access'),
        refresh: vi.fn(),
      },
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
      exportedDesktopDeviceKey: () => ({ deviceSigningKey: 'fixture-signing-key' }),
    };
    const build = new Function(...Object.keys(ports), code + '\nreturn buildDesktopRemoteDaemonEdgeConfig;')(...Object.values(ports));
    const config = await build(renewOfficial, desktopOnly);
    expect(config?.mode ?? null).toBe(expectedMode);
    expect(ensureOfficialAgentNetClient).toHaveBeenCalledTimes(renewOfficial ? 1 : 0);
    if (renewOfficial) expect(config?.certificate.serial).toBe('renewed');
    expect(Boolean(config?.fallbackWsUrl)).toBe(fallback);
    expect(config?.deviceSigningKey).toBe(expectedMode === 'delegated-relay' ? 'fixture-signing-key' : undefined);
    if (selfHosted && fallback) expect(config.fallbackRelayIdentity).toEqual({
      relayId: 'test-relay', deviceId: 'test-device', ownerPublicKey: 'test-public-key', signingSeed: 'test-signing-seed',
    });
    if (!allowsLegacy || desktopOnly) expect(ports.authManager.getAccessToken).not.toHaveBeenCalled();
  });

  function createDaemonSync() {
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
    const mayConnect = vi.fn(() => true);
    const ports = {
      mayConnect,
      delegatedToDaemon: true,
      isRemoteDesktopDelegatedToDaemon: () => true,
      authManager: { getAuthState: () => ({ isAuthenticated: true }) },
      isAppSessionBoundaryPending: () => false,
      activeOwnerScopeKey: () => 'fixture-owner',
      agentNetSelectionKey: () => allowsLegacy ? 'normal' : 'encrypted-only',
      agentNetAllowsLegacy: () => allowsLegacy,
      daemonEdgeState: null,
      buildDesktopRemoteDaemonEdgeConfig: vi.fn(() => allowsLegacy ? inFlight : Promise.resolve(null)),
      syncEdgeConfigToRemoteDaemon: send,
    };
    const sync = new Function(...Object.keys(ports), code + '\nreturn syncDesktopEdgeConfigToDaemon;')(...Object.values(ports));
    return {
      sync, send, mayConnect, build: ports.buildDesktopRemoteDaemonEdgeConfig,
      requireEncryption: () => { allowsLegacy = false; },
      finish: () => completeConfig(legacyConfig),
    };
  }

  it('does not build or send a daemon config when connections are blocked', async () => {
    const { sync, send, mayConnect, build } = createDaemonSync();
    mayConnect.mockReturnValue(false);
    await sync(true);
    expect(build).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a daemon config when connections are blocked during the build', async () => {
    const { sync, send, mayConnect, build, finish } = createDaemonSync();
    const pending = sync(true);
    expect(build).toHaveBeenCalledWith(true);
    mayConnect.mockReturnValue(false);
    finish();
    await pending;
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a legacy config that finishes after encryption is required and withdraws the old edge without an encrypted identity', async () => {
    const { sync, send, requireEncryption, finish } = createDaemonSync();
    const stale = sync();
    requireEncryption();
    await sync();
    finish();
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
    ['blocked', true],
    ['blocked-daemon', true],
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
        'mayConnect',
        'delegatedToDaemon',
        'syncDesktopEdgeConfigToDaemon',
        'client',
        'linkTornDown',
        'isAppSessionBoundaryPending',
        'arbiter',
        'activeSelfHostedRelay',
        reconnectCode + '\nreturn reconnectAfterAccessTokenRefresh;',
      )(
        () => mode !== 'blocked' && mode !== 'blocked-daemon',
        mode === 'daemon' || mode === 'blocked-daemon',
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

    expect(body).toContain('if (currentUser !== null) {');
    expect(body).toContain("await expireRuntimeAuth(previousUserId, 'credential-lost', {");
    expect(body).toContain('preservePersistedRefreshToken: true');
    expect(body).toContain("refreshWasSuperseded('missing-persisted-token')");
    expect(body).toContain('isPersistedSecretAbsent(AUTH_SESSION_KEY)');
    expect(body).toContain('treating as transient');
    expect(body).toContain('scheduleRefreshRetryAfterTransientFailure(refreshEpoch);');
    expect(body.indexOf('isPersistedSecretAbsent(AUTH_SESSION_KEY)')).toBeLessThan(
      body.indexOf("await expireRuntimeAuth(previousUserId, 'credential-lost', {"),
    );
    expect(body).toContain("log.debug('runtime refresh skipped: no persisted refresh token');");
    expect(body.indexOf('if (currentUser !== null) {')).toBeLessThan(
      body.indexOf("log.debug('runtime refresh skipped: no persisted refresh token');"),
    );
  });

  it('clearAuth 在 preservePersistedRefreshToken 时不删除磁盘 refresh token 文件', () => {
    const start = authSource.indexOf('function clearAuth(');
    const end = authSource.indexOf('commitActiveAppSession', start);
    const body = authSource.slice(start, end);

    expect(body).toContain('if (!opts.preservePersistedRefreshToken) {');
    const guardIdx = body.indexOf('if (!opts.preservePersistedRefreshToken) {');
    expect(body.indexOf('removeSafe(AUTH_SESSION_KEY);')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);')).toBeGreaterThan(
      guardIdx,
    );
    expect(body.indexOf('removeSafe(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);
    expect(body.indexOf('removeSafe(LEGACY_REFRESH_TOKEN_KEY);')).toBeGreaterThan(guardIdx);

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
    const issueStart = deviceLinkSource.indexOf('client.onConnectionIssue((issue) => {');
    const issueEnd = deviceLinkSource.indexOf('client.onPresenceChanged', issueStart);
    const issueBody = deviceLinkSource.slice(issueStart, issueEnd);
    expect(issueBody).toContain(
      "if (issue?.kind === 'auth-failed') recoverFromRelayAuthFailure();",
    );

    const recoverStart = deviceLinkSource.indexOf(
      'function recoverFromRelayAuthFailure(crossAccount = false, freshRejection = true): void {',
    );
    const recoverEnd = deviceLinkSource.indexOf('\n}\n', recoverStart);
    const recoverBody = deviceLinkSource.slice(recoverStart, recoverEnd);
    expect(recoverBody).toContain('elapsed < RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS');
    expect(recoverBody).toContain('relayAuthRecoveryRetryTimer = setTimeout(');
    expect(recoverBody).toContain("connection()?.getConnectionIssue()?.kind !== 'auth-failed'");
    expect(recoverBody).toContain('authManager');
    expect(recoverBody).toContain('recoverFromRelayAuthFailure(crossAccount, false);');
    expect(recoverBody).toContain('.refresh({ serverRejectedToken: freshRejection })');
    expect(deviceLinkSource).toContain(
      'authManager.onAccessTokenRefreshed(reconnectAfterAccessTokenRefresh)',
    );
    expect(authSource).toContain('notifyAccessTokenRefreshed();');

    const teardownStart = deviceLinkSource.indexOf('function teardownActiveLink(drained = false): void {');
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
    const boundaryPendingIndex = requireBody.indexOf('isAppSessionBoundaryPending()');
    const permissionDeniedIndex = requireBody.indexOf("'PERMISSION_DENIED'");
    expect(boundaryPendingIndex).toBeGreaterThan(-1);
    expect(permissionDeniedIndex).toBeGreaterThan(-1);
    expect(boundaryPendingIndex).toBeLessThan(permissionDeniedIndex);
  });
});
