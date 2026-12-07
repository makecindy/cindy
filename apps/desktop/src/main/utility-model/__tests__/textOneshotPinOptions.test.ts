import { describe, expect, it } from 'vitest';
import type { Catalog, CatalogModel, Provider } from '@cindy/model-providers';

import {
  buildTextOneshotPinOptions,
  decodeCatalogPin,
  encodeCatalogPin,
  resolveOneshotCatalogModel,
  resolveOneshotSessionRoute,
} from '../textOneshotPinOptions';

function chat(id: string, extra: Partial<CatalogModel> = {}): CatalogModel {
  return { id, name: id, contextWindow: 200_000, ...extra } as CatalogModel;
}

function provider(over: Partial<Provider> & { id: string }): Provider {
  return {
    name: over.id,
    source: 'builtin',
    agents: ['codex', 'claude-code'],
    auth: { method: 'api-key' },
    routing: {
      codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
      'claude-code': { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
    },
    models: { codex: [], 'claude-code': [] },
    ...over,
  } as Provider;
}

function catalogOf(...providers: Provider[]): Catalog {
  return { providers } as unknown as Catalog;
}

describe('encodeCatalogPin / decodeCatalogPin', () => {
  it('编码解码往返(model 可含 / 与 :)', () => {
    expect(decodeCatalogPin(encodeCatalogPin('xd', 'codex', 'codex/gpt-5.5'))).toEqual({
      providerId: 'xd',
      agentKind: 'codex',
      model: 'codex/gpt-5.5',
    });
    expect(decodeCatalogPin(encodeCatalogPin('custom-1', 'claude-code', 'qwen3:8b'))).toEqual({
      providerId: 'custom-1',
      agentKind: 'claude-code',
      model: 'qwen3:8b',
    });
    expect(decodeCatalogPin(encodeCatalogPin('opencode-go', 'pi', 'step-5-preview-free'))).toEqual({
      providerId: 'opencode-go',
      agentKind: 'pi',
      model: 'step-5-preview-free',
    });
    expect(decodeCatalogPin('cat:custom-1:claude-code:qwen3:8b')).toEqual({
      providerId: 'custom-1',
      agentKind: 'claude-code',
      model: 'qwen3:8b',
    });
  });

  it('编码包含分隔符的运行期供应商 ID', () => {
    const pin = encodeCatalogPin('custom:xai', 'codex', 'grok:4');
    expect(pin).toBe('cat:custom%3Axai:codex:grok:4');
    expect(decodeCatalogPin(pin)).toEqual({
      providerId: 'custom:xai',
      agentKind: 'codex',
      model: 'grok:4',
    });
  });

  it('非目录钉 / 残缺形态 / 不可路由 agent 一律 null', () => {
    for (const bad of [
      '',
      'litellm-kimi-k2.6',
      'cat:',
      'cat:xd',
      'cat:xd:codex',
      'cat::codex:m',
      'cat:xd::m',
      'cat:xd:codex:',
      'cat:xd:unknown-agent:m',
      'remote-cat:other:cat:xd:codex:m',
    ]) {
      expect(decodeCatalogPin(bad), bad).toBeNull();
    }
  });
});

describe('buildTextOneshotPinOptions', () => {
  it('遍历 供应商×agent×聊天模型,带渲染所需的结构化字段', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          name: 'Cindy AI · 心动',
          models: { codex: [chat('codex/gpt-5.5', { name: 'GPT 5.5 折扣' })] },
        }),
        provider({
          id: 'openai',
          name: 'OpenAI',
          agents: ['codex'],
          access: { kind: 'subscription', product: 'chatgpt' },
          routing: { codex: { upstream: 'https://api.example.com', authStrategy: 'oauth-token' } },
          models: { codex: [chat('gpt-5.5', { name: 'GPT 5.5' })] },
        }),
      ),
      undefined,
    );
    expect(options).toEqual([
      {
        id: 'cat:xd:codex:codex/gpt-5.5',
        label: 'Codex · GPT 5.5 折扣 · Cindy AI · 心动',
        group: 'Cindy AI · 心动',
        providerId: 'xd',
        agentKind: 'codex',
        modelId: 'codex/gpt-5.5',
        modelName: 'GPT 5.5 折扣',
        agentSuffix: 'Codex',
        budget: true,
        subscription: false,
        routing: {
          codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
          'claude-code': { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
        },
      },
      {
        id: 'cat:openai:codex:gpt-5.5',
        label: 'Codex · GPT 5.5 · OpenAI',
        group: 'OpenAI',
        providerId: 'openai',
        agentKind: 'codex',
        modelId: 'gpt-5.5',
        modelName: 'GPT 5.5',
        agentSuffix: 'Codex',
        budget: false,
        subscription: true,
        routing: { codex: { upstream: 'https://api.example.com', authStrategy: 'oauth-token' } },
      },
    ]);
  });

  it('停用轴:供应商级与逐模型停用都过滤', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({ id: 'xd', models: { codex: [chat('gpt-a'), chat('gpt-b')] } }),
        provider({ id: 'openai', agents: ['codex'], models: { codex: [chat('claude-c')] } }),
      ),
      { disabledProviders: { openai: true }, disabledModels: { 'xd:gpt-a': true } },
    );
    expect(options.map((o) => o.id)).toEqual(['cat:xd:codex:gpt-b']);
  });

  it('过滤目录视图中已停用的模型并透传默认可见性', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          models: {
            codex: [
              chat('disabled', { disabled: true }),
              chat('retired', { status: 'retired' }),
              chat('hidden-by-default', { defaultEnabled: false }),
            ],
          },
        }),
      ),
      undefined,
    );

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      id: 'cat:xd:codex:hidden-by-default',
      defaultEnabled: false,
    });
  });

  it('非聊天模型过滤:mode 非聊天能态、mode 缺省但 group 是已知非聊天分类', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          models: {
            codex: [
              chat('embed-1', { mode: 'embedding' }),
              chat('gpt-plain'),
              chat('img-1', { mode: 'image_generation' }),
              chat('codex/gpt-5.5', { mode: 'responses' }),
              chat('seedream-5', { group: 'image' }),
              chat('mystery-1'),
            ],
          },
        }),
      ),
      undefined,
    );
    expect(options.map((o) => o.id)).toEqual([
      'cat:xd:codex:gpt-plain',
      'cat:xd:codex:codex/gpt-5.5',
      'cat:xd:codex:mystery-1',
    ]);
  });

  it('pi 档:缺 routing 不进清单;声明完整的 pi runtime 声明即出线(含 anthropic-messages)', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({ id: 'pi-prov', agents: ['pi'], models: { pi: [chat('pi-m')] as never } }),
        provider({
          id: 'pi-full',
          source: 'user',
          agents: ['pi'],
          routing: { pi: { upstream: 'https://up.example.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-chat' } },
          models: { pi: [chat('pi-m', { group: 'custom:pi-full' })] },
        }),
        provider({
          id: 'pi-anthropic',
          source: 'user',
          agents: ['pi'],
          routing: { pi: { upstream: 'https://up.example.com', authStrategy: 'api-key-header', wireProtocol: 'anthropic-messages' } },
          models: { pi: [chat('pi-m2', { group: 'custom:pi-anthropic' })] },
        }),
      ),
      undefined,
    );
    expect(options.map((o) => [o.id, o.agentSuffix])).toEqual([
      ['cat:pi-full:pi:pi-m', 'Pi'],
      ['cat:pi-anthropic:pi:pi-m2', 'Pi'],
    ]);
  });

  it('自定义供应商:routing 禁用 / 鉴权策略不支持 / 缺上游 → 排除;结构完整 → 收', () => {
    const custom = (id: string, routing: Provider['routing']) =>
      provider({
        id,
        source: 'user',
        agents: ['codex'],
        routing,
        models: { codex: [chat(`${id}-m`, { group: `custom:${id}` })] },
      });
    const options = buildTextOneshotPinOptions(
      catalogOf(
        custom('ok-key', { codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' } }),
        custom('ok-oauth', { codex: { upstream: 'https://up.example.com', authStrategy: 'oauth-token' } }),
        custom('bad-disabled', { codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header', disabled: true } }),
        custom('bad-auth', { codex: { upstream: 'https://up.example.com', authStrategy: 'bespoke' as never } }),
        custom('bad-upstream', { codex: { upstream: '', authStrategy: 'api-key-header' } }),
      ),
      undefined,
    );
    expect(options.map((o) => o.id)).toEqual(['cat:ok-key:codex:ok-key-m', 'cat:ok-oauth:codex:ok-oauth-m']);
  });

  it('内置供应商只收执行侧认的四家;第五家内置(如 gemini 配上 agent)不进清单', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({ id: 'xd', models: { codex: [chat('gpt-a')] } }),
        provider({ id: 'gemini', models: { codex: [chat('gemini-3-flash')] } }),
      ),
      undefined,
    );
    expect(options.map((o) => o.id)).toEqual(['cat:xd:codex:gpt-a']);
  });

  it('自定义供应商 wire 与执行侧出线不一致的组合不进清单', () => {
    const custom = (id: string, agentKind: 'codex' | 'claude-code' | 'pi', wireProtocol?: string) =>
      provider({
        id,
        source: 'user',
        agents: [agentKind],
        routing: {
          [agentKind]: {
            upstream: 'https://up.example.com',
            authStrategy: 'api-key-header',
            ...(wireProtocol !== undefined ? { wireProtocol } : {}),
          },
        } as Provider['routing'],
        models: { [agentKind]: [chat(`m`, { group: `custom:${id}` })] } as Provider['models'],
      });
    const options = buildTextOneshotPinOptions(
      catalogOf(
        custom('cc-anthropic', 'claude-code', 'anthropic-messages'),
        custom('cc-openai', 'claude-code', 'openai-chat'),
        custom('cx-chat', 'codex', 'openai-chat'),
        custom('cx-anthropic', 'codex', 'anthropic-messages'),
        custom('cx-default', 'codex'),
        custom('cx-google', 'codex', 'google-generative-ai'),
        custom('pi-chat', 'pi', 'openai-chat'),
        custom('pi-anthropic', 'pi', 'anthropic-messages'),
        custom('pi-google', 'pi', 'google-generative-ai'),
        custom('pi-default', 'pi'),
      ),
      undefined,
    );
    expect(options.map((o) => o.id)).toEqual([
      'cat:cc-anthropic:claude-code:m',
      'cat:cx-chat:codex:m',
      'cat:cx-default:codex:m',
      'cat:pi-chat:pi:m',
      'cat:pi-anthropic:pi:m',
      'cat:pi-default:pi:m',
    ]);
  });

  it('每个 Agent + Model 路由独立成行并始终标注 Agent', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          name: 'GW',
          models: { codex: [chat('gpt-5.5', { name: 'GPT 5.5' })], 'claude-code': [chat('gpt-5.5', { name: 'GPT 5.5' })] },
        }),
        provider({
          id: 'dual',
          name: 'Dual',
          source: 'user',
          agents: ['codex', 'claude-code'],
          routing: {
            codex: { upstream: 'https://cx.example.com', authStrategy: 'api-key-header' },
            'claude-code': { upstream: 'https://cc.example.com', authStrategy: 'api-key-header' },
          },
          models: {
            codex: [chat('gpt-5.5', { name: 'GPT 5.5', group: 'custom:dual' })],
            'claude-code': [chat('gpt-5.5', { name: 'GPT 5.5', group: 'custom:dual' })],
          },
        }),
      ),
      undefined,
    );
    expect(options.map((o) => [o.id, o.label])).toEqual([
      ['cat:xd:codex:gpt-5.5', 'Codex · GPT 5.5 · Cindy AI'],
      ['cat:xd:claude-code:gpt-5.5', 'Claude Code · GPT 5.5 · Cindy AI'],
      ['cat:dual:codex:gpt-5.5', 'Codex · GPT 5.5 · Dual'],
      ['cat:dual:claude-code:gpt-5.5', 'Claude Code · GPT 5.5 · Dual'],
    ]);
    expect(options.map((o) => o.agentSuffix)).toEqual([
      'Codex',
      'Claude Code',
      'Codex',
      'Claude Code',
    ]);
  });

  it('同一供应商下完全相同的 Agent + Model 路由只显示一次', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          models: {
            codex: [
              chat('gpt-5.5', { name: 'GPT 5.5' }),
              chat('gpt-5.5', { name: 'GPT 5.5 duplicate' }),
            ],
          },
        }),
      ),
      undefined,
    );

    expect(options.map((o) => [o.id, o.label])).toEqual([
      ['cat:xd:codex:gpt-5.5', 'Codex · GPT 5.5 · Cindy AI'],
    ]);
  });

  it('供应商序:缺省 xd 在首(系统默认链的家);用户显式排序优先', () => {
    const catalog = catalogOf(
      provider({ id: 'openai', name: 'OpenAI', models: { codex: [chat('gpt-5.5')] } }),
      provider({ id: 'xd', name: 'GW', models: { codex: [chat('gpt-a')] } }),
      provider({ id: 'xai', name: 'xAI', models: { codex: [chat('grok-4')] } }),
    );
    expect(
      buildTextOneshotPinOptions(catalog, undefined).map((o) => o.providerId),
    ).toEqual(['xd', 'openai', 'xai']);
    expect(
      buildTextOneshotPinOptions(catalog, undefined, []).map((o) => o.providerId),
    ).toEqual(['xd', 'openai', 'xai']);
    expect(
      buildTextOneshotPinOptions(catalog, undefined, ['xai', 'openai']).map((o) => o.providerId),
    ).toEqual(['xai', 'openai', 'xd']);
  });

  it('供应商内模型按 sortOrder 升序(缺省排末尾,稳定)', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'xd',
          models: {
            codex: [
              chat('gpt-late', { sortOrder: 40 }),
              chat('gpt-early', { sortOrder: 10 }),
              chat('gpt-none'),
            ],
          },
        }),
      ),
      undefined,
    );
    expect(options.map((o) => o.modelId)).toEqual(['gpt-early', 'gpt-late', 'gpt-none']);
  });

  it('下发 renderer 的 routing 剥掉 headerOverride(可含明文 key),其余结构字段保留', () => {
    const options = buildTextOneshotPinOptions(
      catalogOf(
        provider({
          id: 'dual',
          source: 'user',
          agents: ['codex'],
          routing: {
            codex: {
              upstream: 'https://up.example.com',
              authStrategy: 'api-key-header',
              headerOverride: { authorization: 'Bearer plain-text-key' },
            },
          } as Provider['routing'],
          models: { codex: [chat('gpt-m', { group: 'custom:dual' })] },
        }),
      ),
      undefined,
    );
    expect(options).toHaveLength(1);
    const routing = options[0]!.routing as Record<string, Record<string, unknown>>;
    expect(routing['codex']?.['upstream']).toBe('https://up.example.com');
    expect(routing['codex']).not.toHaveProperty('headerOverride');
  });

  it('凭证探测:未配置的 (供应商×agent) 组合不进清单;声明解析跳过未配置落到下一家', () => {
    const catalog = catalogOf(
      provider({ id: 'xd', models: { codex: [chat('gpt-a')] } }),
      provider({ id: 'openai', name: 'OpenAI', models: { codex: [chat('gpt-5.5')] } }),
      provider({ id: 'xai', name: 'xAI', models: { codex: [chat('gpt-5.5')] } }),
    );
    const onlyXd = (p: Provider) => p.id === 'xd';
    expect(
      buildTextOneshotPinOptions(catalog, undefined, undefined, onlyXd).map((o) => o.providerId),
    ).toEqual(['xd']);
    const noXd = (p: Provider) => p.id !== 'xd';
    expect(resolveOneshotCatalogModel(catalog, undefined, 'gpt-5.5', undefined, noXd)).toEqual({
      providerId: 'openai',
      agentKind: 'codex',
      model: 'gpt-5.5',
    });
    expect(
      resolveOneshotCatalogModel(catalog, undefined, 'gpt-5.5', undefined, (p) => p.id === 'xai'),
    ).toEqual({ providerId: 'xai', agentKind: 'codex', model: 'gpt-5.5' });
    expect(
      resolveOneshotCatalogModel(catalog, undefined, 'gpt-5.5', undefined, () => false),
    ).toBeNull();
  });
});

