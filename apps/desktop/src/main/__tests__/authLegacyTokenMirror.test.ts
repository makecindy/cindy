import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('legacy → v1 refresh token migration window', () => {
  const authSource = readFileSync(
    resolve(process.cwd(), 'src/main/authManager.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  const sliceBody = (startAnchor: string, endAnchor: string): string => {
    const start = authSource.indexOf(startAnchor);
    expect(start, `anchor not found: ${startAnchor}`).toBeGreaterThan(-1);
    const end = authSource.indexOf(endAnchor, start);
    expect(end, `end anchor not found: ${endAnchor}`).toBeGreaterThan(start);
    return authSource.slice(start, end);
  };

  it('写侧:v1 写成功才镜像 legacy(v1 始终是唯一权威)', () => {
    const body = sliceBody(
      'function writePersistedAuthSession(refreshToken: string, realm = activeAuthRealm): boolean {',
      '\n}\n',
    );

    expect(body).toContain(
      'writeSafe(AUTH_SESSION_KEY, serializeAuthSessionRecord(realm, refreshToken))',
    );
    expect(body).toContain('if (written) mirrorLegacyResourceRefreshToken(refreshToken, realm);');
  });

  it('写侧:legacy 文件不存在时不镜像(不凭空复活已清理的凭证文件)', () => {
    const body = sliceBody(
      'function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {',
      '\n}\n',
    );

    expect(body).toContain(
      'if (isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)) return;',
    );
    expect(body).not.toContain('existsSync');
  });

  it('写侧:只镜像与安装包区域一致的 session(legacy 是裸 token,不带 realm)', () => {
    const body = sliceBody(
      'function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {',
      '\n}\n',
    );

    expect(body).toContain('if (realm !== AUTH_REGION) return;');
    const realmGuardIdx = body.indexOf('if (realm !== AUTH_REGION) return;');
    expect(
      body.indexOf('writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)'),
    ).toBeGreaterThan(realmGuardIdx);
  });

  it('写侧:值未变化则不落盘(避免无意义 mtime 变化干扰 CAS 删除的身份校验)', () => {
    const body = sliceBody(
      'function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {',
      '\n}\n',
    );

    expect(body).toContain(
      'if (readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) === refreshToken) return;',
    );
  });

  it('写侧:镜像写入失败必须如实记录,不静默当成已同步', () => {
    const body = sliceBody(
      'function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {',
      '\n}\n',
    );

    expect(body).toContain('if (!writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)) {');
    const failureIdx = body.indexOf('if (!writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY');
    expect(body.indexOf('log.warn(', failureIdx)).toBeGreaterThan(failureIdx);
  });

  it('写侧:镜像期间 v1 被清掉**或已前进** → 都按 CAS 撤回刚写的从属副本', () => {
    const body = sliceBody(
      'function mirrorLegacyResourceRefreshToken(refreshToken: string, realm: AuthRegion): void {',
      '\n}\n',
    );

    expect(body).toContain('if (isPersistedSecretAbsent(AUTH_SESSION_KEY)) {');
    expect(body).toContain('latestSession !== serializeAuthSessionRecord(realm, refreshToken)');
    expect(body).toContain(
      'removeSafeIfUnchanged(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)',
    );
    expect(body).not.toContain('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);');
    expect(body.indexOf('writeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, refreshToken)')).toBeLessThan(
      body.indexOf('const rollBackMirror = '),
    );
    expect(body).toContain('latestSession !== null');
  });

  it('读侧:本轮已被拒过的 token 不再算替换候选(防两个来源来回重试)', () => {
    const refreshSource = readFileSync(
      resolve(process.cwd(), 'src/main/authRefreshFailure.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');

    expect(refreshSource).toContain('const rejectedTokens = new Set<string>();');
    expect(refreshSource).toContain('rejectedTokens.add(requestedToken);');
    const helper = refreshSource.slice(
      refreshSource.indexOf('const nextReplacementCandidate = ('),
      refreshSource.indexOf('while (true) {'),
    );
    expect(helper).toContain(
      'opts.readLatestStoredTokens().filter((token) => !token || !rejectedTokens.has(token))',
    );
    expect(helper).toContain('pickRefreshTokenReplacementCandidate(');
    const guardCalls = refreshSource.match(/nextReplacementCandidate\(requestedToken\)/g) ?? [];
    expect(guardCalls.length).toBe(2);
  });

  it('读侧:交出 compatibility、vault 与 legacy 三个来源且不在此折叠', () => {
    const body = sliceBody('function readStoredRefreshTokenCandidates(', '\n}\n');

    const v1Idx = body.indexOf('readPersistedRefreshToken(realm)');
    const vaultIdx = body.indexOf('activeResource.refreshToken');
    const legacyIdx = body.indexOf('readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)');
    expect(v1Idx).toBeGreaterThan(-1);
    expect(vaultIdx).toBeGreaterThan(-1);
    expect(legacyIdx).toBeGreaterThan(-1);
    expect(v1Idx).toBeLessThan(vaultIdx);
    expect(vaultIdx).toBeLessThan(legacyIdx);
    expect(body).toContain(
      'realm === AUTH_REGION ? readSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY) : null',
    );
    expect(body).not.toContain('pickRefreshTokenReplacementCandidate');
  });

  it('读侧:replacement-retry 走双来源读取,不再只认 v1', () => {
    const body = sliceBody(
      'const run = await runRefreshWithReplacementRetry(initialRefreshToken, {',
      '\n  });',
    );

    expect(body).toContain('return [...readStoredRefreshTokenCandidates(opts.realm), parkedCandidate].filter(');
    expect(body).toContain('!opts.rejectedRefreshTokens?.has(token)');
    expect(body).toContain('vault.activeAccountKey !== expectedActiveVaultAccountKey');
    expect(body).not.toContain('readLatestStoredToken: () => readPersistedRefreshToken(');
  });

  it('确定性失效后:v1 与 legacy 都按「本轮被拒过的每一枚」CAS 清理', () => {
    const helper = sliceBody('function clearConfirmedDeadRefreshTokens(', '\n}\n');
    expect(helper).toContain('for (const token of deadTokens) {');
    expect(helper.match(/for \(const token of deadTokens\) \{/g)?.length).toBe(2);
    expect(helper).toContain('removeSafeIfUnchanged(');
    expect(helper).toContain('serializeAuthSessionRecord(realm, token)');
    expect(helper).toContain('removeSafeIfUnchanged(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, token)');
    expect(helper).toContain("if (sessionOutcome !== 'changed') break;");
    expect(helper).toContain("if (legacyOutcome !== 'changed') break;");
    expect(helper).not.toContain('removeSafe(LEGACY_RESOURCE_REFRESH_TOKEN_KEY);');
    expect(helper).not.toContain('removeSafe(AUTH_SESSION_KEY);');
    expect(helper).toContain('if (realm !== AUTH_REGION) return;');
    expect(helper).toContain("case 'deleted':");
    expect(helper).toContain("case 'changed':");
    expect(helper).toContain("case 'failed':");

    const coldStart = sliceBody(
      "if (action.kind === 'definitive-failure') {",
      "} else if (action.kind === 'replacement-retry') {",
    );
    const passiveIdx = coldStart.indexOf('if (isPassiveSharedUserDataInstance()) {');
    const callIdx = coldStart.indexOf('clearConfirmedDeadRefreshTokens(storedRealm,');
    expect(passiveIdx).toBeGreaterThan(-1);
    expect(callIdx).toBeGreaterThan(passiveIdx);
    expect(coldStart).toContain(
      'const confirmedDeadTokens = rejectedTokens.length > 0 ? rejectedTokens : [storedToken];',
    );
  });

  it('runner 回传本轮被拒过的全部 token,供调用方做清理比对', () => {
    const refreshSource = readFileSync(
      resolve(process.cwd(), 'src/main/authRefreshFailure.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');

    expect(refreshSource).toContain('rejectedTokens: readonly string[];');
    const returns = refreshSource.match(/rejectedTokens: \[\.\.\.rejectedTokens\],/g) ?? [];
    expect(returns.length).toBe(3);
  });
});
