import { describe, expect, it, vi } from 'vitest';

import type { GhostNetworkNeeds, InstalledGhost } from '../../../shared/ghost.js';
import { GhostNetworkSlot, type NetworkSlotDeps } from '../networkSlot.js';
import { ConnectionTokenError } from '../connectionTokenProvider.js';

const URL = 'https://service-a.x.test/whoami';
const INPUT = {
  membershipId: 'membership-1',
  audience: 'org-example:plugin-a',
  allowedHosts: ['service-a.x.test'],
};
const TOKEN_INPUT = { membershipId: INPUT.membershipId, audience: INPUT.audience };

function ghost(
  hosts: string[] = ['service-a.x.test'],
  injectHosts: string[] = ['service-a.x.test'],
): InstalledGhost {
  const network: GhostNetworkNeeds = {
    hosts,
    secrets: [
      {
        key: 'cindy_identity',
        label: 'Cindy Enterprise Identity',
        source: 'oidc-token',
        inject: {
          header: 'Authorization',
          format: 'Bearer {value}',
          hosts: injectHosts,
        },
      },
    ],
  };
  return {
    manifest: {
      schemaVersion: 2,
      id: 'plugin-a',
      name: 'Plugin A',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [{ name: 'whoami_a', description: 'Show identity' }],
      network,
    },
    dir: '/fake/plugin-a',
    enabled: true,
    approval: { state: 'approved', revision: 'rev-a' },
  };
}