describe('resolveOneshotCatalogModel', () => {
  it('命中即返回,codex 先于 claude-code;停用条目跳过', () => {
    const catalog = catalogOf(
      provider({
        id: 'xd',
        models: { codex: [chat('codex/gpt-5.5')], 'claude-code': [chat('codex/gpt-5.5')] },
      }),
      provider({ id: 'openai', agents: ['codex'], models: { codex: [chat('codex/gpt-5.5')] } }),
    );
    expect(resolveOneshotCatalogModel(catalog, undefined, 'codex/gpt-5.5')).toEqual({
      providerId: 'xd',
      agentKind: 'codex',
      model: 'codex/gpt-5.5',
    });
    expect(
      resolveOneshotCatalogModel(catalog, { disabledModels: { 'xd:codex/gpt-5.5': true } }, 'codex/gpt-5.5'),
    ).toEqual({ providerId: 'openai', agentKind: 'codex', model: 'codex/gpt-5.5' });
  });

  it('目录没有 / 空白声明 / 供应商整体停用 → null(按未声明处理)', () => {
    const catalog = catalogOf(provider({ id: 'xd', models: { codex: [chat('gpt-a')] } }));
    expect(resolveOneshotCatalogModel(catalog, undefined, 'no-such-model')).toBeNull();
    expect(resolveOneshotCatalogModel(catalog, undefined, '   ')).toBeNull();
    expect(resolveOneshotCatalogModel(catalog, { disabledProviders: { xd: true } }, 'gpt-a')).toBeNull();
  });

  it('目录视图中已停用的模型不能作为声明路由', () => {
    const catalog = catalogOf(
      provider({ id: 'xd', models: { codex: [chat('gpt-disabled', { disabled: true })] } }),
    );
    expect(resolveOneshotCatalogModel(catalog, undefined, 'gpt-disabled')).toBeNull();
  });

  it('目录中已退役的模型不能作为声明路由', () => {
    const catalog = catalogOf(
      provider({ id: 'xd', models: { codex: [chat('gpt-retired', { status: 'retired' })] } }),
    );
    expect(resolveOneshotCatalogModel(catalog, undefined, 'gpt-retired')).toBeNull();
  });
});

