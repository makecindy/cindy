import { codexAccountState } from '../../maker-host/codex-account-auth.desktop.js';
vi.mock('../../maker-host/codex-account-auth.desktop.js', () => ({ codexAccountState: vi.fn() }));

import { beforeEach, describe, expect, it, vi } from 'vitest';
const poolState = vi.hoisted(() => ({ models: null as null | [], connected: false, retained: false }));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  readSubscriptionPoolCodexModels: () => poolState.models,
  hasConnectedSubscriptionPool: (_id: string, options?: { retainUnreachable?: boolean }) =>
    poolState.connected || (options?.retainUnreachable === true && poolState.retained),
}));
import type { Provider } from '@cindy/model-providers';

vi.mock('../../maker-host/auth-adapters.js', () => ({ readClaudeApiKey: vi.fn() }));
vi.mock('../../maker-host/codex-oauth-readiness.js', () => ({ hasChatgptOneshotReadiness: vi.fn() }));
vi.mock('../../maker-host/generic-oauth.desktop.js', () => ({ readCachedGenericOAuthAccessToken: vi.fn() }));
vi.mock('../../maker-host/grok-oauth-login.desktop.js', () => ({ hasGrokOAuthLogin: vi.fn() }));
vi.mock('../../model-access/effectiveEndpoint.js', () => ({ effectiveXdGatewayBaseUrl: vi.fn() }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: vi.fn() }));

import { readClaudeApiKey } from '../../maker-host/auth-adapters.js';
import { hasChatgptOneshotReadiness } from '../../maker-host/codex-oauth-readiness.js';
import { readCachedGenericOAuthAccessToken } from '../../maker-host/generic-oauth.desktop.js';
import { hasGrokOAuthLogin } from '../../maker-host/grok-oauth-login.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../../model-access/effectiveEndpoint.js';
import { readCustomProviderKey } from '../../secrets/providerSecretStore.js';

import { hasAuxiliaryRoutingCredential, hasOneshotProviderCredential } from '../oneshotProviderUsability';

function provider(over: Partial<Provider> & { id: string }): Provider {
  return {
    name: over.id,
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'api-key' },
    routing: { codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' } },
    models: { codex: [] },
    ...over,
  } as Provider;
}

beforeEach(() => {
  poolState.models = null;
  poolState.connected = false;
  poolState.retained = false;
  vi.mocked(readClaudeApiKey).mockReset();
  vi.mocked(hasChatgptOneshotReadiness).mockReset();
  vi.mocked(readCachedGenericOAuthAccessToken).mockReset();
  vi.mocked(hasGrokOAuthLogin).mockReset();
  vi.mocked(effectiveXdGatewayBaseUrl).mockReset();
  vi.mocked(readCustomProviderKey).mockReset();
});

describe('hasOneshotProviderCredential · 内置四家', () => {
  it('uses pool connection state instead of an unrelated default login', () => {
    const p = provider({ id: 'pool-a', subscriptionPool: 'openai', auth: { method: 'oauth' } });
    poolState.models = [];
    poolState.connected = true;
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);
    poolState.connected = false;
    vi.mocked(hasChatgptOneshotReadiness).mockReturnValue(true);
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(false);
  });
  it('keeps an unreachable subscription usable for auxiliary routing only', () => {
    const p = provider({ id: 'pool-a', subscriptionPool: 'openai', auth: { method: 'oauth' } });
    poolState.models = [];
    poolState.retained = true;
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(false);
    expect(hasAuxiliaryRoutingCredential(p, 'codex')).toBe(true);
    poolState.retained = false;
    expect(hasAuxiliaryRoutingCredential(p, 'codex')).toBe(false);
  });
  it('xd:key 与端点都要在', () => {
    vi.mocked(readClaudeApiKey).mockReturnValue('k');
    vi.mocked(effectiveXdGatewayBaseUrl).mockReturnValue('https://gw.example.com');
    expect(hasOneshotProviderCredential(provider({ id: 'xd' }), 'codex')).toBe(true);
    vi.mocked(readClaudeApiKey).mockReturnValue(null as never);
    expect(hasOneshotProviderCredential(provider({ id: 'xd' }), 'codex')).toBe(false);
    vi.mocked(readClaudeApiKey).mockReturnValue('k');
    vi.mocked(effectiveXdGatewayBaseUrl).mockReturnValue('  ');
    expect(hasOneshotProviderCredential(provider({ id: 'xd' }), 'codex')).toBe(false);
  });

  it('openai/xai 各自跟订阅登录态;Claude 订阅与其余内置 id 一律不可用', () => {
    vi.mocked(readClaudeApiKey).mockReturnValue('k');
    vi.mocked(effectiveXdGatewayBaseUrl).mockReturnValue('https://gw.example.com');
    vi.mocked(hasChatgptOneshotReadiness).mockReturnValue(true);
    vi.mocked(hasGrokOAuthLogin).mockReturnValue(true);
    expect(hasOneshotProviderCredential(provider({ id: 'anthropic' }), 'claude-code')).toBe(false);
    expect(hasOneshotProviderCredential(provider({ id: 'anthropic' }), 'codex')).toBe(false);

    vi.mocked(hasChatgptOneshotReadiness).mockReturnValue(true);
    expect(hasOneshotProviderCredential(provider({ id: 'openai' }), 'codex')).toBe(true);
    vi.mocked(hasChatgptOneshotReadiness).mockReturnValue(false);
    expect(hasOneshotProviderCredential(provider({ id: 'openai' }), 'codex')).toBe(false);

    vi.mocked(hasGrokOAuthLogin).mockReturnValue(true);
    expect(hasOneshotProviderCredential(provider({ id: 'xai' }), 'codex')).toBe(true);
    vi.mocked(hasGrokOAuthLogin).mockReturnValue(false);
    expect(hasOneshotProviderCredential(provider({ id: 'xai' }), 'codex')).toBe(false);

    expect(hasOneshotProviderCredential(provider({ id: 'gemini' }), 'codex')).toBe(false);
  });
});

