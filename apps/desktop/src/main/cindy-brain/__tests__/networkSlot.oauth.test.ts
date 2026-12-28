import { describe, expect, it, vi } from 'vitest';

import { GhostNetworkSlot, type NetworkSlotDeps } from '../networkSlot';
import { GhostOauthAccountManager } from '../ghostOauthAccounts';
import type { GhostNetworkNeeds, InstalledGhost } from '../../../shared/ghost';

const HOSTS = ['api.example.com', 'accounts.example.com'];

function oauthGhost(): InstalledGhost {
  const network: GhostNetworkNeeds = {
    hosts: HOSTS,
    secrets: [
      {
        key: 'acct',
        label: 'Example 账号',
        source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] },
        oauth: {
          authorizeUrl: 'https://accounts.example.com/authorize',
          tokenUrl: 'https://accounts.example.com/token',
          scopes: ['read.a'],
        },
      },
    ],
  };
  return {
    manifest: {
      schemaVersion: 2,
      id: 'g-oauth',
      name: 'OAuth 意识',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [{ name: 't', description: 'x' }],
      network,
    },
    dir: '/fake/brain/g-oauth',
    enabled: true,
  } as InstalledGhost;
}

function fakeResponse(status = 200, body = '{"ok":1}'): Response {
  const buf = new TextEncoder().encode(body).buffer;
  return {
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    arrayBuffer: async () => buf,
  } as unknown as Response;
}

function makeSlot(params: {
  fetchImpl?: ReturnType<typeof vi.fn>;
  oauthTokens?: NetworkSlotDeps['oauthTokens'];
  deps?: Partial<NetworkSlotDeps>;
}): { slot: GhostNetworkSlot; fetchImpl: ReturnType<typeof vi.fn> } {
  const fetchImpl = params.fetchImpl ?? vi.fn(async () => fakeResponse());
  const deps: NetworkSlotDeps = {
    getGhost: () => oauthGhost(),
    readSecret: () => null,
    getLoginEmail: () => null,
    fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
    fetchPublicImpl: async () => ({ response: fakeResponse(), release: async () => undefined }),
    saveGhostMedia: async () => ({ url: 'cindy-media://blobs/a.png', hash: 'a'.repeat(64), ext: '.png' }),
    isSupportedMediaMime: () => false,
    readGhostMedia: async () => null,
    takeDirDeposit: () => null,
    writeSaveDeposit: async () => null,
    oauthTokens: params.oauthTokens,
    ...params.deps,
  };
  return { slot: new GhostNetworkSlot(deps), fetchImpl };
}

const API_URL = 'https://api.example.com/v1/data';