it('never lists a retired independent Claude account as a quick-answer pin', () => {
  const p = provider({ id: 'claude-work', source: 'user', agents: ['codex'],
    auth: { method: 'oauth', native: 'claude' },
    routing: { codex: { upstream: 'https://account.example/v1', authStrategy: 'provider-oauth-header' } },
    models: { codex: [chat('gpt-5.5', { mode: 'chat' })] } });
  expect(buildTextOneshotPinOptions(catalogOf(p), undefined)).toEqual([]);
});

it.each(['xai', 'codex'] as const)('lists an independent %s account using its own pin identity', (native) => {
  const p = provider({ id: `${native}-work`, source: 'user', agents: ['codex'],
    auth: { method: 'oauth', native },
    routing: { codex: { upstream: 'https://account.example/v1', authStrategy: 'provider-oauth-header' } },
    models: { codex: [chat('gpt-5.5', { mode: 'chat' })] } });
  expect(buildTextOneshotPinOptions(catalogOf(p), undefined)).toEqual([
    expect.objectContaining({ providerId: p.id, id: encodeCatalogPin(p.id, 'codex', 'gpt-5.5') }),
  ]);
  expect(buildTextOneshotPinOptions(catalogOf({ ...p, routing: { codex: { ...p.routing.codex!, disabled: true } } }), undefined)).toEqual([]);
});

