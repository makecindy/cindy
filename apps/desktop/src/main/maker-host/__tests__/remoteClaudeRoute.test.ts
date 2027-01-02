import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readClaudeApiKey = vi.fn<() => string | null>(() => null);
const getActiveCatalog = vi.fn<() => { providers: unknown[] }>(() => ({ providers: [] }));
const resolveProviderRouteDecision = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const gatewayDefaultRouteDecision = vi.fn<(...args: unknown[]) => unknown>();
const isProviderRouteMutationInProgress = vi.fn<(...args: unknown[]) => boolean>(() => false);

vi.mock('../model-discovery/xai.js', () => ({
  discardXaiModelsDiskCache: vi.fn(async () => {}),
}));

vi.mock('../auth-adapters.js', () => ({ readClaudeApiKey: () => readClaudeApiKey() }));
vi.mock('../active-catalog.js', () => ({ getActiveCatalog: () => getActiveCatalog() }));
vi.mock('../provider-route.js', () => ({
  resolveProviderRouteDecision: (...args: unknown[]) => resolveProviderRouteDecision(...args),
  gatewayDefaultRouteDecision: (...args: unknown[]) => gatewayDefaultRouteDecision(...args),
  isProviderRouteMutationInProgress: (...args: unknown[]) => isProviderRouteMutationInProgress(...args),
}));

import { resolveRemoteClaudeRoute } from '../remote-claude-route.js';

function parseCustomHeaders(serialized: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (serialized ?? '').split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

beforeEach(() => {
  readClaudeApiKey.mockReset().mockReturnValue(null);
  getActiveCatalog.mockReset().mockReturnValue({ providers: [] });
  resolveProviderRouteDecision.mockReset().mockResolvedValue(null);
  gatewayDefaultRouteDecision.mockReset().mockReturnValue(null);
  isProviderRouteMutationInProgress.mockReset().mockReturnValue(false);
});

describe('resolveRemoteClaudeRoute — 默认路由(未显式选供应商)', () => {
  it.each([
    ['claude-opus-5', null],
    ['claude-opus-5', 'gw-key'],
    ['deepseek/deepseek-v4-flash', null],
  ] as const)('%s (gateway key %s) → null:远端恒走网关,不回落到 Claude 订阅', async (model, key) => {
    readClaudeApiKey.mockReturnValue(key);
    expect(await resolveRemoteClaudeRoute({ providerId: null, model })).toBeNull();
    expect(resolveProviderRouteDecision).not.toHaveBeenCalled();
  });
});

describe('resolveRemoteClaudeRoute — 显式供应商', () => {
  it('Open Design 远程 Claude Code 追加 /v1/messages 后只有一个版本前缀', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'open-design')!;
    const provider = buildUserProvider({
      id: 'od',
      name: preset.name,
      runtimes: {
        'claude-code': { ...preset.runtimes['claude-code']!, catalogPresetId: preset.id, models: [] },
      },
    }, { presets: [preset] });
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: provider.id,
      routing: provider.routing['claude-code'],
      decision: { headerOverride: { 'x-api-key': 'k-user' } },
    });
    const route = await resolveRemoteClaudeRoute({ providerId: provider.id, model: 'test' });
    expect(`${route!.endpoint}/v1/messages`).toBe('https://amr-link.open-design.ai/v1/messages');
  });

  it('显式 xd 网关 → null(维持网关远端路径)', async () => {
    expect(await resolveRemoteClaudeRoute({ providerId: 'xd', model: 'deepseek-v4-flash' })).toBeNull();
    expect(resolveProviderRouteDecision).not.toHaveBeenCalled();
  });

  it('显式 Claude 订阅(内置 anthropic / 独立 Claude 账号)→ REMOTE_NATIVE_OAUTH_UNAVAILABLE,不下发凭证', async () => {
    getActiveCatalog.mockReturnValue({ providers: [
      { id: 'claude-work', auth: { method: 'oauth', native: 'claude' } },
    ] });
    for (const providerId of ['anthropic', 'claude-work']) {
      await expect(
        resolveRemoteClaudeRoute({ providerId, model: 'claude-opus-5' }),
      ).rejects.toThrow(/REMOTE_NATIVE_OAUTH_UNAVAILABLE/);
    }
    expect(resolveProviderRouteDecision).not.toHaveBeenCalled();
  });

  it('自定义 api-key-header 供应商 → x-api-key 当门,Authorization 走 custom headers(R2)', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'my-anthropic',
      routing: { upstream: 'https://api.myprovider.com/v1', authStrategy: 'api-key-header' },
      decision: {
        upstreamOverride: 'https://api.myprovider.com/v1',
        headerOverride: {
          'x-api-key': 'k-user',
          authorization: 'Bearer k-user',
          'x-custom-tenant': 'acme',
        },
      },
    });
    const route = await resolveRemoteClaudeRoute({ providerId: 'my-anthropic', model: 'claude-opus-5' });
    expect(route!.endpoint).toBe('https://api.myprovider.com/v1');
    expect(route!.env.ANTHROPIC_API_KEY).toBe('k-user');
    expect(route!.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    const custom = parseCustomHeaders(route!.env.ANTHROPIC_CUSTOM_HEADERS);
    expect(custom['authorization']).toBe('Bearer k-user');
    expect(custom['x-custom-tenant']).toBe('acme');
  });

  it('custom headers 值含换行 → sanitize 防注入(copilot review)', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'my-anthropic',
      routing: { upstream: 'https://api.myprovider.com/v1', authStrategy: 'api-key-header' },
      decision: {
        upstreamOverride: 'https://api.myprovider.com/v1',
        headerOverride: {
          'x-api-key': 'k-user',
          'x-evil': 'line1\ninjected-header: bad\r\nline2',
        },
      },
    });
    const route = await resolveRemoteClaudeRoute({ providerId: 'my-anthropic', model: 'claude-opus-5' });
    const custom = parseCustomHeaders(route!.env.ANTHROPIC_CUSTOM_HEADERS);
    expect(custom['x-evil']).toBe('line1 injected-header: bad line2');
    expect(route!.env.ANTHROPIC_CUSTOM_HEADERS!.split('\n')).toHaveLength(1);
  });

  it('通用 oauth-token 供应商 → REMOTE_PROVIDER_UNSUPPORTED(远端无 refresh 通道)', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'generic-oauth',
      routing: { upstream: 'https://api.g.com/anthropic', authStrategy: 'oauth-token' },
      decision: {
        upstreamOverride: 'https://api.g.com/anthropic',
        headerOverride: { authorization: 'Bearer oauth-xyz' },
      },
    });
    await expect(
      resolveRemoteClaudeRoute({ providerId: 'generic-oauth', model: 'some-model' }),
    ).rejects.toThrow(/REMOTE_PROVIDER_UNSUPPORTED/);
  });

  it('无鉴权(none)自托管(非 loopback)→ 占位 key 过 cc auth gate', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'selfhost',
      routing: { upstream: 'https://internal.local/anthropic', authStrategy: 'none' },
      decision: { upstreamOverride: 'https://internal.local/anthropic', headerOverride: {} },
    });
    const route = await resolveRemoteClaudeRoute({ providerId: 'selfhost', model: 'm' });
    expect(route!.env.ANTHROPIC_API_KEY).toBe('cindy-remote-no-auth');
  });

  it('无鉴权(none)+ loopback upstream → REMOTE_PROVIDER_UNSUPPORTED(远端 localhost 必错)', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'selfhost',
      routing: { upstream: 'http://localhost:8080/anthropic', authStrategy: 'none' },
      decision: { upstreamOverride: 'http://localhost:8080/anthropic', headerOverride: {} },
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'selfhost', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });
});

