import { createHash } from 'node:crypto';
import * as http from 'node:http';
import { describe, expect, it, vi } from 'vitest';

import {
  cancelActiveGhostOauthFlow,
  fetchGhostOauthAvatar,
  fetchGhostOauthIdentity,
  refreshGhostOauthToken,
  startGhostOauthFlow,
  type GhostOauthBrokerClient,
  type GhostOauthClientConfig,
  type GhostOauthFlowResult,
} from '../ghostOauthFlow.js';

vi.mock('@cindy/maker-shared/branding', () => ({ BRAND_NAME: 'ExampleApp' }));

const BASE_CONFIG: GhostOauthClientConfig = {
  authorizeUrl: 'https://auth.example.com/authorize',
  tokenUrl: 'https://auth.example.com/token',
  scopes: ['read:a', 'write:b'],
  clientId: 'client-123',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function browserRedirect(
  authorizeUrl: string,
  params: (u: URL) => Record<string, string>,
  callbackFetch: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(authorizeUrl);
  const redirectUri = url.searchParams.get('redirect_uri');
  if (!redirectUri) throw new Error('authorize URL 缺 redirect_uri');
  const cb = new URL(redirectUri);
  for (const [k, v] of Object.entries(params(url))) cb.searchParams.set(k, v);
  return new Promise((resolve, reject) => {
    setImmediate(() => {
      void (async () => {
        const response = await callbackFetch(cb.toString());
        await response.arrayBuffer();
      })().then(resolve, reject);
    });
  });
}

async function probeFreePort(): Promise<number> {
  const probe = http.createServer();
  const port = await new Promise<number>((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  await new Promise((r) => probe.close(r));
  return port;
}

async function pinnedPortCase<T extends readonly unknown[]>(
  body: (port: number) => Promise<T>,
  attempts = 5,
): Promise<T> {
  let last!: T;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await body(await probeFreePort());
    if (!isListenFailed(last[0])) return last;
  }
  return last;
}

function isListenFailed(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    (value as { error?: unknown }).error === 'LISTEN_FAILED'
  );
}

describe('startGhostOauthFlow', () => {
  it('browserRedirect 把 loopback callback 传输失败直接交给调用方', async () => {
    const authorizeUrl = new URL(BASE_CONFIG.authorizeUrl);
    authorizeUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:1/callback');
    const callbackFailure = new Error('loopback callback unavailable');
    const callbackFetch = vi.fn(async () => {
      throw callbackFailure;
    }) as unknown as typeof fetch;

    await expect(
      browserRedirect(authorizeUrl.toString(), () => ({ code: 'c0', state: 's0' }), callbackFetch),
    ).rejects.toBe(callbackFailure);
  });

  it('happy path:PKCE + state 校验 + code 换 token', async () => {
    let capturedAuthorizeUrl = '';
    let callbackHtml = '';
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const challenge = new URL(capturedAuthorizeUrl).searchParams.get('code_challenge');
      const verifier = form.get('code_verifier');
      expect(verifier).toBeTruthy();
      const derived = createHash('sha256')
        .update(verifier ?? '')
        .digest('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      expect(derived).toBe(challenge);
      expect(form.get('grant_type')).toBe('authorization_code');
      expect(form.get('code')).toBe('code-abc');
      expect(form.get('client_id')).toBe('client-123');
      expect(form.get('client_secret')).toBeNull();
      expect(form.has('resource')).toBe(false);
      expect(String(input)).toBe(BASE_CONFIG.tokenUrl);
      return jsonResponse({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 3600,
        scope: 'read:a',
      });
    });

    const result = await startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        capturedAuthorizeUrl = url;
        const u = new URL(url);
        expect(u.searchParams.get('response_type')).toBe('code');
        expect(u.searchParams.get('scope')).toBe('read:a write:b');
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        return browserRedirect(url, (au) => ({
          code: 'code-abc',
          state: au.searchParams.get('state') ?? '',
        }), async (input, init) => {
          const response = await fetch(input, init);
          callbackHtml = await response.clone().text();
          return response;
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(callbackHtml).toContain('You can close this page and return to ExampleApp.');
    expect(callbackHtml).toContain('>Return to ExampleApp</a>');
    expect(callbackHtml).toContain('<title>Authorization successful · ExampleApp</title>');
    if (result.ok) {
      expect(result.bundle.accessToken).toBe('at-1');
      expect(result.bundle.refreshToken).toBe('rt-1');
      expect(result.bundle.grantedScope).toBe('read:a');
      expect(result.bundle.expiresAt).toBeGreaterThan(Date.now());
      expect(result.bundle.expiresAt).toBeLessThanOrEqual(Date.now() + 3600 * 1000);
    }
  });

  it.each<{
    name: string;
    authorizeUrl: string;
    extraAuthorizeParams: Record<string, string>;
    resources: string[];
  }>([
    {
      name: 'extraAuthorizeParams resource overrides the URL value',
      authorizeUrl: `${BASE_CONFIG.authorizeUrl}?resource=https%3A%2F%2Fold.example.com`,
      extraAuthorizeParams: { resource: 'https://mcp.example.com/mcp?tenant=a&region=b', prompt: 'consent' },
      resources: ['https://mcp.example.com/mcp?tenant=a&region=b'],
    },
    {
      name: 'repeated resource indicators in the authorize URL',
      authorizeUrl: `${BASE_CONFIG.authorizeUrl}?resource=https%3A%2F%2Fa.example.com&resource=https%3A%2F%2Fb.example.com`,
      extraAuthorizeParams: { prompt: 'consent' },
      resources: ['https://a.example.com', 'https://b.example.com'],
    },
  ])('token exchange preserves $name', async ({ authorizeUrl, extraAuthorizeParams, resources }) => {
    let authorizedResources: string[] = [];
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      expect(form.getAll('resource')).toEqual(resources);
      expect(form.getAll('resource')).toEqual(authorizedResources);
      expect(form.has('prompt')).toBe(false);
      expect(form.has('state')).toBe(false);
      return jsonResponse({ access_token: 'fake-resource-token' });
    });
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, authorizeUrl, extraAuthorizeParams },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        authorizedResources = new URL(url).searchParams.getAll('resource');
        return browserRedirect(url, (au) => ({
          code: 'fake-resource-code', state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('clientSecret 提供时进表单;extra 参数上 URL 且保留参数不可覆盖', async () => {
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      expect(form.get('client_secret')).toBe('sec-xyz');
      return jsonResponse({ access_token: 'at-2' });
    });

    const result = await startGhostOauthFlow({
      config: {
        ...BASE_CONFIG,
        clientSecret: 'sec-xyz',
        extraAuthorizeParams: {
          access_type: 'offline',
          audience: 'api.example.com',
          client_id: 'EVIL-OVERRIDE',
          state: 'EVIL-STATE',
        },
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        const u = new URL(url);
        expect(u.searchParams.get('access_type')).toBe('offline');
        expect(u.searchParams.get('audience')).toBe('api.example.com');
        expect(u.searchParams.get('client_id')).toBe('client-123');
        expect(u.searchParams.get('state')).not.toBe('EVIL-STATE');
        return browserRedirect(url, (au) => ({
          code: 'c2',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.refreshToken).toBeNull();
      expect(result.bundle.expiresAt).toBeNull();
    }
  });

  it('pkce:false 时不带 challenge、不发 verifier', async () => {
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      expect(form.get('code_verifier')).toBeNull();
      return jsonResponse({ access_token: 'at-3' });
    });

    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, pkce: false },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        expect(new URL(url).searchParams.get('code_challenge')).toBeNull();
        return browserRedirect(url, (au) => ({
          code: 'c3',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result.ok).toBe(true);
  });

  it('state 不匹配 → 400 拒绝但不结算登录:陈旧/伪造回调后,正确回调仍能完成授权', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'at-stale' }));
    let forgedStatus = 0;
    const result = await startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        const u = new URL(url);
        const cb = new URL(u.searchParams.get('redirect_uri') ?? '');
        const state = u.searchParams.get('state') ?? '';
        setImmediate(() => {
          void (async () => {
            const forged = new URL(cb.toString());
            forged.searchParams.set('code', 'c4');
            forged.searchParams.set('state', 'forged-state');
            forgedStatus = (await fetch(forged.toString())).status;
            const good = new URL(cb.toString());
            good.searchParams.set('code', 'c-good');
            good.searchParams.set('state', state);
            await fetch(good.toString());
          })().catch(() => undefined);
        });
      },
    });
    expect(result).toMatchObject({ ok: true });
    expect(forgedStatus).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('授权服务器回 error 参数 → CALLBACK_INVALID', async () => {
    const result = await startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        return browserRedirect(url, (au) => ({
          error: 'access_denied',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: false, error: 'CALLBACK_INVALID' });
  });

  it("error 含 $' 等替换模式字符: 失败页占位符不泄漏、HTML 照常转义(回归: 函数替换器)", async () => {
    let bodyText = '';
    const result = await startGhostOauthFlow({
      config: BASE_CONFIG,
      brandName: 'Custom & <App>',
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        const u = new URL(url);
        const cb = new URL(u.searchParams.get('redirect_uri') ?? '');
        cb.searchParams.set('error', "$'<b>x</b>$&");
        cb.searchParams.set('state', u.searchParams.get('state') ?? '');
        setImmediate(() => {
          void fetch(cb.toString(), { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } })
            .then(async (r) => {
              bodyText = await r.text();
            })
            .catch(() => undefined);
        });
      },
    });
    expect(result).toMatchObject({ ok: false, error: 'CALLBACK_INVALID' });
    await vi.waitFor(() => expect(bodyText.length).toBeGreaterThan(0));
    expect(bodyText).not.toContain('{detail}');
    expect(bodyText).not.toContain('<b>');
    expect(bodyText).toContain('&lt;b&gt;');
    expect(bodyText).toContain('授权服务器返回错误');
    expect(bodyText).toContain('<title>授权失败 · Custom &amp; &lt;App&gt;</title>');
    expect(bodyText).toContain('>返回 Custom &amp; &lt;App&gt;</a>');
  });

  it('超时 → TIMEOUT', async () => {
    const result = await startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: () => undefined,
      timeoutMs: 50,
    });
    expect(result).toMatchObject({ ok: false, error: 'TIMEOUT' });
  });

  it('cancelActiveGhostOauthFlow → CANCELLED', async () => {
    const pending = startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: () => {
        setImmediate(() => cancelActiveGhostOauthFlow());
      },
    });
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'CANCELLED' });
  });

  it('第二单顶掉在途第一单', async () => {
    let secondDone: Promise<unknown> = Promise.resolve();
    const first = startGhostOauthFlow({
      config: BASE_CONFIG,
      fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-5' })) as unknown as typeof fetch,
      openExternal: () => {
        secondDone = startGhostOauthFlow({
          config: BASE_CONFIG,
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-6' })) as unknown as typeof fetch,
          openExternal: (url2) => {
            return browserRedirect(url2, (au) => ({
              code: 'c6',
              state: au.searchParams.get('state') ?? '',
            }));
          },
        });
      },
    });
    await expect(first).resolves.toMatchObject({ ok: false, error: 'CANCELLED' });
    await expect(secondDone).resolves.toMatchObject({ ok: true });
  });

  it('token 端点非 2xx → EXCHANGE_FAILED,摘要不含凭证', async () => {
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, clientSecret: 'super-secret' },
      fetchImpl: vi.fn(async () =>
        jsonResponse({ error: 'invalid_client', error_description: 'bad client' }, 401),
      ) as unknown as typeof fetch,
      openExternal: (url) => {
        return browserRedirect(url, (au) => ({
          code: 'c7',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: false, error: 'EXCHANGE_FAILED' });
    if (!result.ok) {
      expect(result.detail).toContain('invalid_client');
      expect(result.detail ?? '').not.toContain('super-secret');
    }
  });

  it('redirectPort:回调钉死声明端口(Atlassian 精确匹配场景)', async () => {
    const [result] = await pinnedPortCase(async (freePort) => [
      await startGhostOauthFlow({
        config: { ...BASE_CONFIG, pkce: false, redirectPort: freePort },
        fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-fixed' })) as unknown as typeof fetch,
        openExternal: (url) => {
          const u = new URL(url);
          expect(u.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${freePort}/callback`);
          return browserRedirect(url, (au) => ({
            code: 'c-fixed',
            state: au.searchParams.get('state') ?? '',
          }));
        },
      }),
    ]);
    expect(result).toMatchObject({ ok: true });
  });

  it('redirectPort 被占用 → LISTEN_FAILED,detail 带端口号人话提示', async () => {
    const blocker = http.createServer();
    const heldPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    try {
      const openExternal = vi.fn();
      const result = await startGhostOauthFlow({
        config: { ...BASE_CONFIG, redirectPort: heldPort },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      });
      expect(result).toMatchObject({ ok: false, error: 'LISTEN_FAILED' });
      if (!result.ok) expect(result.detail).toContain(String(heldPort));
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('钉死端口:第二单顶掉第一单后立刻复用同一端口(自家僵尸监听自愈,无需回收器)', async () => {
    let secondDone: Promise<unknown> = Promise.resolve();
    const firstResult = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, pkce: false },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        const redirectUri = new URL(url).searchParams.get('redirect_uri');
        if (!redirectUri) throw new Error('authorize URL 缺 redirect_uri');
        const fixedPort = Number(new URL(redirectUri).port);
        if (!fixedPort) throw new Error('redirect_uri 缺端口');

        secondDone = startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-heal' })) as unknown as typeof fetch,
          openExternal: (url2) => {
            return browserRedirect(url2, (au) => ({
              code: 'c-heal',
              state: au.searchParams.get('state') ?? '',
            }));
          },
        });
      },
    });
    const secondResult = await secondDone;
    expect(firstResult).toMatchObject({ ok: false, error: 'CANCELLED' });
    expect(secondResult).toMatchObject({ ok: true });
  });

  it('钉死端口:第二单还在排队时第三单进场——前两单 CANCELLED,最后一单赢', async () => {
    const neverOpen = vi.fn();
    let secondDone: Promise<unknown> = Promise.resolve();
    let thirdDone: Promise<unknown> = Promise.resolve();
    const firstResult = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, pkce: false },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        const redirectUri = new URL(url).searchParams.get('redirect_uri');
        if (!redirectUri) throw new Error('authorize URL 缺 redirect_uri');
        const fixedPort = Number(new URL(redirectUri).port);
        if (!fixedPort) throw new Error('redirect_uri 缺端口');

        secondDone = startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort },
          fetchImpl: vi.fn() as unknown as typeof fetch,
          openExternal: neverOpen,
        });
        thirdDone = startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-third' })) as unknown as typeof fetch,
          openExternal: (url3) => {
            return browserRedirect(url3, (au) => ({
              code: 'c-third',
              state: au.searchParams.get('state') ?? '',
            }));
          },
        });
      },
    });
    const secondResult = await secondDone;
    const thirdResult = await thirdDone;
    expect(firstResult).toMatchObject({ ok: false, error: 'CANCELLED' });
    expect(secondResult).toMatchObject({ ok: false, error: 'CANCELLED' });
    expect(thirdResult).toMatchObject({ ok: true });
    expect(neverOpen).not.toHaveBeenCalled();
  });

  it('redirectPort 被外部占用:reclaimPort 回收成功后自动重试并完成授权', async () => {
    const blocker = http.createServer();
    const heldPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    const reclaimPort = vi.fn(async (p: number) => {
      expect(p).toBe(heldPort);
      await new Promise((r) => blocker.close(r));
      return true;
    });
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, pkce: false, redirectPort: heldPort },
      fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-reclaim' })) as unknown as typeof fetch,
      openExternal: (url) => {
        return browserRedirect(url, (au) => ({
          code: 'c-reclaim',
          state: au.searchParams.get('state') ?? '',
        }));
      },
      reclaimPort,
    });
    expect(result).toMatchObject({ ok: true });
    expect(reclaimPort).toHaveBeenCalledTimes(1);
  });

  it('redirectPort 被外部占用且 reclaimPort 回收失败 → LISTEN_FAILED,不拉浏览器', async () => {
    const blocker = http.createServer();
    const heldPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    try {
      const openExternal = vi.fn();
      const reclaimPort = vi.fn(async () => false);
      const result = await startGhostOauthFlow({
        config: { ...BASE_CONFIG, redirectPort: heldPort },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
        reclaimPort,
      });
      expect(result).toMatchObject({ ok: false, error: 'LISTEN_FAILED' });
      if (!result.ok) expect(result.detail).toContain(String(heldPort));
      expect(reclaimPort).toHaveBeenCalledTimes(1);
      expect(openExternal).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('tokenBroker:code 交给 broker,不直连 token 端点;PKCE 缺省开,verifier 透传 broker', async () => {
    const fetchImpl = vi.fn();
    let challengeFromUrl: string | null = null;
    const broker: GhostOauthBrokerClient = {
      exchange: vi.fn(
        async (slug: string, params: { code: string; redirectUri: string; codeVerifier?: string }) => {
          expect(slug).toBe('jira');
          expect(params.code).toBe('c-broker');
          expect(params.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
          expect(typeof params.codeVerifier).toBe('string');
          const digest = createHash('sha256')
            .update(params.codeVerifier as string)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
          expect(digest).toBe(challengeFromUrl);
          return {
            ok: true as const,
            bundle: { accessToken: 'at-b', refreshToken: 'rt-b', expiresAt: Date.now() + 1000, grantedScope: null },
          };
        },
      ),
      refresh: vi.fn(),
    };
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, tokenBroker: 'jira' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      broker,
      openExternal: (url) => {
        challengeFromUrl = new URL(url).searchParams.get('code_challenge');
        expect(challengeFromUrl).toBeTruthy();
        return browserRedirect(url, (au) => ({
          code: 'c-broker',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.bundle.accessToken).toBe('at-b');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(broker.exchange).toHaveBeenCalledTimes(1);
  });

  it('tokenBroker 服务不可用时保留 SERVICE_UNAVAILABLE 分类', async () => {
    const broker: GhostOauthBrokerClient = {
      exchange: vi.fn(async () => ({
        ok: false as const,
        error: 'SERVICE_UNAVAILABLE' as const,
        invalidGrant: false,
      })),
      refresh: vi.fn(),
    };
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, tokenBroker: 'feishu' },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      broker,
      openExternal: (url) => {
        return browserRedirect(url, (authorizeUrl) => ({
          code: 'c-unavailable',
          state: authorizeUrl.searchParams.get('state') ?? '',
        }));
      },
    });

    expect(result).toEqual({ ok: false, error: 'SERVICE_UNAVAILABLE', detail: undefined });
  });

  it('服务端签发应用身份失败:不拉浏览器,保留错误分类', async () => {
    const openExternal = vi.fn();
    const broker: GhostOauthBrokerClient = {
      bootstrap: vi.fn(async () => ({ ok: false as const, error: 'SERVICE_UNAVAILABLE' as const })),
      exchange: vi.fn(),
      refresh: vi.fn(),
    };
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, clientId: undefined, tokenBroker: 'feishu' },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      broker,
      openExternal,
    });
    expect(result).toMatchObject({ ok: false, error: 'SERVICE_UNAVAILABLE' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(broker.exchange).not.toHaveBeenCalled();
  });

  it('取服务端应用身份时卡住:再点连接即顶掉前一单,不拉浏览器、不阻塞新一单', async () => {
    const firstOpen = vi.fn();
    let secondDone: Promise<unknown> = Promise.resolve();
    const hanging: GhostOauthBrokerClient = {
      bootstrap: vi.fn(() => {
        secondDone = startGhostOauthFlow({
          config: BASE_CONFIG,
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-next' })) as unknown as typeof fetch,
          openExternal: (url) => browserRedirect(url, (au) => ({
            code: 'c-next',
            state: au.searchParams.get('state') ?? '',
          })),
        });
        return new Promise<never>(() => undefined);
      }),
      exchange: vi.fn(),
      refresh: vi.fn(),
    };
    const first = startGhostOauthFlow({
      config: { ...BASE_CONFIG, tokenBroker: 'feishu' },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      broker: hanging,
      openExternal: firstOpen,
    });
    await expect(first).resolves.toMatchObject({ ok: false, error: 'CANCELLED' });
    await expect(secondDone).resolves.toMatchObject({ ok: true });
    expect(firstOpen).not.toHaveBeenCalled();
  });

  it('取服务端应用身份超过整单时限 → TIMEOUT,不拉浏览器', async () => {
    const openExternal = vi.fn();
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, tokenBroker: 'feishu' },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      broker: { bootstrap: () => new Promise<never>(() => undefined), exchange: vi.fn(), refresh: vi.fn() },
      openExternal,
      timeoutMs: 50,
    });
    expect(result).toMatchObject({ ok: false, error: 'TIMEOUT' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('tokenBroker + pkce:false(jira/slack 形态):授权页无 challenge,broker 不收 verifier', async () => {
    const broker: GhostOauthBrokerClient = {
      exchange: vi.fn(
        async (_slug: string, params: { code: string; redirectUri: string; codeVerifier?: string }) => {
          expect(params.codeVerifier).toBeUndefined();
          return {
            ok: true as const,
            bundle: { accessToken: 'at-np', refreshToken: null, expiresAt: null, grantedScope: null },
          };
        },
      ),
      refresh: vi.fn(),
    };
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, tokenBroker: 'jira', pkce: false },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      broker,
      openExternal: (url) => {
        expect(new URL(url).searchParams.get('code_challenge')).toBeNull();
        return browserRedirect(url, (au) => ({
          code: 'c-np',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: true });
  });

  it('tokenBroker 声明但未接线 broker → INVALID_CONFIG,不拉浏览器', async () => {
    const openExternal = vi.fn();
    await expect(
      startGhostOauthFlow({
        config: { ...BASE_CONFIG, tokenBroker: 'jira' },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('publicRedirectUri:authorize URL 与 broker exchange 都用公网弹跳地址,本地监听仍在 loopback', async () => {
    const PUBLIC_URI = 'https://broker.example.com/jira/bounce';
    const [result, broker, capturedRedirectParam] = await pinnedPortCase(
      async (
        fixedPort,
      ): Promise<[GhostOauthFlowResult, GhostOauthBrokerClient, string | null]> => {
        let captured: string | null = null;
        const brokerClient: GhostOauthBrokerClient = {
          exchange: vi.fn(async (slug: string, params: { code: string; redirectUri: string }) => {
            expect(slug).toBe('jira');
            expect(params.code).toBe('c-pub');
            expect(params.redirectUri).toBe(PUBLIC_URI);
            return {
              ok: true as const,
              bundle: { accessToken: 'at-pub', refreshToken: 'rt-pub', expiresAt: Date.now() + 1000, grantedScope: null },
            };
          }),
          refresh: vi.fn(),
        };
        const flowResult = await startGhostOauthFlow({
          config: { ...BASE_CONFIG, tokenBroker: 'jira', redirectPort: fixedPort, publicRedirectUri: PUBLIC_URI },
          fetchImpl: vi.fn() as unknown as typeof fetch,
          broker: brokerClient,
          openExternal: (url) => {
            captured = new URL(url).searchParams.get('redirect_uri');
            const cb = new URL(`http://127.0.0.1:${fixedPort}/callback`);
            cb.searchParams.set('code', 'c-pub');
            cb.searchParams.set('state', new URL(url).searchParams.get('state') ?? '');
            setImmediate(() => {
              void fetch(cb.toString()).catch(() => undefined);
            });
          },
        });
        return [flowResult, brokerClient, captured];
      },
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.bundle.accessToken).toBe('at-pub');
    expect(capturedRedirectParam).toBe(PUBLIC_URI);
    expect(broker.exchange).toHaveBeenCalledTimes(1);
  });

  it('callbackPath 非默认:声明路径收回调成功,缺省 /callback 404', async () => {
    const [result, defaultPathStatus] = await pinnedPortCase(
      async (fixedPort): Promise<[GhostOauthFlowResult, number]> => {
        let status = 0;
        const flow = await startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort, callbackPath: '/slack-mcp/callback' },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-cbp' })) as unknown as typeof fetch,
          openExternal: (url) => {
            const u = new URL(url);
            expect(u.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${fixedPort}/slack-mcp/callback`);
            const state = u.searchParams.get('state') ?? '';
            setImmediate(() => {
              void (async () => {
                const res404 = await fetch(`http://127.0.0.1:${fixedPort}/callback?code=x&state=${state}`);
                status = res404.status;
                await fetch(`http://127.0.0.1:${fixedPort}/slack-mcp/callback?code=c-cbp&state=${state}`);
              })().catch(() => undefined);
            });
          },
        });
        return [flow, status];
      },
    );
    expect(result).toMatchObject({ ok: true });
    expect(defaultPathStatus).toBe(404);
  });

  it('跨源 code 投递(#810):声明域的 OPTIONS 预检拿到 CORS/PNA 头,GET 投递带头成功;非法来源拿不到头;无 Origin 的 302 回调不变', async () => {
    type CorsProbes = {
      preflightAllowed: Response;
      preflightEvil: Response;
      delivery: Response;
    };
    const [result, probes] = await pinnedPortCase(
      async (fixedPort): Promise<[GhostOauthFlowResult, CorsProbes]> => {
        let browserWork: Promise<CorsProbes> | null = null;
        const flow = await startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-cors' })) as unknown as typeof fetch,
          openExternal: (url) => {
            const state = new URL(url).searchParams.get('state') ?? '';
            const cb = `http://127.0.0.1:${fixedPort}/callback`;
            browserWork = (async () => {
              const preflightAllowed = await fetch(cb, {
                method: 'OPTIONS',
                headers: { origin: 'https://auth.example.com' },
              });
              const preflightEvil = await fetch(cb, {
                method: 'OPTIONS',
                headers: { origin: 'https://evil.example' },
              });
              const delivery = await fetch(`${cb}?code=c-cors&state=${state}`, {
                headers: { origin: 'https://auth.example.com' },
              });
              return { preflightAllowed, preflightEvil, delivery };
            })();
          },
        });
        return [flow, (await browserWork) ?? ({} as CorsProbes)];
      },
    );
    expect(result).toMatchObject({ ok: true });
    const { preflightAllowed, preflightEvil, delivery } = probes;

    expect(preflightAllowed!.status).toBe(204);
    expect(preflightAllowed!.headers.get('access-control-allow-origin')).toBe(
      'https://auth.example.com',
    );
    expect(preflightAllowed!.headers.get('access-control-allow-private-network')).toBe('true');
    expect(preflightAllowed!.headers.get('access-control-allow-methods')).toContain('OPTIONS');

    expect(preflightEvil!.status).toBe(204);
    expect(preflightEvil!.headers.get('access-control-allow-origin')).toBeNull();
    expect(preflightEvil!.headers.get('access-control-allow-private-network')).toBeNull();

    expect(delivery!.status).toBe(200);
    expect(delivery!.headers.get('access-control-allow-origin')).toBe('https://auth.example.com');
  });

  it('consent 页与授权端点不同域:hosts 白名单命中的 https origin 也允许投递(#841 review)', async () => {
    const [result, preflightConsent, preflightOther] = await pinnedPortCase(
      async (
        fixedPort,
      ): Promise<[GhostOauthFlowResult, Response | null, Response | null]> => {
        let consent: Response | null = null;
        let other: Response | null = null;
        const flow = await startGhostOauthFlow({
          config: {
            ...BASE_CONFIG,
            pkce: false,
            redirectPort: fixedPort,
            corsDeliveryHosts: ['accounts.example.org', '*.wild.example.org'],
          },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-hosts' })) as unknown as typeof fetch,
          openExternal: (url) => {
            const state = new URL(url).searchParams.get('state') ?? '';
            const cb = `http://127.0.0.1:${fixedPort}/callback`;
            setImmediate(() => {
              void (async () => {
                consent = await fetch(cb, {
                  method: 'OPTIONS',
                  headers: { origin: 'https://accounts.example.org' },
                });
                other = await fetch(cb, {
                  method: 'OPTIONS',
                  headers: { origin: 'http://accounts.example.org' },
                });
                await fetch(`${cb}?code=c-hosts&state=${state}`, {
                  headers: { origin: 'https://sub.wild.example.org' },
                });
              })().catch(() => undefined);
            });
          },
        });
        return [flow, consent, other];
      },
    );
    expect(result).toMatchObject({ ok: true });
    expect(preflightConsent!.headers.get('access-control-allow-origin')).toBe(
      'https://accounts.example.org',
    );
    expect(preflightConsent!.headers.get('access-control-allow-private-network')).toBe('true');
    expect(preflightOther!.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('跨源投递的 state 校验不放松:声明域带错 state 投递 → 400 带 CORS 头且不结算,正确投递仍成功', async () => {
    const [result, badDelivery] = await pinnedPortCase(
      async (fixedPort): Promise<[GhostOauthFlowResult, Response | null]> => {
        let bad: Response | null = null;
        const flow = await startGhostOauthFlow({
          config: { ...BASE_CONFIG, pkce: false, redirectPort: fixedPort },
          fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'x' })) as unknown as typeof fetch,
          openExternal: (url) => {
            const state = new URL(url).searchParams.get('state') ?? '';
            const cb = `http://127.0.0.1:${fixedPort}/callback`;
            setImmediate(() => {
              void (async () => {
                bad = await fetch(`${cb}?code=c-bad&state=WRONG`, {
                  headers: { origin: 'https://auth.example.com' },
                });
                await fetch(`${cb}?code=c-ok&state=${state}`, {
                  headers: { origin: 'https://auth.example.com' },
                });
              })().catch(() => undefined);
            });
          },
        });
        return [flow, bad];
      },
    );
    expect(result).toMatchObject({ ok: true });
    expect(badDelivery!.status).toBe(400);
    expect(badDelivery!.headers.get('access-control-allow-origin')).toBe('https://auth.example.com');
  });

  it('publicRedirectUri 为 http → INVALID_CONFIG,不拉浏览器', async () => {
    const openExternal = vi.fn();
    await expect(
      startGhostOauthFlow({
        config: { ...BASE_CONFIG, publicRedirectUri: 'http://broker.example.com/slack-mcp/bounce' },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('scopeDelimiter ",":authorize URL 的 scope 参数逗号拼接(Slack 形态)', async () => {
    const result = await startGhostOauthFlow({
      config: { ...BASE_CONFIG, scopeDelimiter: ',' },
      fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-sd' })) as unknown as typeof fetch,
      openExternal: (url) => {
        expect(new URL(url).searchParams.get('scope')).toBe('read:a,write:b');
        return browserRedirect(url, (au) => ({
          code: 'c-sd',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: true });
  });

  it('scopeParam "user_scope" + broker bootstrap 无 transactionId(Slack OAuth v2 形态)', async () => {
    const exchange = vi.fn(async (_slug: string, _req: Record<string, unknown>) => ({
      ok: true as const,
      bundle: { accessToken: 'xoxe.xoxp-1', refreshToken: 'xoxe-1', expiresAt: null, grantedScope: 'search:read,users:read' },
    }));
    const bootstrap = vi.fn(async () => ({ ok: true as const, clientId: 'slack-client-id' }));
    const result = await startGhostOauthFlow({
      config: {
        authorizeUrl: 'https://slack.com/oauth/v2/authorize',
        tokenUrl: 'https://slack.com/api/oauth.v2.access',
        scopes: ['search:read', 'users:read'],
        scopeDelimiter: ',',
        scopeParam: 'user_scope',
        pkce: false,
        tokenBroker: 'slack',
        extraAuthorizeParams: { user_scope: 'should-be-ignored' },
      },
      broker: {
        bootstrap,
        exchange,
        refresh: vi.fn(),
      },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        const parsed = new URL(url);
        expect(parsed.searchParams.get('client_id')).toBe('slack-client-id');
        expect(parsed.searchParams.get('user_scope')).toBe('search:read,users:read');
        expect(parsed.searchParams.get('scope')).toBeNull();
        return browserRedirect(url, (au) => ({
          code: 'slack-code-1',
          state: au.searchParams.get('state') ?? '',
        }));
      },
    });
    expect(result).toMatchObject({ ok: true });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledWith('slack', expect.objectContaining({ code: 'slack-code-1' }));
    expect(exchange.mock.calls[0]?.[1]).not.toHaveProperty('transactionId');
  });

  it('非 https 端点 / 缺 clientId → INVALID_CONFIG', async () => {
    const openExternal = vi.fn();
    await expect(
      startGhostOauthFlow({
        config: { ...BASE_CONFIG, authorizeUrl: 'http://auth.example.com/authorize' },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    await expect(
      startGhostOauthFlow({
        config: { ...BASE_CONFIG, clientId: '' },
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('refreshGhostOauthToken', () => {
  it('轮换型服务商:响应带新 refresh token 时用新的', async () => {
    const result = await refreshGhostOauthToken({
      config: BASE_CONFIG,
      refreshToken: 'rt-old',
      fetchImpl: vi.fn(async (_i: unknown, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body ?? ''));
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe('rt-old');
        return jsonResponse({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 });
      }) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.bundle.refreshToken).toBe('rt-new');
  });

  it('非轮换型服务商:响应不带 refresh token 时沿用旧的', async () => {
    const result = await refreshGhostOauthToken({
      config: BASE_CONFIG,
      refreshToken: 'rt-keep',
      fetchImpl: vi.fn(async () => jsonResponse({ access_token: 'at-new' })) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.bundle.refreshToken).toBe('rt-keep');
  });

  it('invalid_grant → invalidGrant:true(调用方作废存量引导重授权)', async () => {
    const result = await refreshGhostOauthToken({
      config: BASE_CONFIG,
      refreshToken: 'rt-revoked',
      fetchImpl: vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400)) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, error: 'EXCHANGE_FAILED', invalidGrant: true });
  });

  it('网络异常 → NETWORK 且 invalidGrant:false', async () => {
    const result = await refreshGhostOauthToken({
      config: BASE_CONFIG,
      refreshToken: 'rt-x',
      fetchImpl: vi.fn(async () => {
        throw new Error('ECONNRESET');
      }) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, error: 'NETWORK', invalidGrant: false });
  });

  it('tokenBroker:refresh 走 broker,invalidGrant 原样透传;broker 未回新 rt 时沿用旧的', async () => {
    const fetchImpl = vi.fn();
    const brokerOk: GhostOauthBrokerClient = {
      exchange: vi.fn(),
      refresh: vi.fn(async (slug: string, params: { refreshToken: string }) => {
        expect(slug).toBe('jira');
        expect(params.refreshToken).toBe('rt-old');
        return {
          ok: true as const,
          bundle: { accessToken: 'at-nb', refreshToken: null, expiresAt: null, grantedScope: null },
        };
      }),
    };
    const ok = await refreshGhostOauthToken({
      config: { ...BASE_CONFIG, tokenBroker: 'jira' },
      refreshToken: 'rt-old',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      broker: brokerOk,
    });
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok) expect(ok.bundle.refreshToken).toBe('rt-old');
    expect(fetchImpl).not.toHaveBeenCalled();

    const brokerRejected: GhostOauthBrokerClient = {
      exchange: vi.fn(),
      refresh: vi.fn(async () => ({
        ok: false as const,
        error: 'EXCHANGE_FAILED' as const,
        invalidGrant: true,
        detail: 'JIRA_OAUTH_FAILED refresh rejected',
      })),
    };
    await expect(
      refreshGhostOauthToken({
        config: { ...BASE_CONFIG, tokenBroker: 'jira' },
        refreshToken: 'rt-old',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        broker: brokerRejected,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'EXCHANGE_FAILED', invalidGrant: true });
  });

  it('tokenBroker 声明但未接线 broker → EXCHANGE_FAILED 且不作废存量(invalidGrant:false)', async () => {
    await expect(
      refreshGhostOauthToken({
        config: { ...BASE_CONFIG, tokenBroker: 'jira' },
        refreshToken: 'rt-keep',
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).resolves.toMatchObject({ ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false });
  });
});

describe('fetchGhostOauthIdentity', () => {
  it('点分路径取标签(未声明模板时 display 为 null)', async () => {
    const identity = await fetchGhostOauthIdentity({
      url: 'https://api.example.com/me',
      labelPath: 'user.email',
      accessToken: 'at-1',
      fetchImpl: vi.fn(async (_i: unknown, init?: RequestInit) => {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer at-1');
        return jsonResponse({ user: { email: 'a@b.com' } });
      }) as unknown as typeof fetch,
    });
    expect(identity).toEqual({ label: 'a@b.com', display: null, avatarUrl: null });
  });

  it('displayTemplate 渲染展示名(多占位符,同一份响应取值)', async () => {
    const identity = await fetchGhostOauthIdentity({
      url: 'https://slack.com/api/auth.test',
      labelPath: 'user_id',
      displayTemplate: '{team} · {user}',
      accessToken: 'at-1',
      fetchImpl: vi.fn(async () =>
        jsonResponse({ ok: true, team: 'acme', user: 'devuser', user_id: 'U0EXAMPLE1' }),
      ) as unknown as typeof fetch,
    });
    expect(identity).toEqual({ label: 'U0EXAMPLE1', display: 'acme · devuser', avatarUrl: null });
  });

  it('模板任一占位符取不到值 → display 降级 null,label 不受影响', async () => {
    const identity = await fetchGhostOauthIdentity({
      url: 'https://slack.com/api/auth.test',
      labelPath: 'user_id',
      displayTemplate: '{team} · {user}',
      accessToken: 'at-1',
      fetchImpl: vi.fn(async () => jsonResponse({ ok: true, user_id: 'U0EXAMPLE1', team: 42 })) as unknown as typeof fetch,
    });
    expect(identity).toEqual({ label: 'U0EXAMPLE1', display: null, avatarUrl: null });
  });

  it('路径不存在 / 非字符串 / 非 https / 请求失败 → 双 null(纯展示,不阻断)', async () => {
    const none = { label: null, display: null, avatarUrl: null };
    const okFetch = vi.fn(async () => jsonResponse({ user: { email: 42 } })) as unknown as typeof fetch;
    await expect(
      fetchGhostOauthIdentity({ url: 'https://x.com/me', labelPath: 'user.email', accessToken: 'a', fetchImpl: okFetch }),
    ).resolves.toEqual(none);
    await expect(
      fetchGhostOauthIdentity({ url: 'http://x.com/me', labelPath: 'e', accessToken: 'a', fetchImpl: okFetch }),
    ).resolves.toEqual(none);
    await expect(
      fetchGhostOauthIdentity({
        url: 'https://x.com/me',
        labelPath: 'e',
        accessToken: 'a',
        fetchImpl: vi.fn(async () => {
          throw new Error('boom');
        }) as unknown as typeof fetch,
      }),
    ).resolves.toEqual(none);
  });

  it('avatarPath 取头像 https 地址;非 https / 非字符串降级 null(label 不受影响)', async () => {
    const mk = (avatar: unknown) =>
      fetchGhostOauthIdentity({
        url: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
        labelPath: 'data.union_id',
        avatarPath: 'data.avatar_thumb',
        accessToken: 'at-1',
        fetchImpl: vi.fn(async () =>
          jsonResponse({ data: { union_id: 'on_x', avatar_thumb: avatar } }),
        ) as unknown as typeof fetch,
      });
    await expect(mk('https://cdn.example.com/a.png')).resolves.toEqual({
      label: 'on_x',
      display: null,
      avatarUrl: 'https://cdn.example.com/a.png',
    });
    await expect(mk('http://cdn.example.com/a.png')).resolves.toMatchObject({ avatarUrl: null });
    await expect(mk(42)).resolves.toMatchObject({ label: 'on_x', avatarUrl: null });
  });
});

describe('fetchGhostOauthAvatar', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const imageResponse = (mime: string, bytes: Buffer = pngBytes): Response =>
    new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': mime } });
  const hopOf = (respond: (url: string, init: RequestInit) => Promise<Response> | Response) => {
    const release = vi.fn(async () => {});
    const hop = vi.fn(async (url: string, init: RequestInit) => ({ response: await respond(url, init), release }));
    return { hop, release };
  };

  it('图片响应转 data URL;不带 Authorization、不让底层自动跟随跳转,并归还连接', async () => {
    const { hop, release } = hopOf((_url, init) => {
      expect(new Headers(init.headers).get('Authorization')).toBeNull();
      expect(init.redirect).toBe('manual');
      return imageResponse('image/png');
    });
    await expect(fetchGhostOauthAvatar({ url: 'https://cdn.example.com/a.png', fetchHop: hop }))
      .resolves.toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('跳转逐跳经受防护通道;跳到非 https 或超过跳数上限即放弃', async () => {
    const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });
    const followed = hopOf((url) => (url.endsWith('/a.png') ? redirect('/b.png') : imageResponse('image/png')));
    await expect(fetchGhostOauthAvatar({ url: 'https://cdn.example.com/a.png', fetchHop: followed.hop }))
      .resolves.toMatch(/^data:image\/png;base64,/);
    expect(followed.hop.mock.calls.map((c) => c[0]))
      .toEqual(['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png']);

    const toHttp = hopOf(() => redirect('http://127.0.0.1/secret.png'));
    await expect(fetchGhostOauthAvatar({ url: 'https://cdn.example.com/a.png', fetchHop: toHttp.hop })).resolves.toBeNull();
    expect(toHttp.hop).toHaveBeenCalledTimes(1);

    const loop = hopOf(() => redirect('https://cdn.example.com/a.png'));
    await expect(fetchGhostOauthAvatar({ url: 'https://cdn.example.com/a.png', fetchHop: loop.hop })).resolves.toBeNull();
    expect(loop.hop).toHaveBeenCalledTimes(4);
    expect(loop.release).toHaveBeenCalledTimes(4);
  });

  it('非 https / 非图片 mime / 流式超限 / 通道拒绝 / 超时 → null(best-effort 不阻断)', async () => {
    const never = vi.fn();
    await expect(fetchGhostOauthAvatar({ url: 'http://cdn.example.com/a.png', fetchHop: never })).resolves.toBeNull();
    expect(never).not.toHaveBeenCalled();
    await expect(fetchGhostOauthAvatar({
      url: 'https://cdn.example.com/a.html', fetchHop: hopOf(() => imageResponse('text/html')).hop,
    })).resolves.toBeNull();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    await expect(fetchGhostOauthAvatar({
      url: 'https://cdn.example.com/big.png',
      fetchHop: hopOf(() => new Response(endless, { status: 200, headers: { 'Content-Type': 'image/png' } })).hop,
    })).resolves.toBeNull();
    expect(pulled).toBeLessThan(8);
    await expect(fetchGhostOauthAvatar({
      url: 'https://intranet.example/a.png',
      fetchHop: vi.fn(async () => {
        throw new Error('SSRF blocked');
      }),
    })).resolves.toBeNull();
    await expect(fetchGhostOauthAvatar({
      url: 'https://slow.example/a.png',
      timeoutMs: 1,
      fetchHop: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    })).resolves.toBeNull();
  });
});

describe('设备码登录(RFC 8628)', () => {
  const DEVICE_CONFIG: GhostOauthClientConfig = {
    ...BASE_CONFIG,
    deviceAuthorizationUrl: 'https://auth.example.com/device',
    clientSecret: 'secret-xyz',
  };

  type Step = { status?: number; body: Record<string, unknown> };
  function deviceFetch(device: Record<string, unknown>, polls: Step[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url) === DEVICE_CONFIG.deviceAuthorizationUrl) return jsonResponse(device);
      const next = polls.shift();
      if (!next) throw new Error('unexpected poll');
      return jsonResponse(next.body, next.status ?? (next.body.access_token ? 200 : 400));
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  async function runWithTimers(promise: Promise<GhostOauthFlowResult>): Promise<GhostOauthFlowResult> {
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void promise.then(markSettled, markSettled);
    for (let i = 0; i < 50 && !settled; i += 1) await vi.advanceTimersByTimeAsync(5_000);
    return promise;
  }

  it('带码确认页:Basic 认证申请验证码、直接拉起确认页,pending/slow_down 后领到令牌', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { fetchImpl, calls } = deviceFetch(
        {
          device_code: 'dev-code-1',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://auth.example.com/verify',
          verification_uri_complete: 'https://auth.example.com/verify?user_code=ABCD-EFGH',
          expires_in: 300,
          interval: 1,
        },
        [
          { body: { error: 'authorization_pending' } },
          { body: { error: 'slow_down' } },
          { body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 7200, scope: 'read:a' } },
        ],
      );
      const openExternal = vi.fn();
      const presentDeviceUserCode = vi.fn();
      const result = await runWithTimers(
        startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal, fetchImpl, presentDeviceUserCode }),
      );
      expect(result).toMatchObject({
        ok: true,
        bundle: { accessToken: 'at-1', refreshToken: 'rt-1', grantedScope: 'read:a' },
      });
      expect(openExternal).toHaveBeenCalledWith('https://auth.example.com/verify?user_code=ABCD-EFGH');
      expect(presentDeviceUserCode).not.toHaveBeenCalled();
      const [deviceCall, ...polls] = calls;
      expect(new Headers(deviceCall!.init.headers).get('Authorization')).toBe(
        `Basic ${Buffer.from('client-123:secret-xyz').toString('base64')}`,
      );
      expect(Object.fromEntries(new URLSearchParams(String(deviceCall!.init.body)))).toEqual({
        client_id: 'client-123',
        scope: 'read:a write:b',
      });
      expect(polls).toHaveLength(3);
      expect(calls.every((call) => call.init.redirect === 'error')).toBe(true);
      expect(Object.fromEntries(new URLSearchParams(String(polls[0]!.init.body)))).toEqual({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: 'dev-code-1',
        client_id: 'client-123',
        client_secret: 'secret-xyz',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns NETWORK if the device authorization response body is interrupted', async () => {
    const response = jsonResponse({});
    vi.spyOn(response, 'text').mockRejectedValueOnce(new Error('response interrupted'));
    const fetchImpl = vi.fn(async () => response);
    const openExternal = vi.fn();
    await expect(startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal, fetchImpl }))
      .resolves.toMatchObject({ ok: false, error: 'NETWORK' });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it.each(['retry', 'cancel', 'exhausted'])('handles an interrupted token response body: %s', async (outcome) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const openExternal = vi.fn();
      let pollCount = 0;
      const poll = vi.fn(async () => {
        pollCount += 1;
        const response = jsonResponse({ access_token: 'at-after-retry' });
        if (outcome === 'retry' && pollCount === 2) return response;
        vi.spyOn(response, 'text').mockImplementationOnce(async () => {
          if (outcome === 'cancel') cancelActiveGhostOauthFlow();
          throw new Error('response interrupted');
        });
        return response;
      });
      const fetchImpl = vi.fn(async (url: string | URL | Request) =>
        String(url) === DEVICE_CONFIG.deviceAuthorizationUrl
          ? jsonResponse({
              device_code: 'dev-code-1',
              user_code: 'ABCD-EFGH',
              verification_uri: 'https://auth.example.com/verify',
              interval: 1,
            })
          : poll(),
      );
      const result = await runWithTimers(startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal, fetchImpl }));
      if (outcome === 'retry') {
        expect(result).toMatchObject({ ok: true, bundle: { accessToken: 'at-after-retry' } });
        expect(poll).toHaveBeenCalledTimes(2);
      } else {
        expect(result).toMatchObject({ ok: false, error: outcome === 'cancel' ? 'CANCELLED' : 'NETWORK' });
        expect(poll).toHaveBeenCalledTimes(outcome === 'cancel' ? 1 : 3);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['access_denied', { ok: false, error: 'CANCELLED' }],
    ['expired_token', { ok: false, error: 'TIMEOUT' }],
    ['invalid_client', { ok: false, error: 'EXCHANGE_FAILED' }],
  ])('只给通用确认页:交宿主展示验证码,轮询回 %s 后收场并清理展示', async (error, expected) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { fetchImpl } = deviceFetch(
        {
          device_code: 'dev-code-2',
          user_code: 'WXYZ-1234',
          verification_uri: 'https://auth.example.com/verify',
          interval: 1,
        },
        [{ body: { error } }],
      );
      const openExternal = vi.fn();
      const release = vi.fn();
      const presentDeviceUserCode = vi.fn(() => release);
      const result = await runWithTimers(
        startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal, fetchImpl, presentDeviceUserCode }),
      );
      expect(result).toMatchObject(expected);
      expect(openExternal).toHaveBeenCalledWith('https://auth.example.com/verify');
      expect(presentDeviceUserCode).toHaveBeenCalledWith(
        expect.objectContaining({ userCode: 'WXYZ-1234', verificationUrl: 'https://auth.example.com/verify' }),
      );
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('确认页不在插件声明的授权面内:拒绝且不拉起浏览器、不轮询', async () => {
    const { fetchImpl, calls } = deviceFetch(
      {
        device_code: 'dev-code-3',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://phishing.example.net/verify',
      },
      [],
    );
    const openExternal = vi.fn();
    const result = await startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal, fetchImpl });
    expect(result).toMatchObject({ ok: false, error: 'EXCHANGE_FAILED' });
    expect(openExternal).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it('远程单领到令牌后不取消控制端事务(账号落库前 assertCurrent 仍须有效)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { fetchImpl } = deviceFetch(
        {
          device_code: 'dev-code-5',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://auth.example.com/verify',
          interval: 1,
        },
        [{ body: { access_token: 'at-remote', refresh_token: 'rt-remote', expires_in: 3600 } }],
      );
      let offerSignal: AbortSignal | undefined;
      const authorizePlugin = vi.fn(async (_offer: unknown, signal: AbortSignal) => {
        offerSignal = signal;
        return { kind: 'device-opened' as const, state: 'x' };
      });
      const remote = {
        scope: 'remote-2',
        assertCurrent: () => undefined,
        authorize: vi.fn(),
        authorizePlugin,
        finish: vi.fn(),
      };
      const result = await runWithTimers(
        startGhostOauthFlow({ config: DEVICE_CONFIG, openExternal: vi.fn(), fetchImpl, remote: remote as never }),
      );
      expect(result).toMatchObject({ ok: true, bundle: { accessToken: 'at-remote' } });
      expect(offerSignal?.aborted).toBe(false);
      expect(remote.finish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('远程单:验证码与确认页交给控制端,不在执行设备开浏览器;轮询中途取消即停', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { fetchImpl, calls } = deviceFetch(
        {
          device_code: 'dev-code-4',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://auth.example.com/verify',
          expires_in: 600,
          interval: 2,
        },
        [{ body: { error: 'authorization_pending' } }, { body: { error: 'authorization_pending' } }],
      );
      const authorizePlugin = vi.fn(async () => ({ kind: 'device-opened' as const, state: 'x' }));
      const remote = {
        scope: 'remote-1',
        assertCurrent: () => undefined,
        authorize: vi.fn(),
        authorizePlugin,
        finish: vi.fn(),
      };
      const openExternal = vi.fn();
      const pending = startGhostOauthFlow({
        config: DEVICE_CONFIG,
        openExternal,
        fetchImpl,
        remote: remote as never,
      });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(authorizePlugin).toHaveBeenCalledTimes(1);
      const offer = (authorizePlugin.mock.calls[0] as unknown[])[0] as {
        request: { kind: string; url: string; userCode: string; expiresAt: number };
      };
      expect(offer.request).toMatchObject({
        kind: 'device',
        url: 'https://auth.example.com/verify',
        userCode: 'ABCD-EFGH',
      });
      expect(openExternal).not.toHaveBeenCalled();
      cancelActiveGhostOauthFlow();
      const result = await pending;
      expect(result).toMatchObject({ ok: false, error: 'CANCELLED' });
      const pollsBefore = calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toHaveLength(pollsBefore);
      expect(remote.authorize).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