describe('resolveOneshotSessionRoute', () => {
  it('校验活跃/空闲本机任务会话的可执行 oneshot 路由，不可路由或无凭证一律回 null', () => {
    const catalog = catalogOf(
      provider({
        id: 'anthropic',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'oauth', native: 'claude' },
        models: { 'claude-code': [chat('claude-opus-4-6')] },
      }),
      provider({
        id: 'xd',
        source: 'builtin',
        agents: ['codex', 'claude-code', 'pi'],
        routing: {
          codex: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
          'claude-code': { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
          pi: { upstream: 'https://up.example.com', authStrategy: 'api-key-header' },
        },
        models: {
          codex: [chat('gpt-5.5')],
          'claude-code': [chat('claude-opus-4-6')],
          pi: [chat('gpt-5.5')],
        },
      }),
      provider({
        id: 'openai',
        source: 'builtin',
        agents: ['codex'],
        models: { codex: [chat('gpt-5.5')] },
      }),
    );

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'anthropic', agentKind: 'cc', model: 'claude-opus-4-6' },
        (p) => p.id !== 'anthropic',
      ),
    ).toBeNull();

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'xd', agentKind: 'acp', model: 'claude-opus-4-6' },
        () => true,
      ),
    ).toBeNull();

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: null, agentKind: 'codex', model: 'gpt-5.5' },
        () => true,
      ),
    ).toBeNull();
    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'xd', agentKind: null, model: 'gpt-5.5' },
        () => true,
      ),
    ).toBeNull();

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'xd', agentKind: 'cc', model: 'claude-opus-4-6' },
        () => true,
      ),
    ).toEqual({ providerId: 'xd', agentKind: 'claude-code', model: 'claude-opus-4-6' });

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'xd', agentKind: 'pi', model: 'gpt-5.5' },
        () => true,
      ),
    ).toEqual({ providerId: 'xd', agentKind: 'pi', model: 'gpt-5.5' });

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'openai', agentKind: 'codex', model: 'gpt-5.5' },
        () => false,
      ),
    ).toBeNull();
    expect(
      resolveOneshotSessionRoute(
        catalog,
        { disabledModels: { 'xd:claude-opus-4-6': true } },
        { providerId: 'xd', agentKind: 'cc', model: 'claude-opus-4-6' },
        () => true,
      ),
    ).toBeNull();
  });

  it('显式 Pi 会话在自定义供应商同时配置 pi 与 codex 同名模型时，绝不串到 codex 连接或密钥', () => {
    const dualCustom = provider({
      id: 'custom-dual',
      source: 'user',
      agents: ['codex', 'pi'],
      routing: {
        codex: { upstream: 'https://codex.example/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' },
        pi: { upstream: 'https://pi.example/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-chat' },
      },
      models: {
        codex: [chat('shared-model')],
        pi: [chat('shared-model')],
      },
    });
    const catalog = catalogOf(dualCustom);

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'custom-dual', agentKind: 'pi', model: 'shared-model' },
        () => true,
      ),
    ).toEqual({ providerId: 'custom-dual', agentKind: 'pi', model: 'shared-model' });

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'custom-dual', agentKind: 'pi', model: 'shared-model' },
        (_p, agent) => agent === 'codex',
      ),
    ).toBeNull();

    const piDisabledCatalog = catalogOf({
      ...dualCustom,
      routing: {
        ...dualCustom.routing,
        pi: { ...dualCustom.routing.pi!, disabled: true },
      },
    });
    expect(
      resolveOneshotSessionRoute(
        piDisabledCatalog,
        undefined,
        { providerId: 'custom-dual', agentKind: 'pi', model: 'shared-model' },
        () => true,
      ),
    ).toBeNull();
  });

  it('自定义供应商上的 SDK-only Pi API 路由在锁定前被拒绝，保留 HTTP 可直连模型', () => {
    const customPi = provider({
      id: 'custom-pi',
      source: 'user',
      agents: ['pi'],
      routing: {
        pi: { upstream: 'https://pi-gateway.example/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' },
      },
      models: {
        pi: [
          chat('vertex-model', { api: 'google-vertex' }),
          chat('bedrock-model', { piApi: 'bedrock-converse-stream' }),
          chat('azure-model', { api: 'azure-openai-responses' }),
          chat('mistral-model', { api: 'mistral-conversations' }),
          chat('http-ok-model', { api: 'openai-responses' }),
        ],
      },
    });
    const catalog = catalogOf(customPi);

    for (const sdkOnlyId of ['vertex-model', 'bedrock-model', 'azure-model', 'mistral-model']) {
      expect(
        resolveOneshotSessionRoute(
          catalog,
          undefined,
          { providerId: 'custom-pi', agentKind: 'pi', model: sdkOnlyId },
          () => true,
        ),
      ).toBeNull();
    }

    expect(
      resolveOneshotSessionRoute(
        catalog,
        undefined,
        { providerId: 'custom-pi', agentKind: 'pi', model: 'http-ok-model' },
        () => true,
      ),
    ).toEqual({ providerId: 'custom-pi', agentKind: 'pi', model: 'http-ok-model' });
  });
});