describe('resolveRemoteClaudeRoute — 远端无法表达的能力 → 明确报错', () => {
  const base = {
    providerId: 'p',
    decision: { headerOverride: { 'x-api-key': 'k' } },
  };

  it.each(['openai-chat', 'openai-responses', 'google-generative-ai'] as const)(
    '%s wire is unsupported on remote Claude Code',
    async (wireProtocol) => {
      resolveProviderRouteDecision.mockResolvedValue({
        ...base,
        routing: { upstream: 'https://x/v1', authStrategy: 'api-key-header', wireProtocol },
      });
      await expect(resolveRemoteClaudeRoute({ providerId: 'p', model: 'm' })).rejects.toThrow(
        /REMOTE_PROVIDER_UNSUPPORTED/,
      );
    },
  );

  it('自定义 requestPath → REMOTE_PROVIDER_UNSUPPORTED', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      ...base,
      routing: { upstream: 'https://x/v1', authStrategy: 'api-key-header', requestPath: '/v2/messages' },
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'p', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });

  it('modelIdRewrite → REMOTE_PROVIDER_UNSUPPORTED', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      ...base,
      routing: {
        upstream: 'https://x/v1',
        authStrategy: 'api-key-header',
        modelIdRewrite: { stripPrefix: 'x/' },
      },
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'p', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });

  it('oauth-passthrough(依赖子进程自带 bearer)→ REMOTE_PROVIDER_UNSUPPORTED', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'xai',
      routing: { upstream: 'https://api.x.ai/v1', authStrategy: 'oauth-passthrough' },
      decision: { upstreamOverride: 'https://api.x.ai/v1' },
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'xai', model: 'xai/grok-4.5' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });

  it('decision 解析为 null(如非 xd 的 gateway-key 路由缺网关 key)→ 前置报错,不拿占位鉴权打真上游', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'partner-gw',
      routing: { upstream: 'https://partner.example/v1', authStrategy: 'gateway-key' },
      decision: null,
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'partner-gw', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });

  it('rejects routes whose custom headers are unreadable even when an API key decision exists', async () => {
    resolveProviderRouteDecision.mockResolvedValue({
      providerId: 'broken-headers',
      routing: {
        upstream: 'https://partner.example/v1',
        authStrategy: 'api-key-header',
        headerOverrideState: 'unknown',
      },
      decision: {
        upstreamOverride: 'https://partner.example/v1',
        headerOverride: { 'x-api-key': 'invalid-readable-key' },
      },
    });
    await expect(resolveRemoteClaudeRoute({ providerId: 'broken-headers', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });

  it('路由凭证 mutation 窗口内 → REMOTE_PROVIDER_UPDATING(不误报不支持)', async () => {
    isProviderRouteMutationInProgress.mockReturnValue(true);
    await expect(resolveRemoteClaudeRoute({ providerId: 'my-provider', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UPDATING/,
    );
    expect(resolveProviderRouteDecision).not.toHaveBeenCalled();
  });

  it('TOCTOU: resolver 返回 null 后 mutation 窗口开启 → REMOTE_PROVIDER_UPDATING', async () => {
    isProviderRouteMutationInProgress.mockReturnValueOnce(false).mockReturnValue(true);
    resolveProviderRouteDecision.mockResolvedValue(null);
    await expect(resolveRemoteClaudeRoute({ providerId: 'my-provider', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UPDATING/,
    );
  });

  it('显式未知供应商(无 claude-code 路由)→ REMOTE_PROVIDER_UNSUPPORTED', async () => {
    resolveProviderRouteDecision.mockResolvedValue(null);
    await expect(resolveRemoteClaudeRoute({ providerId: 'ghost', model: 'm' })).rejects.toThrow(
      /REMOTE_PROVIDER_UNSUPPORTED/,
    );
  });
});