describe('networkSlot · oauth 凭证注入', () => {
  it.each([
    [{}, '刷新令牌失败,请稍后重试'],
    [{ reauthorizationSuggested: true }, '可能需要重新连接，请到主界面侧边栏「插件」的本插件详情页重新连接，也可稍后重试'],
    [{ reauthorizationSuggested: true, reused: true }, '可能需要重新连接，请在提供该账号的插件中操作，也可稍后重试'],
  ] as const)('续期失败 %o 时说明下一步,不发出请求', async (suggestion, message) => {
    const { slot, fetchImpl } = makeSlot({ oauthTokens: {
      getFreshAccessToken: async () => ({ ok: false, error: 'REFRESH_FAILED', ...suggestion }),
      invalidateAccessToken: () => {},
    } });
    const result = await slot.handleFetchRequest('g-oauth', { url: API_URL });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain(message);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['refreshed', 'cached'] as const)('closes a stream after its directly owned %s OAuth account disconnects', async mode => {
    const values = new Map([
      ['acct-client-id', 'synthetic-client'], ['acct-client-secret', 'synthetic-client-secret'],
      ['acct-accounts', JSON.stringify({ defaultAccountId: 'own', accounts: [{ id: 'own', label: 'Synthetic', status: 'connected', createdAt: 1 }] })],
      ['acct-rt-own', 'synthetic-refresh'],
    ]);
    const manager = new GhostOauthAccountManager({
      vault: { read: (_id, key) => values.get(key) ?? null,
        store: (_id, key, value) => { values.set(key, value); return true; }, remove: (_id, key) => { values.delete(key); } },
      fetchImpl: vi.fn(async () => Response.json({ access_token: 'synthetic-access', expires_in: 3600 })),
      openExternal: vi.fn(),
    });
    if (mode === 'cached') await manager.getFreshAccessToken('g-oauth', 'acct', oauthGhost().manifest.network!.secrets![0]!.oauth!);
    const cancel = vi.fn();
    const { slot } = makeSlot({ oauthTokens: manager,
      fetchImpl: vi.fn(async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } })),
    });
    try {
      const opened = await slot.handleFetchRequest('g-oauth', { url: API_URL, as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      expect(manager.disconnectAccount('g-oauth', 'acct', 'own')).toBe(true);
      expect(await slot.handleNetworkRequest('g-oauth', { op: 'read', connectionId: opened.connectionId }))
        .toMatchObject({ ok: false, errorCode: 'NETWORK_CONNECTION_UNAVAILABLE' });
      expect(slot.hasInFlightRequests('g-oauth')).toBe(false);
    } finally {
      await slot.disposeAll();
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('does not dispatch after a referenced account is revoked during upload preparation', async () => {
    let current = true;
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const { slot, fetchImpl } = makeSlot({
      oauthTokens: { getFreshAccessToken: async () => ({ ok: true, accessToken: 'at-host-only', accountId: 'ref', reused: true, assertCurrent: () => { if (!current) throw new Error('OAUTH_REFERENCE_CHANGED'); } }), invalidateAccessToken: vi.fn() },
      deps: { readGhostMedia: async () => { start(); await gate; return { buffer: new Uint8Array([1]), mimeType: 'image/png', ext: '.png' }; } },
    });
    const pending = slot.handleFetchRequest('g-oauth', { url: API_URL, method: 'POST', upload: { hashes: ['a'.repeat(64)] } });
    await started; current = false; finish();
    expect(await pending).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('closes an active stream when its referenced account is revoked', async () => {
    let current = true;
    const cancel = vi.fn();
    const { slot } = makeSlot({
      fetchImpl: vi.fn(async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } })),
      oauthTokens: { getFreshAccessToken: async () => ({ ok: true, accessToken: 'at-host-only', accountId: 'ref', reused: true, assertCurrent: () => { if (!current) throw new Error('OAUTH_REFERENCE_CHANGED'); } }), invalidateAccessToken: vi.fn() },
    });
    const opened = await slot.handleFetchRequest('g-oauth', { url: API_URL, as: 'stream' });
    expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
    if (!opened.ok || !('connectionId' in opened)) return;
    current = false;
    expect(await slot.handleNetworkRequest('g-oauth', { op: 'read', connectionId: opened.connectionId })).toMatchObject({ ok: false });
    await slot.disposeAll();
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('现取 access token 注入 Authorization;accountId 缺省不传', async () => {
    const getFreshAccessToken = vi.fn(async () => ({ ok: true as const, accessToken: 'at-live', accountId: 'acc-1' }));
    const { slot, fetchImpl } = makeSlot({
      oauthTokens: { getFreshAccessToken, invalidateAccessToken: vi.fn() },
    });

    const r = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(r.ok).toBe(true);
    expect(getFreshAccessToken).toHaveBeenCalledWith('g-oauth', 'acct', expect.objectContaining({
      tokenUrl: 'https://accounts.example.com/token',
    }), undefined);
    const [, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers.Authorization).toBe('Bearer at-live');
    if (r.ok && 'body' in r) expect(String((r as { body?: string }).body ?? '')).not.toContain('at-live');
  });

  it('authAccount 透传给令牌管理器;形状非法拒单', async () => {
    const getFreshAccessToken = vi.fn(async () => ({ ok: true as const, accessToken: 'at', accountId: 'acc-2' }));
    const { slot } = makeSlot({
      oauthTokens: { getFreshAccessToken, invalidateAccessToken: vi.fn() },
    });
    const ok = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL, authAccount: 'acc-2' });
    expect(ok.ok).toBe(true);
    expect(getFreshAccessToken).toHaveBeenCalledWith('g-oauth', 'acct', expect.anything(), 'acc-2');

    expect((await slot.handleFetchRequest('g-oauth', { url: API_URL, authAccount: '' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('g-oauth', { url: API_URL, authAccount: 'x'.repeat(65) })).ok).toBe(false);
  });

  it('管理器结构化错误折叠成人话(NO_ACCOUNT / AUTH_EXPIRED / NO_CLIENT_CONFIG),不发请求', async () => {
    for (const [error, keyword] of [
      ['NO_CLIENT_CONFIG', '客户端凭证'],
      ['NO_ACCOUNT', '连接账号'],
      ['AUTH_EXPIRED', '重新连接'],
    ] as const) {
      const { slot, fetchImpl } = makeSlot({
        oauthTokens: {
          getFreshAccessToken: vi.fn(async () => ({ ok: false as const, error })),
          invalidateAccessToken: vi.fn(),
        },
      });
      const r = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain(keyword);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('oauthTokens 未接线 → 快速失败(主机 bug 不静默)', async () => {
    const { slot, fetchImpl } = makeSlot({ oauthTokens: undefined });
    const r = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('未就绪');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('上游 401 → 作废该账号缓存重刷,整链重试一次;第二次 401 原样回', async () => {
    let tokenSeq = 0;
    const getFreshAccessToken = vi.fn(async () => ({
      ok: true as const,
      accessToken: `at-${++tokenSeq}`,
      accountId: 'acc-1',
    }));
    const invalidateAccessToken = vi.fn();
    const fetchImpl = vi.fn(async () => (fetchImpl.mock.calls.length <= 1 ? fakeResponse(401, '{"e":1}') : fakeResponse()));
    const { slot } = makeSlot({ fetchImpl, oauthTokens: { getFreshAccessToken, invalidateAccessToken } });

    const r = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(r.ok).toBe(true);
    expect(invalidateAccessToken).toHaveBeenCalledWith('g-oauth', 'acct', 'acc-1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [, init2] = fetchImpl.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(init2.headers.Authorization).toBe('Bearer at-2');

    const always401 = vi.fn(async () => fakeResponse(401, '{"e":1}'));
    const { slot: slot2 } = makeSlot({
      fetchImpl: always401,
      oauthTokens: { getFreshAccessToken, invalidateAccessToken },
    });
    const r2 = await slot2.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(always401).toHaveBeenCalledTimes(2);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect((r2 as { status?: number }).status).toBe(401);
  });

  it('凭证只流向 inject.hosts 声明域名(accounts 域名不带 Authorization)', async () => {
    const getFreshAccessToken = vi.fn(async () => ({ ok: true as const, accessToken: 'at', accountId: 'acc-1' }));
    const { slot, fetchImpl } = makeSlot({
      oauthTokens: { getFreshAccessToken, invalidateAccessToken: vi.fn() },
    });
    const r = await slot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: 'https://accounts.example.com/some-page',
    });
    expect(r.ok).toBe(true);
    const [, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers.Authorization).toBeUndefined();
    expect(getFreshAccessToken).not.toHaveBeenCalled();
  });

  it('AUTH_EXPIRED 携带失效账号信息时指明具体记录并提示切换默认账号或重连(#14555)', async () => {
    const { slot: labeledDefaultSlot, fetchImpl: labeledFetch } = makeSlot({
      oauthTokens: {
        getFreshAccessToken: vi.fn(async () => ({
          ok: false as const,
          error: 'AUTH_EXPIRED' as const,
          accountId: 'acc-work',
          accountLabel: 'work@example.com',
          isDefault: true,
          otherConnectedCount: 1,
        })),
        invalidateAccessToken: vi.fn(),
      },
    });
    const labeledRes = await labeledDefaultSlot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(labeledRes.ok).toBe(false);
    if (!labeledRes.ok) {
      expect(labeledRes.message).toContain('默认账号「work@example.com」');
      expect(labeledRes.message).toContain('1 条已连接账号');
      expect(labeledRes.message).toContain('切换默认账号');
      expect(labeledRes.message).toContain('重新连接');
    }
    expect(labeledFetch).not.toHaveBeenCalled();

    const { slot: unlabeledDefaultSlot } = makeSlot({
      oauthTokens: {
        getFreshAccessToken: vi.fn(async () => ({
          ok: false as const,
          error: 'AUTH_EXPIRED' as const,
          accountId: '12345678-aaaa-bbbb',
          accountLabel: null,
          isDefault: true,
          otherConnectedCount: 1,
        })),
        invalidateAccessToken: vi.fn(),
      },
    });
    const unlabeledRes = await unlabeledDefaultSlot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(unlabeledRes.ok).toBe(false);
    if (!unlabeledRes.ok) {
      expect(unlabeledRes.message).toContain('默认账号（记录 12345678）');
      expect(unlabeledRes.message).toContain('切换默认账号');
    }

    const { slot: explicitSlot } = makeSlot({
      oauthTokens: {
        getFreshAccessToken: vi.fn(async () => ({
          ok: false as const,
          error: 'AUTH_EXPIRED' as const,
          accountId: 'acc-old',
          accountLabel: 'old@example.com',
          isDefault: false,
          otherConnectedCount: 1,
        })),
        invalidateAccessToken: vi.fn(),
      },
    });
    const explicitRes = await explicitSlot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      authAccount: 'acc-old',
    });
    expect(explicitRes.ok).toBe(false);
    if (!explicitRes.ok) {
      expect(explicitRes.message).toContain('账号「old@example.com」');
      expect(explicitRes.message).toContain('改用已连接账号');
      expect(explicitRes.message).not.toContain('切换默认账号');
    }

    const { slot: explicitDefaultSlot } = makeSlot({
      oauthTokens: {
        getFreshAccessToken: vi.fn(async () => ({
          ok: false as const,
          error: 'AUTH_EXPIRED' as const,
          accountId: 'acc-work',
          accountLabel: 'work@example.com',
          isDefault: true,
          otherConnectedCount: 1,
        })),
        invalidateAccessToken: vi.fn(),
      },
    });
    const explicitDefaultRes = await explicitDefaultSlot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      authAccount: 'acc-work',
    });
    expect(explicitDefaultRes.ok).toBe(false);
    if (!explicitDefaultRes.ok) {
      expect(explicitDefaultRes.message).toContain('work@example.com');
      expect(explicitDefaultRes.message).toContain('改用已连接账号');
      expect(explicitDefaultRes.message).toContain('重新连接');
      expect(explicitDefaultRes.message).not.toContain('切换默认账号');
    }
  });

  it('pins in-flight 401 retries to the initially resolved account when default switches mid-flight (#14555)', async () => {
    const data = new Map<string, string>([
      ['g-oauth\u0000acct-client-id', 'cid'],
      ['g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-a',
        accounts: [{ id: 'acc-a', label: 'a@example.com', status: 'connected', createdAt: 1 }],
      })],
      ['g-oauth\u0000acct-rt-acc-a', 'rt-a'],
    ]);
    const vault = {
      read: (id: string, key: string) => data.get(`${id}\u0000${key}`) ?? null,
      store: (id: string, key: string, value: string) => { data.set(`${id}\u0000${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\u0000${key}`); },
    };
    let aExpired = false;
    const tokenFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (body.includes('rt-a')) {
        if (aExpired) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ access_token: 'at-a-1', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ access_token: 'at-b-1', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const manager = new GhostOauthAccountManager({
      vault,
      fetchImpl: tokenFetch as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep: async () => undefined,
    });
    const apiFetch = vi.fn(async () => {
      aExpired = true;
      data.set('g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-b',
        accounts: [
          { id: 'acc-a', label: 'a@example.com', status: 'expired', createdAt: 1 },
          { id: 'acc-b', label: 'b@example.com', status: 'connected', createdAt: 2 },
        ],
      }));
      data.set('g-oauth\u0000acct-rt-acc-b', 'rt-b');
      return fakeResponse(401, '{"error":"unauthorized"}');
    });
    const { slot } = makeSlot({ fetchImpl: apiFetch, oauthTokens: manager });

    const res = await slot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      method: 'POST',
      body: '{"op":"delete-item"}',
    });
    expect(res.ok).toBe(false);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [, firstInit] = apiFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(firstInit.headers.Authorization).toBe('Bearer at-a-1');
    if (!res.ok) {
      expect(res.message).toContain('a@example.com');
      expect(res.message).not.toContain('切换默认账号');
    }

    const healthyData = new Map<string, string>([
      ['g-oauth\u0000acct-client-id', 'cid'],
      ['g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-a',
        accounts: [
          { id: 'acc-a', label: 'a@example.com', status: 'connected', createdAt: 1 },
          { id: 'acc-b', label: 'b@example.com', status: 'connected', createdAt: 2 },
        ],
      })],
      ['g-oauth\u0000acct-rt-acc-a', 'rt-a'],
      ['g-oauth\u0000acct-rt-acc-b', 'rt-b'],
    ]);
    let aTokenSeq = 0;
    const healthyManager = new GhostOauthAccountManager({
      vault: {
        read: (id, key) => healthyData.get(`${id}\u0000${key}`) ?? null,
        store: (id, key, value) => { healthyData.set(`${id}\u0000${key}`, value); return true; },
        remove: (id, key) => { healthyData.delete(`${id}\u0000${key}`); },
      },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = String(init?.body ?? '');
        const token = body.includes('rt-a') ? `at-a-${++aTokenSeq}` : 'at-b-unexpected';
        return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      openExternal: vi.fn(),
    });
    const healthyApiFetch = vi.fn(async () => {
      if (healthyApiFetch.mock.calls.length === 1) {
        healthyManager.setDefaultAccount('g-oauth', 'acct', 'acc-b');
        return fakeResponse(401, '{"error":"expired"}');
      }
      return fakeResponse(200, '{"ok":true}');
    });
    const { slot: healthySlot } = makeSlot({ fetchImpl: healthyApiFetch, oauthTokens: healthyManager });

    const healthyRes = await healthySlot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      method: 'POST',
      body: '{"op":"update"}',
    });
    expect(healthyRes.ok).toBe(true);
    expect(healthyApiFetch).toHaveBeenCalledTimes(2);
    const [, retryInit] = healthyApiFetch.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(retryInit.headers.Authorization).toBe('Bearer at-a-2');
  });

  it('pins redirect hops to the initially resolved account when default switches mid-flight (#14555)', async () => {
    const data = new Map<string, string>([
      ['g-oauth\u0000acct-client-id', 'cid'],
      ['g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-a',
        accounts: [{ id: 'acc-a', label: 'a@example.com', status: 'connected', createdAt: 1 }],
      })],
      ['g-oauth\u0000acct-rt-acc-a', 'rt-a'],
    ]);
    const vault = {
      read: (id: string, key: string) => data.get(`${id}\u0000${key}`) ?? null,
      store: (id: string, key: string, value: string) => { data.set(`${id}\u0000${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\u0000${key}`); },
    };
    const tokenFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const token = body.includes('rt-a') ? 'at-a-1' : 'at-b-1';
      return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const manager = new GhostOauthAccountManager({
      vault,
      fetchImpl: tokenFetch as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const apiFetch = vi.fn(async () => {
      data.set('g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-b',
        accounts: [
          { id: 'acc-a', label: 'a@example.com', status: 'expired', createdAt: 1 },
          { id: 'acc-b', label: 'b@example.com', status: 'connected', createdAt: 2 },
        ],
      }));
      data.delete('g-oauth\u0000acct-rt-acc-a');
      data.set('g-oauth\u0000acct-rt-acc-b', 'rt-b');
      return {
        status: 307,
        headers: new Headers({ location: 'https://api.example.com/v1/redirected' }),
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    });
    const { slot } = makeSlot({ fetchImpl: apiFetch, oauthTokens: manager });

    const res = await slot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      method: 'POST',
      body: '{"op":"write"}',
    });
    expect(res.ok).toBe(false);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [, firstInit] = apiFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(firstInit.headers.Authorization).toBe('Bearer at-a-1');

    const stayConnectedData = new Map<string, string>([
      ['g-oauth\u0000acct-client-id', 'cid'],
      ['g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-a',
        accounts: [
          { id: 'acc-a', label: 'a@example.com', status: 'connected', createdAt: 1 },
          { id: 'acc-b', label: 'b@example.com', status: 'connected', createdAt: 2 },
        ],
      })],
      ['g-oauth\u0000acct-rt-acc-a', 'rt-a'],
      ['g-oauth\u0000acct-rt-acc-b', 'rt-b'],
    ]);
    const stayConnectedManager = new GhostOauthAccountManager({
      vault: {
        read: (id, key) => stayConnectedData.get(`${id}\u0000${key}`) ?? null,
        store: (id, key, value) => { stayConnectedData.set(`${id}\u0000${key}`, value); return true; },
        remove: (id, key) => { stayConnectedData.delete(`${id}\u0000${key}`); },
      },
      fetchImpl: tokenFetch as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const redirectFetch = vi.fn(async (targetUrl: string) => {
      if (targetUrl === API_URL) {
        stayConnectedManager.setDefaultAccount('g-oauth', 'acct', 'acc-b');
        return {
          status: 307,
          headers: new Headers({ location: 'https://api.example.com/v1/redirected' }),
          arrayBuffer: async () => new ArrayBuffer(0),
        } as unknown as Response;
      }
      return fakeResponse(200, '{"ok":true}');
    });
    const { slot: redirectSlot } = makeSlot({ fetchImpl: redirectFetch, oauthTokens: stayConnectedManager });
    const redirectRes = await redirectSlot.handleFetchRequest('g-oauth', {
      type: 'fetch-request',
      url: API_URL,
      method: 'POST',
      body: '{"op":"write"}',
    });
    expect(redirectRes.ok).toBe(true);
    expect(redirectFetch).toHaveBeenCalledTimes(2);
    const [, hop2Init] = redirectFetch.mock.calls[1] as unknown as [string, { headers: Record<string, string> }];
    expect(hop2Init.headers.Authorization).toBe('Bearer at-a-1');
  });

  it('失效默认与已连接账号并存时不静默切号，手动切默认后不删旧记录即恢复(#14555)', async () => {
    const data = new Map<string, string>([
      ['g-oauth\u0000acct-client-id', 'cid'],
      ['g-oauth\u0000acct-accounts', JSON.stringify({
        defaultAccountId: 'acc-expired-1',
        accounts: [
          { id: 'acc-expired-1', label: null, status: 'expired', createdAt: 1 },
          { id: 'acc-live-2', label: null, status: 'connected', createdAt: 2 },
        ],
      })],
      ['g-oauth\u0000acct-rt-acc-live-2', 'rt-live'],
    ]);
    const vault = {
      read: (id: string, key: string) => data.get(`${id}\u0000${key}`) ?? null,
      store: (id: string, key: string, value: string) => { data.set(`${id}\u0000${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\u0000${key}`); },
    };
    const tokenFetch = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: 'at-live-2', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const manager = new GhostOauthAccountManager({ vault, fetchImpl: tokenFetch, openExternal: vi.fn() });
    const apiFetch = vi.fn(async () => fakeResponse(200, '{"ok":true}'));
    const { slot } = makeSlot({ fetchImpl: apiFetch, oauthTokens: manager });

    const beforeSwitch = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(beforeSwitch.ok).toBe(false);
    if (!beforeSwitch.ok) {
      expect(beforeSwitch.message).toContain('默认账号（记录 acc-expi）');
      expect(beforeSwitch.message).toContain('1 条已连接账号');
      expect(beforeSwitch.message).toContain('切换默认账号');
    }
    expect(apiFetch).not.toHaveBeenCalled();

    expect(manager.setDefaultAccount('g-oauth', 'acct', 'acc-live-2')).toBe(true);
    const afterSwitch = await slot.handleFetchRequest('g-oauth', { type: 'fetch-request', url: API_URL });
    expect(afterSwitch.ok).toBe(true);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [, init] = apiFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(init.headers.Authorization).toBe('Bearer at-live-2');
    expect(manager.listAccounts('g-oauth', 'acct')).toHaveLength(2);
  });
});
