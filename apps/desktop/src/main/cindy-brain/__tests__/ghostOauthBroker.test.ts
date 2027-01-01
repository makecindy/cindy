import { describe, expect, it, vi } from 'vitest';

import { createGhostOauthBrokerClient, SUPPORTED_TOKEN_BROKERS } from '../ghostOauthBroker.js';

function apiError(code: string, statusCode: number, message = 'x'): Error {
  const err = new Error(message) as Error & { code: string; statusCode: number };
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

describe('createGhostOauthBrokerClient', () => {
  it.each([
    ['jira', 'refresh', 'JIRA_REAUTHORIZATION_SUGGESTED', 502, true],
    ['jira', 'refresh', 'JIRA_REAUTHORIZATION_SUGGESTED', 503, false],
    ['jira', 'refresh', 'JIRA_OAUTH_FAILED', 502, false],
    ['jira', 'exchange', 'JIRA_REAUTHORIZATION_SUGGESTED', 502, false],
    ['slack', 'refresh', 'JIRA_REAUTHORIZATION_SUGGESTED', 502, false],
  ] as const)('%s %s 收到 %s %i 时,建议重新连接为 %s', async (slug, action, code, status, suggested) => {
    const client = createGhostOauthBrokerClient({ apiPost: async () => { throw apiError(code, status); }, hasLoginToken: () => true });
    const result = action === 'refresh'
      ? await client.refresh(slug, { refreshToken: 'rt-1' })
      : await client.exchange(slug, { code: 'c1', redirectUri: 'http://127.0.0.1:53682/callback' });
    expect(result).toEqual({ ok: false, error: 'SERVICE_UNAVAILABLE', invalidGrant: false,
      ...(suggested ? { reauthorizationSuggested: true } : {}) });
  });

  it('建议重新连接的错误码以 401 返回时,不当作登录失效', async () => {
    const client = createGhostOauthBrokerClient({
      apiPost: async () => { throw apiError('JIRA_REAUTHORIZATION_SUGGESTED', 401); }, hasLoginToken: () => true });
    const result = await client.refresh('jira', { refreshToken: 'rt-1' });
    expect(result).toMatchObject({ ok: false, invalidGrant: false });
    expect(result).not.toHaveProperty('reauthorizationSuggested');
  });

  it('exchange:POST 到 /api/integrations/<slug>/oauth/exchange 并映射 bundle', async () => {
    const apiPost = vi.fn(async (path: string, body: Record<string, unknown>) => {
      expect(path).toBe('/api/integrations/jira/oauth/exchange');
      expect(body).toEqual({ code: 'c1', redirectUri: 'http://127.0.0.1:53682/callback' });
      return { accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600, scope: 'read:jira-work' };
    });
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => true });
    const result = await client.exchange('jira', { code: 'c1', redirectUri: 'http://127.0.0.1:53682/callback' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.accessToken).toBe('at-1');
      expect(result.bundle.refreshToken).toBe('rt-1');
      expect(result.bundle.grantedScope).toBe('read:jira-work');
      expect(result.bundle.expiresAt).toBeGreaterThan(Date.now());
    }
  });

  it('bootstrap:feishu 校验 transactionId;slack 仅需 clientId 且不回传 transactionId;jira 不走 bootstrap', async () => {
    const feishuRedirect = 'http://127.0.0.1:53684/callback';
    const slackRedirect = 'https://broker.example.com/slack/bounce';
    const apiPost = vi.fn(async (path: string, body: Record<string, unknown>) => {
      if (path === '/api/integrations/feishu/oauth/bootstrap') {
        expect(body).toEqual({ redirectUri: feishuRedirect });
        return { clientId: 'cli-issued', transactionId: 'tx-1', redirectUri: feishuRedirect, expiresAt: '2026-10-30T00:10:00.000Z' };
      }
      if (path === '/api/integrations/slack/oauth/bootstrap') {
        return { clientId: 'slack-client-1', redirectUri: slackRedirect };
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => true });

    await expect(client.bootstrap!('feishu', { redirectUri: feishuRedirect }))
      .resolves.toEqual({ ok: true, clientId: 'cli-issued', transactionId: 'tx-1' });
    await expect(client.bootstrap!('slack', { redirectUri: slackRedirect }))
      .resolves.toEqual({ ok: true, clientId: 'slack-client-1' });
    await expect(client.bootstrap!('jira', { redirectUri: feishuRedirect })).resolves.toBeNull();
    expect(apiPost).toHaveBeenCalledTimes(2);
    await expect(client.bootstrap!('slack', { redirectUri: 'https://broker.example.com/other/bounce' }))
      .resolves.toMatchObject({ ok: false, error: 'EXCHANGE_FAILED' });

    const missingFeishuTx = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => ({ clientId: 'cli-issued', redirectUri: feishuRedirect })),
      hasLoginToken: () => true,
    });
    await expect(missingFeishuTx.bootstrap!('feishu', { redirectUri: feishuRedirect }))
      .resolves.toMatchObject({ ok: false, error: 'EXCHANGE_FAILED' });
  });

  it('exchange 透传授权事务,服务端据此绑定当时的企业应用版本', async () => {
    const apiPost = vi.fn(async () => ({ accessToken: 'at-1' }));
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => true });
    await client.exchange('feishu', { code: 'c1', redirectUri: 'http://127.0.0.1:53684/callback', transactionId: 'tx-1' });
    expect(apiPost).toHaveBeenCalledWith('/api/integrations/feishu/oauth/exchange', {
      code: 'c1', redirectUri: 'http://127.0.0.1:53684/callback', transactionId: 'tx-1',
    });
  });

  it('refresh:server 401 + 业务错误码(上游拒绝)→ invalidGrant:true', async () => {
    const client = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('JIRA_OAUTH_FAILED', 401, 'upstream rejected');
      }),
      hasLoginToken: () => true,
    });
    await expect(client.refresh('jira', { refreshToken: 'rt-x' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: true,
    });
  });

  it('登录层 401(TOKEN_EXPIRED / UNAUTHORIZED / INVALID_TOKEN / USER_NOT_FOUND)与未知 401 码 → 绝不判 invalidGrant', async () => {
    for (const code of ['TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN', 'USER_NOT_FOUND', 'SOME_FUTURE_CODE']) {
      const client = createGhostOauthBrokerClient({
        apiPost: vi.fn(async () => {
          throw apiError(code, 401);
        }),
        hasLoginToken: () => true,
      });
      await expect(client.refresh('jira', { refreshToken: 'rt-x' })).resolves.toMatchObject({
        ok: false,
        invalidGrant: false,
      });
    }
  });

  it('未登录:不打请求,结构化提示先登录', async () => {
    const apiPost = vi.fn();
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => false });
    const result = await client.exchange('jira', { code: 'c', redirectUri: 'r' });
    expect(result).toMatchObject({ ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false });
    if (!result.ok) expect(result.detail).toContain('登录');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('网络不通(statusCode 0 / NETWORK_ERROR)→ NETWORK', async () => {
    const client = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('NETWORK_ERROR', 0);
      }),
      hasLoginToken: () => true,
    });
    await expect(client.refresh('jira', { refreshToken: 'rt' })).resolves.toMatchObject({
      ok: false,
      error: 'NETWORK',
      invalidGrant: false,
    });
  });

  it('账号能力切换等非传输异常→ EXCHANGE_FAILED,不误报 NETWORK', async () => {
    const client = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw Object.assign(new Error('[PRECONDITION_FAILED] app session is switching'), {
          code: 'PRECONDITION_FAILED',
        });
      }),
      hasLoginToken: () => true,
    });
    await expect(client.refresh('jira', { refreshToken: 'rt' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: false,
    });
  });

  it.each([
    ['HTTP_404', 404],
    ['INTERNAL_ERROR', 503],
  ])('broker 路由或服务不可用(%s / %i)→ SERVICE_UNAVAILABLE', async (code, statusCode) => {
    const client = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError(code, statusCode, 'upstream detail must stay in Main');
      }),
      hasLoginToken: () => true,
    });
    await expect(
      client.exchange('feishu', { code: 'c', redirectUri: 'http://127.0.0.1/callback' }),
    ).resolves.toEqual({
      ok: false,
      error: 'SERVICE_UNAVAILABLE',
      invalidGrant: false,
    });
  });

  it('未知 slug:不打请求直接拒;白名单认 feishu / jira / slack', async () => {
    expect(SUPPORTED_TOKEN_BROKERS.has('jira')).toBe(true);
    expect(SUPPORTED_TOKEN_BROKERS.has('feishu')).toBe(true);
    expect(SUPPORTED_TOKEN_BROKERS.has('slack')).toBe(true);
    const apiPost = vi.fn();
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => true });
    await expect(client.exchange('nope', { code: 'c', redirectUri: 'r' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
    });
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('slack:exchange 省略无 transactionId,refresh 区分 401 SLACK_OAUTH_FAILED 与 502 暂态失败', async () => {
    const apiPost = vi.fn(async () => ({ accessToken: 'xoxe.xoxp-1', refreshToken: 'xoxe-1', expiresIn: 43200, scope: 'search:read' }));
    const client = createGhostOauthBrokerClient({ apiPost, hasLoginToken: () => true });
    await expect(
      client.exchange('slack', { code: 'code-1', redirectUri: 'https://broker.example.com/slack/bounce' }),
    ).resolves.toMatchObject({ ok: true, bundle: { accessToken: 'xoxe.xoxp-1', refreshToken: 'xoxe-1' } });
    expect(apiPost).toHaveBeenCalledWith('/api/integrations/slack/oauth/exchange', {
      code: 'code-1',
      redirectUri: 'https://broker.example.com/slack/bounce',
    });

    const revoked = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('SLACK_OAUTH_FAILED', 401, 'token_revoked');
      }),
      hasLoginToken: () => true,
    });
    await expect(revoked.refresh('slack', { refreshToken: 'rt-1' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: true,
    });

    const transient = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('SLACK_OAUTH_FAILED', 502, 'upstream_5xx');
      }),
      hasLoginToken: () => true,
    });
    await expect(transient.refresh('slack', { refreshToken: 'rt-1' })).resolves.toMatchObject({
      ok: false,
      error: 'SERVICE_UNAVAILABLE',
      invalidGrant: false,
    });
  });

  it('feishu:401 + FEISHU_OAUTH_FAILED(上游拒绝)→ invalidGrant:true;未知 401 码 → false', async () => {
    const rejected = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('FEISHU_OAUTH_FAILED', 401, 'feishu rejected');
      }),
      hasLoginToken: () => true,
    });
    await expect(rejected.refresh('feishu', { refreshToken: 'rt-x' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: true,
    });
    const unknown = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => {
        throw apiError('SOME_FUTURE_CODE', 401);
      }),
      hasLoginToken: () => true,
    });
    await expect(unknown.refresh('feishu', { refreshToken: 'rt-x' })).resolves.toMatchObject({
      ok: false,
      invalidGrant: false,
    });
  });

  it('响应缺 accessToken → EXCHANGE_FAILED', async () => {
    const client = createGhostOauthBrokerClient({
      apiPost: vi.fn(async () => ({ refreshToken: 'rt-only' })),
      hasLoginToken: () => true,
    });
    await expect(client.exchange('jira', { code: 'c', redirectUri: 'r' })).resolves.toMatchObject({
      ok: false,
      error: 'EXCHANGE_FAILED',
    });
  });
});