describe('hasOneshotProviderCredential · 自定义供应商', () => {
  const custom = (id: string, routing: Provider['routing'], auth?: Provider['auth']) =>
    provider({ id, source: 'user', ...(auth !== undefined ? { auth } : {}), routing });

  it('authStrategy none 无需凭证即可用', () => {
    const p = custom('local', { codex: { upstream: 'http://127.0.0.1:8317', authStrategy: 'none' } });
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);
  });

  it('api-key-header:safeStorage 有 key,或旧版 headerOverride 带凭证头', () => {
    const p = custom('c1', { codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' } });
    vi.mocked(readCustomProviderKey).mockReturnValue(null as never);
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(false);
    vi.mocked(readCustomProviderKey).mockReturnValue('k' as never);
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);

    vi.mocked(readCustomProviderKey).mockReturnValue(null as never);
    const legacy = custom('c2', {
      codex: {
        upstream: 'https://up.example.com',
        authStrategy: 'api-key-header',
        headerOverride: { Authorization: 'Bearer legacy' },
      } as never,
    });
    expect(hasOneshotProviderCredential(legacy, 'codex')).toBe(true);
  });

  it('oauth-token:有缓存 access token 才可用', () => {
    const p = custom(
      'c3',
      { codex: { upstream: 'https://up.example.com', authStrategy: 'oauth-token' } },
      { method: 'oauth', oauth: { issuer: 'https://issuer.example.com' } } as never,
    );
    vi.mocked(readCachedGenericOAuthAccessToken).mockReturnValue(null);
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(false);
    vi.mocked(readCachedGenericOAuthAccessToken).mockReturnValue('cached' as never);
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);
  });

  it('legacy custom xai 的 OAuth 凭证仍按存储 id 读取', () => {
    const oauth = { issuer: 'https://issuer.example.com' } as never;
    const p = custom(
      'custom:xai',
      { codex: { upstream: 'https://up.example.com', authStrategy: 'oauth-token' } },
      { method: 'oauth', oauth },
    );
    vi.mocked(readCachedGenericOAuthAccessToken).mockReturnValue('cached' as never);

    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);
    expect(readCachedGenericOAuthAccessToken).toHaveBeenCalledWith('xai', oauth);
  });

  it('不支持的鉴权策略 / 缺 routing → 不可用', () => {
    const bespoke = custom('c4', { codex: { upstream: 'https://up.example.com', authStrategy: 'bespoke' as never } });
    expect(hasOneshotProviderCredential(bespoke, 'codex')).toBe(false);
    const noRouting = custom('c5', {});
    expect(hasOneshotProviderCredential(noRouting, 'codex')).toBe(false);
  });
});

it('probes each native account instead of borrowing the builtin login', () => {
  vi.mocked(codexAccountState).mockReturnValue({ authenticated: true });
  vi.mocked(hasGrokOAuthLogin).mockReturnValue(true);
  for (const native of ['codex', 'xai'] as const) {
    const p = provider({ id: `${native}-work`, source: 'user', auth: { method: 'oauth', native } });
    expect(hasOneshotProviderCredential(p, 'codex')).toBe(true);
  }
  expect(codexAccountState).toHaveBeenCalledWith('codex-work');
  expect(hasGrokOAuthLogin).toHaveBeenCalledWith('xai-work');
  vi.mocked(codexAccountState).mockReturnValue({ authenticated: false });
  vi.mocked(hasGrokOAuthLogin).mockReturnValue(false);
  for (const native of ['codex', 'xai'] as const)
    expect(hasOneshotProviderCredential(provider({ id: `${native}-work`, source: 'user', auth: { method: 'oauth', native } }), 'codex')).toBe(false);
});

it('retired independent Claude accounts are never usable, whatever else is logged in', () => {
  vi.mocked(codexAccountState).mockReturnValue({ authenticated: true });
  vi.mocked(hasGrokOAuthLogin).mockReturnValue(true);
  vi.mocked(readCustomProviderKey).mockReturnValue('k' as never);
  vi.mocked(readCachedGenericOAuthAccessToken).mockReturnValue('cached' as never);
  const p = provider({
    id: 'claude-work',
    source: 'user',
    agents: ['claude-code'],
    auth: { method: 'oauth', native: 'claude' },
    routing: { 'claude-code': { upstream: 'https://api.anthropic.com', authStrategy: 'none' } },
  });
  expect(hasOneshotProviderCredential(p, 'claude-code')).toBe(false);
  expect(hasOneshotProviderCredential(p, 'codex')).toBe(false);
});

it('treats custom providers with unknown headerOverrideState as unusable even with readable keys or authStrategy none', () => {
  vi.mocked(readCustomProviderKey).mockReturnValue('invalid-readable-key' as never);
  const apiKeyProvider = provider({
    id: 'broken-api-key',
    source: 'user',
    agents: ['codex'],
    routing: {
      codex: {
        upstream: 'https://broken.example.invalid/v1',
        authStrategy: 'api-key-header',
        headerOverrideState: 'unknown',
      },
    },
  });
  const noAuthProvider = provider({
    id: 'broken-no-auth',
    source: 'user',
    agents: ['codex'],
    routing: {
      codex: {
        upstream: 'https://broken.example.invalid/v1',
        authStrategy: 'none',
        headerOverrideState: 'unknown',
      },
    },
  });
  expect(hasOneshotProviderCredential(apiKeyProvider, 'codex')).toBe(false);
  expect(hasOneshotProviderCredential(noAuthProvider, 'codex')).toBe(false);
});