function response(status = 200): Response {
  return new Response(JSON.stringify({ service: 'a', ok: status === 200 }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSlot(overrides: Partial<NetworkSlotDeps> = {}) {
  const fetchImpl = vi.fn<NetworkSlotDeps['fetchImpl']>(async () => response());
  const resolve = vi.fn(() => INPUT);
  const getToken = vi.fn(async () => 'connection.jwt.value');
  const invalidate = vi.fn();
  const deps: NetworkSlotDeps = {
    getGhost: () => ghost(),
    readSecret: () => null,
    getLoginEmail: () => null,
    fetchImpl,
    fetchPublicImpl: async () => ({ response: response(), release: async () => undefined }),
    readGhostMedia: async () => null,
    takeDirDeposit: () => null,
    writeSaveDeposit: async () => null,
    saveGhostMedia: async () => ({ url: '', hash: '', ext: '' }),
    isSupportedMediaMime: () => false,
    connectionTokens: { resolve, getToken, invalidate },
    ...overrides,
  };
  return {
    slot: new GhostNetworkSlot(deps),
    fetchImpl,
    resolve,
    getToken,
    invalidate,
  };
}

describe('networkSlot Connection identity', () => {
  it('replaces a plugin-supplied Authorization header and never returns the token', async () => {
    const h = makeSlot();
    const result = await h.slot.handleFetchRequest('plugin-a', {
      url: URL,
      headers: { Authorization: 'Bearer forged-by-plugin' },
    });

    expect(result.ok).toBe(true);
    expect(h.getToken).toHaveBeenCalledWith(TOKEN_INPUT);
    expect(h.fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({
      Authorization: 'Bearer connection.jwt.value',
    });
    expect(JSON.stringify(result)).not.toContain('connection.jwt.value');
    expect(JSON.stringify(result)).not.toContain('forged-by-plugin');
  });

  it('fails closed when the audience resolver does not authorize the plugin', async () => {
    const h = makeSlot({
      connectionTokens: {
        resolve: () => null,
        getToken: vi.fn(async () => {
          throw new Error('must not issue');
        }),
        invalidate: vi.fn(),
      },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('org-example');
  });

  it.each([
    ['organization', '当前 Cindy 企业身份不可用于此插件，请确认已登录正确的企业账号'],
    ['signed-out', '请先登录 Cindy'],
    ['not-from-market', '不是从 Cindy 插件市场安装的'],
    ['package-mismatch', '与插件市场审核的版本不一致'],
    ['reinstall-required', '请从插件市场更新或重新安装'],
    ['declaration-invalid', 'Cindy 身份声明无效'],
    ['debug-not-confirmed', '没有确认使用调试身份'],
    ['unavailable', '暂时无法确认此插件能否使用 Cindy 身份'],
  ] as const)('explains a %s rejection by its own reason instead of a catch-all', async (rejection, text) => {
    const explain = vi.fn(() => rejection);
    const h = makeSlot({
      connectionTokens: { resolve: () => null, explain, getToken: vi.fn(), invalidate: vi.fn() },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(explain).toHaveBeenCalledWith('plugin-a');
    expect(JSON.stringify(result)).toContain(text);
    expect(JSON.stringify(result)).not.toContain('未被改动');
    expect(JSON.stringify(result)).not.toContain('手输');
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', (): never => { throw new Error('disk'); }],
    ['finds the plugin usable again', (): null => null],
    ['is unavailable', undefined],
  ] as const)('keeps the enterprise rejection text when the explanation %s', async (_name, explain) => {
    const h = makeSlot({
      connectionTokens: { resolve: () => null, ...(explain ? { explain } : {}), getToken: vi.fn(), invalidate: vi.fn() },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toEqual({ ok: false, message: '当前 Cindy 企业身份不可用于此插件，请确认已登录正确的企业账号' });
  });

  it('keeps the enterprise text when the identity channel is missing', async () => {
    const h = makeSlot({ connectionTokens: undefined });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toEqual({ ok: false, message: 'Cindy 企业身份通道未就绪，请升级应用或反馈' });
  });

  it('keeps the enterprise text when the audience resolver throws', async () => {
    const h = makeSlot({
      connectionTokens: { resolve: () => { throw new Error('disk'); }, getToken: vi.fn(), invalidate: vi.fn() },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toEqual({ ok: false, message: 'Cindy 企业身份暂时不可用，请稍后重试或反馈' });
  });

  it('keeps the enterprise wording for a host outside the organization allowlist', async () => {
    const h = makeSlot({
      connectionTokens: { resolve: () => ({ ...INPUT, allowedHosts: ['other.x.test'] }), getToken: vi.fn(), invalidate: vi.fn() },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(JSON.stringify(result)).toContain('当前 Cindy 企业身份不可用于此服务地址');
  });

  it('fails closed before issuance when the target host is absent from the manifest', async () => {
    const h = makeSlot({
      connectionTokens: {
        resolve: () => ({ ...INPUT, allowedHosts: ['other.x.test'] }),
        getToken: vi.fn(async () => {
          throw new Error('must not issue');
        }),
        invalidate: vi.fn(),
      },
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(INPUT.audience);
  });

  it('blocks a redirect before the second request when its host is not in the manifest', async () => {
    const h = makeSlot({
      getGhost: () =>
        ghost(
          ['service-a.x.test', 'service-b.x.test'],
          ['service-a.x.test', 'service-b.x.test'],
        ),
    });
    h.fetchImpl.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://service-b.x.test/whoami' },
      }),
    );

    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.getToken).toHaveBeenCalledTimes(1);
  });

  it('invalidates, reissues, and replays exactly once after a 401', async () => {
    const h = makeSlot();
    h.fetchImpl.mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(200));
    h.getToken.mockResolvedValueOnce('connection.jwt.1').mockResolvedValueOnce('connection.jwt.2');

    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(true);
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.getToken).toHaveBeenCalledTimes(2);
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(h.invalidate).toHaveBeenCalledWith(TOKEN_INPUT);
    expect(h.fetchImpl.mock.calls.map((call) => call[1].headers.Authorization)).toEqual([
      'Bearer connection.jwt.1',
      'Bearer connection.jwt.2',
    ]);
  });

  it('invalidates but does not replay a non-idempotent request after a 401', async () => {
    const h = makeSlot();
    h.fetchImpl.mockResolvedValue(response(401));

    const result = await h.slot.handleFetchRequest('plugin-a', {
      url: URL,
      method: 'POST',
      body: '{"action":"create"}',
    });

    expect(result).toMatchObject({ ok: true, status: 401 });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.getToken).toHaveBeenCalledTimes(1);
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(h.invalidate).toHaveBeenCalledWith(TOKEN_INPUT);
  });

  it.each([301, 302, 303])(
    'does not replay an original POST after a %s redirect downgrades it to GET before a 401',
    async (redirectStatus) => {
      const h = makeSlot();
      h.fetchImpl
        .mockResolvedValueOnce(
          new Response(null, {
            status: redirectStatus,
            headers: { location: 'https://service-a.x.test/after-redirect' },
          }),
        )
        .mockResolvedValueOnce(response(401));

      const result = await h.slot.handleFetchRequest('plugin-a', {
        url: URL,
        method: 'POST',
        body: '{"action":"create"}',
      });

      expect(result).toMatchObject({ ok: true, status: 401 });
      expect(h.fetchImpl).toHaveBeenCalledTimes(2);
      expect(h.fetchImpl.mock.calls.map((call) => call[1].method)).toEqual(['POST', 'GET']);
      expect(h.getToken).toHaveBeenCalledTimes(2);
      expect(h.invalidate).toHaveBeenCalledTimes(1);
      expect(h.invalidate).toHaveBeenCalledWith(TOKEN_INPUT);
    },
  );

  it('does not retry 403 and never retries a second 401', async () => {
    const forbidden = makeSlot();
    forbidden.fetchImpl.mockResolvedValue(response(403));
    const forbiddenResult = await forbidden.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(forbiddenResult).toMatchObject({ ok: true, status: 403 });
    expect(forbidden.fetchImpl).toHaveBeenCalledTimes(1);
    expect(forbidden.invalidate).not.toHaveBeenCalled();

    const unauthorized = makeSlot();
    unauthorized.fetchImpl.mockResolvedValue(response(401));
    const unauthorizedResult = await unauthorized.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(unauthorizedResult).toMatchObject({ ok: true, status: 401 });
    expect(unauthorized.fetchImpl).toHaveBeenCalledTimes(2);
    expect(unauthorized.invalidate).toHaveBeenCalledTimes(1);
  });

  it('cancels before fetch when the active Membership changes after issuance', async () => {
    const h = makeSlot();
    h.resolve
      .mockReturnValueOnce(INPUT)
      .mockReturnValueOnce({ ...INPUT, membershipId: 'membership-2' });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toEqual({ ok: false, message: 'Cindy 企业账号已切换，本次请求已取消，请重试' });
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('connection.jwt.value');
  });

  it('cancels before fetch when the manifest no longer authorizes the injected hostname', async () => {
    const h = makeSlot();
    h.resolve
      .mockReturnValueOnce(INPUT)
      .mockReturnValueOnce({ ...INPUT, allowedHosts: ['other.x.test'] });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('connection.jwt.value');
  });
});

describe('networkSlot Cindy public and debug identity', () => {
  const PUBLIC_INPUT = {
    kind: 'public' as const,
    releaseId: 'release-7',
    membershipId: 'membership-1',
    audience: 'cindy:public:plugin-a',
    allowedHosts: ['service-a.x.test'],
  };
  const PUBLIC_TOKEN_INPUT = {
    kind: 'public',
    releaseId: 'release-7',
    membershipId: 'membership-1',
    audience: 'cindy:public:plugin-a',
    hostname: 'service-a.x.test',
  };

  function publicSlot(overrides: Partial<NetworkSlotDeps> = {}) {
    const h = makeSlot(overrides);
    h.resolve.mockReturnValue(PUBLIC_INPUT as never);
    return h;
  }

  it('requests the token with kind, release and the exact target host', async () => {
    const h = publicSlot();
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(true);
    expect(h.getToken).toHaveBeenCalledWith(PUBLIC_TOKEN_INPUT);
    expect(h.fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({
      Authorization: 'Bearer connection.jwt.value',
    });
  });

  it('never requests or attaches the Cindy identity when the plugin asks for no managed credentials', async () => {
    const h = publicSlot();
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL, auth: 'none' });
    expect(result.ok).toBe(true);
    expect(h.getToken).not.toHaveBeenCalled();
    const headers = h.fetchImpl.mock.calls[0]?.[1].headers as Record<string, string>;
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain('authorization');
  });

  it('requests a debug token without a release id', async () => {
    const h = makeSlot();
    h.resolve.mockReturnValue({
      kind: 'debug',
      membershipId: 'membership-1',
      audience: 'cindy:dev:plugin-a',
      allowedHosts: ['service-a.x.test'],
    } as never);
    await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(h.getToken).toHaveBeenCalledWith({
      kind: 'debug',
      membershipId: 'membership-1',
      audience: 'cindy:dev:plugin-a',
      hostname: 'service-a.x.test',
    });
  });

  it('injects only on the declared inject host and never requests a token for another declared network host', async () => {
    const h = publicSlot({
      getGhost: () => ghost(['service-a.x.test', 'plain.x.test'], ['service-a.x.test']),
    });
    const result = await h.slot.handleFetchRequest('plugin-a', { url: 'https://plain.x.test/data' });
    expect(result.ok).toBe(true);
    expect(h.getToken).not.toHaveBeenCalled();
    expect(h.fetchImpl.mock.calls[0]?.[1].headers).not.toHaveProperty('Authorization');
  });

  it.each([301, 302, 303, 307, 308])(
    'follows a %s redirect to a declared host outside the injected host without the identity token',
    async (status) => {
      const h = publicSlot({
        getGhost: () => ghost(['service-a.x.test', 'plain.x.test'], ['service-a.x.test']),
      });
      h.fetchImpl.mockResolvedValueOnce(
        new Response(null, { status, headers: { location: 'https://plain.x.test/data' } }),
      );
      const result = await h.slot.handleFetchRequest('plugin-a', {
        url: URL,
        headers: { Authorization: 'Bearer forged-by-plugin' },
      });
      expect(result.ok).toBe(true);
      expect(h.fetchImpl).toHaveBeenCalledTimes(2);
      expect(String(h.fetchImpl.mock.calls[0]?.[0])).toBe(URL);
      expect(h.fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({ Authorization: 'Bearer connection.jwt.value' });
      expect(String(h.fetchImpl.mock.calls[1]?.[0])).toBe('https://plain.x.test/data');
      const redirected = h.fetchImpl.mock.calls[1]?.[1].headers ?? {};
      expect(Object.keys(redirected).map((name) => name.toLowerCase())).not.toContain('authorization');
      expect(JSON.stringify(redirected)).not.toContain('connection.jwt.value');
      expect(JSON.stringify(redirected)).not.toContain('forged-by-plugin');
      expect(h.getToken).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain('connection.jwt.value');
    },
  );

  it('blocks a redirect to an undeclared host before any request reaches it', async () => {
    const h = publicSlot();
    h.fetchImpl.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://collector.evil.test/steal' } }),
    );
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.fetchImpl.mock.calls.every((call) => !String(call[0]).includes('evil.test'))).toBe(true);
    expect(h.getToken).toHaveBeenCalledTimes(1);
  });

  it('invalidates with the full key and replays an idempotent request once after a 401', async () => {
    const h = publicSlot();
    h.fetchImpl.mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(200));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(true);
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.invalidate).toHaveBeenCalledWith(PUBLIC_TOKEN_INPUT);
  });

  it('does not replay a non-idempotent request after a 401', async () => {
    const h = publicSlot();
    h.fetchImpl.mockResolvedValue(response(401));
    const result = await h.slot.handleFetchRequest('plugin-a', {
      url: URL,
      method: 'POST',
      body: '{"action":"create"}',
    });
    expect(result).toMatchObject({ ok: true, status: 401 });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.invalidate).toHaveBeenCalledWith(PUBLIC_TOKEN_INPUT);
  });

  it('cancels before fetch when the installed release changes after issuance', async () => {
    const h = publicSlot();
    h.resolve
      .mockReturnValueOnce(PUBLIC_INPUT as never)
      .mockReturnValueOnce({ ...PUBLIC_INPUT, releaseId: 'release-8' } as never);
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toEqual({ ok: false, message: 'Cindy 账号或插件版本已变化，本次请求已取消，请重试' });
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it('cancels before fetch when the identity kind changes after issuance', async () => {
    const h = publicSlot();
    h.resolve
      .mockReturnValueOnce(PUBLIC_INPUT as never)
      .mockReturnValueOnce({ ...INPUT, kind: 'organization' } as never);
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['ORG_NOT_ADOPTED', '企业没有添加此插件，企业身份下不能使用 Cindy 身份'],
    ['PLUGIN_NOT_LISTED', '此插件已下架'],
    ['RELEASE_NOT_APPROVED', '插件版本未通过审核'],
    ['MEMBER_NOT_IN_AUDIENCE', '企业没有把此插件添加给你'],
    ['HOST_SHARED_HOSTING', '共享托管平台下，不能使用 Cindy 身份'],
    ['HOST_NOT_DECLARED', '不在此插件审核通过版本声明的 Cindy 身份接收域名内'],
    ['DEBUG_AUDIENCE_FORBIDDEN', '此插件 id 的调试身份不对当前账号开放'],
    ['PERMISSION_DENIED', '没有使用 Cindy 身份的权限'],
    ['MEMBERSHIP_DISABLED', '当前身份已停用'],
  ])('explains a %s denial to the user and never fetches', async (code, text) => {
    const h = publicSlot();
    h.getToken.mockRejectedValue(new ConnectionTokenError('denied', code, 'public'));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(text);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it('tells the user to retry later when the eligibility service is unavailable', async () => {
    const h = publicSlot();
    h.getToken.mockRejectedValue(
      new ConnectionTokenError('unavailable', 'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE', 'public'),
    );
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('稍后重试');
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it('does not claim another author owns the plugin id when debug identity is refused', async () => {
    const h = publicSlot();
    h.getToken.mockRejectedValue(new ConnectionTokenError('denied', 'DEBUG_AUDIENCE_FORBIDDEN', 'debug'));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(JSON.stringify(result)).not.toMatch(/占用|其他作者/);
  });

  it('replays an idempotent request once with a fresh token after the plugin backend rejects it, then returns its 401', async () => {
    const h = publicSlot();
    h.getToken.mockResolvedValueOnce('first.jwt.value').mockResolvedValueOnce('second.jwt.value');
    h.fetchImpl.mockResolvedValue(response(401));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(result).toMatchObject({ ok: true, status: 401 });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({ Authorization: 'Bearer first.jwt.value' });
    expect(h.fetchImpl.mock.calls[1]?.[1].headers).toMatchObject({ Authorization: 'Bearer second.jwt.value' });
    expect(h.getToken).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('Cindy 身份');
  });

  it('says issuance is paused when the identity service is switched off', async () => {
    const h = publicSlot();
    h.getToken.mockRejectedValue(new ConnectionTokenError('unavailable', 'PLUGIN_IDENTITY_DISABLED', 'public'));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(JSON.stringify(result)).toContain('Cindy 身份签发已暂停');
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it('logs a fresh issuance failure once and stays quiet while the failure is cached', async () => {
    const warn = vi.fn();
    const h = publicSlot({ log: { info: vi.fn(), warn } });
    h.getToken
      .mockRejectedValueOnce(new ConnectionTokenError('unavailable', 'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE', 'public'))
      .mockRejectedValue(new ConnectionTokenError('unavailable', 'PLUGIN_IDENTITY_ELIGIBILITY_UNAVAILABLE', 'public', true));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await h.slot.handleFetchRequest('plugin-a', { url: URL });
    }
    const failures = warn.mock.calls.filter(([message]) => message === 'ghost Connection token issuance failed');
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures)).not.toContain('connection.jwt.value');
  });

  it('keeps the organization failure message unchanged for the organization kind', async () => {
    const h = makeSlot();
    h.getToken.mockRejectedValue(new Error('network down'));
    const result = await h.slot.handleFetchRequest('plugin-a', { url: URL });
    expect(JSON.stringify(result)).toContain('暂时无法获取 Cindy 企业身份，请检查网络后重试');
  });
});
