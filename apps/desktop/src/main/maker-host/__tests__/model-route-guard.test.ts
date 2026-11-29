/**
 * model-route-guard.test.ts —— 停用轴在 main 会话路由边界的三态裁决矩阵。
 * 纯函数直测(规则 14);register.ts 的 bootstrapSession / SET_MODEL / agent-switch
 * 只是薄接线。语义:pass = 不涉停用;reroute = 隐式默认落点被停用但有启用替代拷贝
 * (调用方以显式来源落地);reject = 显式点名停用来源 / 全部已连接拷贝停用。
 */

import { describe, expect, it } from 'vitest';

import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';

import {
  checkModelRoute,
  describeModelRouteRejection,
  materializeExclusiveProviderRoute,
  pickEnabledFallbackModel,
  resolveCurrentSetModelProviderId,
  resolveExclusiveSetModelReroute,
  resolveLenientRoute,
  resolveSetModelGuardProviderId,
  shouldApplyExclusiveProviderReroute,
} from '../model-route-guard.js';

describe('describeModelRouteRejection', () => {
  it('exclusive-source-unavailable 说清缺 SuperGrok/自定义源,不再冒充「设置里停用」(#3884)', () => {
    const text = describeModelRouteRejection('exclusive-source-unavailable', 'grok-4.6', null);
    expect(text).toContain('requires SuperGrok (xAI) or an explicitly selected custom source');
    expect(text).not.toContain('disabled in settings');
  });

  it('其余 reason 保持既有措辞', () => {
    expect(describeModelRouteRejection('model-disabled', 'm', null)).toBe(
      'model "m" is disabled in settings',
    );
    expect(describeModelRouteRejection('explicit-source-disabled', 'm', 'p')).toBe(
      'provider "p" is disabled for model "m" in settings',
    );
    expect(describeModelRouteRejection('capability-model', 'm', null)).toContain('not an agent chat model');
    expect(describeModelRouteRejection('model-retired', 'm', null)).toContain('retired from the catalog');
    expect(describeModelRouteRejection('payment-required', 'm', null)).toContain('requires paid access');
  });
});

function model(id: string, extra: Partial<CatalogModel> = {}): CatalogModel {
  return { id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null, ...extra };
}

function provider(
  id: string,
  models: CatalogModel[],
  source: Provider['source'] = 'builtin',
  agent: 'pi' | 'claude-code' = 'claude-code',
): Provider {
  return {
    id,
    name: id,
    source,
    agents: [agent],
    auth: { method: 'apiKey' },
    routing: {
      [agent]: {
        wireProtocol: agent === 'pi' ? 'openai-chat' : 'anthropic-messages',
        authStrategy: 'api_key',
      } as never,
    },
    models: { [agent]: models },
  };
}

// xd 是 claude-code 的原生默认来源(nativeDefaultSourceId 口径),anthropic 是替代拷贝。
const CATALOG: Catalog = {
  providers: [
    provider('xd', [model('claude-opus-5')]),
    provider('anthropic', [model('claude-opus-5')]),
  ],
} as Catalog;

function views(
  access?: Parameters<typeof buildRegistry>[3],
  connected: Record<string, boolean> = { xd: true, anthropic: true },
) {
  return buildRegistry(CATALOG, connected, {}, access);
}

describe('checkModelRoute', () => {
  it('无停用条目 / 目录不认识该模型 ⇒ pass(不新增拒绝面)', () => {
    expect(checkModelRoute(views(), 'claude-code', 'claude-opus-5', null)).toEqual({ kind: 'pass' });
    expect(checkModelRoute(views(), 'claude-code', 'unknown-model', null)).toEqual({ kind: 'pass' });
  });

  it('显式点名:停用或已删除的来源 reject;启用的来源 pass', () => {
    const v = views({ disabledModels: { 'xd:claude-opus-5': true } });
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', 'xd')).toEqual({
      kind: 'reject',
      reason: 'explicit-source-disabled',
    });
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', 'anthropic')).toEqual({ kind: 'pass' });
    // 已删除的连接不得借用同模型的其它账号，无论默认来源是否启用。
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', 'nonexistent')).toEqual({
      kind: 'reject',
      reason: 'explicit-source-unavailable',
    });
    expect(checkModelRoute(views(), 'claude-code', 'claude-opus-5', 'nonexistent')).toEqual({
      kind: 'reject',
      reason: 'explicit-source-unavailable',
    });
  });

  it('显式来源不提供该模型但别家有 ⇒ reroute，不再把陈旧 provider 留到运行时炸', () => {
    // 复刻现场：手机把 opencode-go 的 hy4-flash-free 记成了 minimax 来源。
    const catalog = {
      providers: [
        provider('minimax', [model('MiniMax-M3.1-Flash')], 'builtin', 'pi'),
        provider('opencode-go', [model('hy4-flash-free')], 'builtin', 'pi'),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { minimax: true, 'opencode-go': true }, {});
    expect(checkModelRoute(v, 'pi', 'hy4-flash-free', 'minimax')).toEqual({
      kind: 'reroute',
      providerId: 'opencode-go',
      reason: 'stale-explicit-provider',
    });
    // 显式点名用户自建来源时仍不静默换源。
    const userCatalog = {
      providers: [
        provider('minimax', [model('MiniMax-M3.1-Flash')], 'user', 'pi'),
        provider('opencode-go', [model('hy4-flash-free')], 'builtin', 'pi'),
      ],
    } as Catalog;
    const uv = buildRegistry(userCatalog, { minimax: true, 'opencode-go': true }, {});
    expect(checkModelRoute(uv, 'pi', 'hy4-flash-free', 'minimax')).toEqual({
      kind: 'reject',
      reason: 'explicit-source-unavailable',
    });
  });

  it('内置旧来源只有用户自建替代 ⇒ reject，不静默换到用户来源', () => {
    // 点名内置来源 = 明确费用归属；即使模型只存在于自建连接，也不能替用户换源。
    const catalog = {
      providers: [
        provider('minimax', [model('MiniMax-M3.1-Flash')], 'builtin', 'pi'),
        provider('my-litellm', [model('hy4-flash-free')], 'user', 'pi'),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { minimax: true, 'my-litellm': true }, {});
    expect(checkModelRoute(v, 'pi', 'hy4-flash-free', 'minimax')).toEqual({
      kind: 'reject',
      reason: 'explicit-source-unavailable',
    });
  });

  it('陈旧内置来源无启用替代 ⇒ 保留 model-disabled，宽松入口仍能走 fallbackModel', () => {
    const catalog = {
      providers: [
        provider('minimax', [model('MiniMax-M3.1-Flash')], 'builtin', 'pi'),
        provider('opencode-go', [model('hy4-flash-free')], 'builtin', 'pi'),
      ],
    } as Catalog;
    const v = buildRegistry(
      catalog,
      { minimax: true, 'opencode-go': true },
      {},
      { disabledModels: { 'opencode-go:hy4-flash-free': true } },
    );
    expect(checkModelRoute(v, 'pi', 'hy4-flash-free', 'minimax')).toEqual({
      kind: 'reject',
      reason: 'model-disabled',
    });
    expect(resolveLenientRoute(v, 'pi', 'hy4-flash-free', 'minimax', {
      fallbackModel: 'MiniMax-M3.1-Flash',
    })).toMatchObject({ model: 'MiniMax-M3.1-Flash', degraded: true });
  });

  it('用户/组织来源没有启用替代时严格拒绝，不借宽松入口改道默认来源', () => {
    for (const source of ['user', 'organization'] as const) {
      const catalog = {
        providers: [
          provider('minimax', [model('MiniMax-M3.1-Flash')], source, 'pi'),
          provider('opencode-go', [model('hy4-flash-free')], 'builtin', 'pi'),
        ],
      } as Catalog;
      const v = buildRegistry(
        catalog,
        { minimax: true, 'opencode-go': true },
        {},
        { disabledModels: { 'opencode-go:hy4-flash-free': true } },
      );
      expect(checkModelRoute(v, 'pi', 'hy4-flash-free', 'minimax')).toEqual({
        kind: 'reject',
        reason: 'explicit-source-unavailable',
      });
      expect(resolveLenientRoute(v, 'pi', 'hy4-flash-free', 'minimax', {
        fallbackModel: 'MiniMax-M3.1-Flash',
      })).toMatchObject({ model: undefined, providerId: 'minimax', degraded: true });
    }
  });

  it('删除账号后未知模型、空目录和宽松入口也不能回退其它账号', () => {
    for (const v of [views(), []]) {
      expect(checkModelRoute(v, 'claude-code', 'unknown-model', 'deleted-account'))
        .toEqual({ kind: 'reject', reason: 'explicit-source-unavailable' });
      expect(resolveLenientRoute(v, 'claude-code', 'claude-opus-5', 'deleted-account', { fallbackModel: 'unknown-model' }))
        .toEqual({ model: undefined, providerId: 'deleted-account', degraded: true });
    }
    expect(checkModelRoute(views(), 'claude-code', 'unknown-model', 'anthropic')).toEqual({ kind: 'pass' });
  });

  it('隐式来源:原生默认落点(xd)被停用且替代拷贝已连接启用 ⇒ reroute 到替代来源', () => {
    // 实际路由层对隐式来源走原生默认、不查停用标志 —— 仅放行等于继续用停用拷贝
    // 付费,必须显式改路由(PR #744 review 第三轮)。
    const v = views({ disabledModels: { 'xd:claude-opus-5': true } });
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', null)).toEqual({
      kind: 'reroute',
      providerId: 'anthropic',
    });
  });

  it('隐式来源:替代拷贝存在但**未连接** ⇒ reject(不能把会话路由到连不上的来源)', () => {
    const v = views(
      { disabledModels: { 'xd:claude-opus-5': true } },
      { xd: true, anthropic: false },
    );
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', null)).toEqual({
      kind: 'reject',
      reason: 'model-disabled',
    });
  });

  it('隐式来源:原生默认落点未被停用 ⇒ pass,不改变既有路由', () => {
    const v = views({ disabledModels: { 'anthropic:claude-opus-5': true } });
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', null)).toEqual({ kind: 'pass' });
  });

  it('零已连接来源 ⇒ pass(连接域问题,交给既有错误路径)', () => {
    const v = views(
      { disabledModels: { 'xd:claude-opus-5': true, 'anthropic:claude-opus-5': true } },
      { xd: false, anthropic: false },
    );
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', null)).toEqual({ kind: 'pass' });
  });

  it('付费模型实体与刷新失败后 tombstone 都拒绝 XD，且不阻断显式他源', () => {
    const locked = buildRegistry(
      {
        providers: [
          provider('xd', [model('paid-model', { availability: 'requires_payment' })]),
          provider('anthropic', [model('paid-model')]),
        ],
      } as Catalog,
      { xd: true, anthropic: true },
      {},
    );
    expect(checkModelRoute(locked, 'claude-code', 'paid-model', 'xd')).toEqual({
      kind: 'reject',
      reason: 'payment-required',
    });
    expect(checkModelRoute(locked, 'claude-code', 'paid-model', null)).toEqual({
      kind: 'reroute',
      providerId: 'anthropic',
      reason: 'payment-required',
    });

    const isPaymentRequiredTombstone = (providerId: string | null, modelId: string) =>
      (providerId === null || providerId === 'xd') && modelId === 'paid-model';
    const otherSourceOnly = buildRegistry(
      { providers: [provider('anthropic', [model('paid-model')])] } as Catalog,
      { anthropic: true },
      {},
    );
    expect(
      checkModelRoute(otherSourceOnly, 'claude-code', 'paid-model', 'xd', {
        isPaymentRequiredTombstone,
      }),
    ).toEqual({ kind: 'reject', reason: 'payment-required' });
    expect(
      checkModelRoute(otherSourceOnly, 'claude-code', 'paid-model', 'anthropic', {
        isPaymentRequiredTombstone,
      }),
    ).toEqual({ kind: 'pass' });
    expect(
      checkModelRoute([], 'claude-code', 'paid-model', null, {
        isPaymentRequiredTombstone,
      }),
    ).toEqual({ kind: 'reject', reason: 'payment-required' });
  });

  it('能力模型(图像/视频等分组)⇒ reject capability-model(隐式与显式点名同判)', () => {
    // 老控制端可经 allowlisted 通道直接点名图像模型当对话模型 —— 选择器的硬排除
    // 帮不上,必须在同一边界拒绝(PR #744 review 第四轮)。
    const catalog = {
      providers: [provider('xd', [model('seedream-5', { group: 'image' })])],
    } as Catalog;
    const v = buildRegistry(catalog, { xd: true }, {});
    expect(checkModelRoute(v, 'claude-code', 'seedream-5', null)).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
    expect(checkModelRoute(v, 'claude-code', 'seedream-5', 'xd')).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
  });

  it('retired tombstone 拒绝新路由、跳过 fallback；同 id 有有效他源时仅隐式改道', () => {
    const catalog = {
      providers: [
        provider('xd', [
          model('claude-opus-5', { status: 'retired' }),
          model('claude-sonnet-4-6'),
        ]),
        provider('anthropic', [model('claude-opus-5')]),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { xd: true, anthropic: true }, {});
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', 'xd')).toEqual({
      kind: 'reject',
      reason: 'model-retired',
    });
    expect(checkModelRoute(v, 'claude-code', 'claude-opus-5', null)).toEqual({
      kind: 'reroute',
      providerId: 'anthropic',
    });
    expect(pickEnabledFallbackModel(v, 'claude-code')).toEqual({
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
    });

    const allRetired = buildRegistry(
      { providers: [provider('xd', [model('claude-opus-5', { status: 'retired' })])] } as Catalog,
      { xd: true },
      {},
    );
    expect(checkModelRoute(allRetired, 'claude-code', 'claude-opus-5', null)).toEqual({
      kind: 'reject',
      reason: 'model-retired',
    });
    expect(pickEnabledFallbackModel(allRetired, 'claude-code')).toBeNull();
  });

  it('显式来源只有 Registry tombstone、目录无实体时仍拒绝；完整本地实体可复活', () => {
    const isRetiredTombstone = (providerId: string | null, modelId: string) =>
      (providerId === null || providerId === 'anthropic') && modelId === 'claude-gone';
    const otherSourceOnly = buildRegistry(
      { providers: [provider('xd', [model('claude-gone')])] } as Catalog,
      { xd: true },
      {},
    );
    expect(
      checkModelRoute(otherSourceOnly, 'claude-code', 'claude-gone', 'anthropic', {
        isRetiredTombstone,
      }),
    ).toEqual({ kind: 'reject', reason: 'model-retired' });
    expect(
      checkModelRoute([], 'claude-code', 'claude-gone', null, { isRetiredTombstone }),
    ).toEqual({ kind: 'reject', reason: 'model-retired' });
    expect(
      resolveLenientRoute([], 'claude-code', 'claude-gone', 'anthropic', {
        isRetiredTombstone,
      }),
    ).toEqual({ model: undefined, providerId: null, degraded: true });

    const withLocalRevival = buildRegistry(
      {
        providers: [
          provider('xd', [model('claude-gone')]),
          provider('anthropic', [model('claude-gone', { status: 'active' })]),
        ],
      } as Catalog,
      { xd: true, anthropic: true },
      {},
    );
    expect(
      checkModelRoute(withLocalRevival, 'claude-code', 'claude-gone', 'anthropic', {
        isRetiredTombstone,
      }),
    ).toEqual({ kind: 'pass' });
  });

  it('隐式来源:原生默认拷贝是能力模型而他源有聊天拷贝 ⇒ reroute;显式点名非聊天拷贝仍 reject(2026-07 review 第 26 轮)', () => {
    // xd(原生默认)把 shared-id 标为图像生成,openai 的拷贝是 chat。UI 的发送检查
    // (chatEligibleSourcesForModel)因 openai 判定"能发",守卫若 reject 会与 UI 口径
    // 打架;若 pass 实际路由层又会把请求发进 xd 的图像端点 —— 必须与停用轴同构,
    // 显式改道到聊天拷贝。
    const catalog = {
      providers: [
        provider('xd', [model('shared-id', { mode: 'image_generation' })]),
        provider('openai', [model('shared-id', { mode: 'chat' })]),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { xd: true, openai: true }, {});
    expect(checkModelRoute(v, 'claude-code', 'shared-id', null)).toEqual({
      kind: 'reroute',
      providerId: 'openai',
    });
    // 显式点名非聊天拷贝:点名是"花谁的钱"的明确表达,不静默换源,照旧 reject。
    expect(checkModelRoute(v, 'claude-code', 'shared-id', 'xd')).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
    // 显式选聊天拷贝所在来源:放行。
    expect(checkModelRoute(v, 'claude-code', 'shared-id', 'openai')).toEqual({ kind: 'pass' });
  });

  it('能力模型分类按将要路由的拷贝判:未连接来源的对话拷贝不构成豁免', () => {
    // 同 id 在 xd 是图像模型、在用户自定义 mycorp 是对话模型,但 mycorp 未连接:
    // 实际路由永远不会落到未连接拷贝,隐式与点名 xd 都必须拒(PR #744 review 第六轮)。
    const catalog = {
      providers: [
        provider('xd', [model('gpt-image-2', { group: 'image' })]),
        provider('mycorp', [model('gpt-image-2', { group: 'custom:mycorp' })], 'user'),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { xd: true, mycorp: false }, {});
    expect(checkModelRoute(v, 'claude-code', 'gpt-image-2', null)).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
    expect(checkModelRoute(v, 'claude-code', 'gpt-image-2', 'xd')).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
  });

  it('混源同 id 双连接:分类按选中来源 —— 显式选用户家对话拷贝放行,点名 XD 家能力拷贝拒,隐式默认改道到对话拷贝', () => {
    const catalog = {
      providers: [
        provider('xd', [model('gpt-image-2', { group: 'image' })]),
        provider('mycorp', [model('gpt-image-2', { group: 'custom:mycorp' })], 'user'),
      ],
    } as Catalog;
    const v = buildRegistry(catalog, { xd: true, mycorp: true }, {});
    expect(checkModelRoute(v, 'claude-code', 'gpt-image-2', 'mycorp')).toEqual({ kind: 'pass' });
    expect(checkModelRoute(v, 'claude-code', 'gpt-image-2', 'xd')).toEqual({
      kind: 'reject',
      reason: 'capability-model',
    });
    // 隐式:原生默认落点是 xd(能力拷贝),但用户家有已连接的对话拷贝 —— 与停用轴
    // 同构显式改道,不 reject(UI 的发送检查因 mycorp 判"能发",拒会口径打架;
    // 2026-07 review 第 26 轮)。
    expect(checkModelRoute(v, 'claude-code', 'gpt-image-2', null)).toEqual({
      kind: 'reroute',
      providerId: 'mycorp',
    });
  });

  it('供应商级停用与模型级同语义:点名 suspended 来源 reject;默认落点 suspended 且无替代 ⇒ reject', () => {
    expect(
      checkModelRoute(views({ disabledProviders: { xd: true } }), 'claude-code', 'claude-opus-5', 'xd'),
    ).toEqual({ kind: 'reject', reason: 'explicit-source-disabled' });
    expect(
      checkModelRoute(
        views({ disabledProviders: { xd: true, anthropic: true } }),
        'claude-code',
        'claude-opus-5',
        null,
      ),
    ).toEqual({ kind: 'reject', reason: 'model-disabled' });
    // suspended 默认落点 + 启用替代 ⇒ reroute。
    expect(
      checkModelRoute(views({ disabledProviders: { xd: true } }), 'claude-code', 'claude-opus-5', null),
    ).toEqual({ kind: 'reroute', providerId: 'anthropic' });
  });
});

describe('resolveLenientRoute(自动化直建会话的宽松降级)', () => {
  it('原样可用 ⇒ 原样;隐式默认被停用有替代 ⇒ 显式落替代(均不算 degraded)', () => {
    expect(resolveLenientRoute(views(), 'claude-code', 'claude-opus-5', null)).toEqual({
      model: 'claude-opus-5',
      providerId: null,
      degraded: false,
    });
    expect(
      resolveLenientRoute(
        views({ disabledModels: { 'xd:claude-opus-5': true } }),
        'claude-code',
        'claude-opus-5',
        null,
      ),
    ).toEqual({ model: 'claude-opus-5', providerId: 'anthropic', degraded: false });
  });

  it('显式来源被停用但模型仍可路由 ⇒ 丢弃来源保模型(degraded)', () => {
    // anthropic 被点名且停用;xd(隐式默认)未停用 ⇒ 丢显式来源,隐式默认接住。
    expect(
      resolveLenientRoute(
        views({ disabledModels: { 'anthropic:claude-opus-5': true } }),
        'claude-code',
        'claude-opus-5',
        'anthropic',
      ),
    ).toEqual({ model: 'claude-opus-5', providerId: null, degraded: true });
    // 显式来源停用 + 隐式默认(xd)也停用但 anthropic…此例换:显式 xd 停用、隐式默认
    // 落 xd 也停用、替代 anthropic 启用 ⇒ 丢显式来源后 reroute 到替代。
    expect(
      resolveLenientRoute(
        views({ disabledModels: { 'xd:claude-opus-5': true } }),
        'claude-code',
        'claude-opus-5',
        'xd',
      ),
    ).toEqual({ model: 'claude-opus-5', providerId: 'anthropic', degraded: true });
  });

  it('R23:仅换来源(reroute / 丢弃显式来源)也按落地拷贝 reconcile effort', () => {
    // effort 支持是 per-(来源, 模型) 的:xd 拷贝到 max,anthropic 拷贝只到 high。
    const catalog: Catalog = {
      providers: [
        provider('xd', [
          model('claude-opus-5', { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' }),
        ]),
        provider('anthropic', [
          model('claude-opus-5', { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }),
        ]),
      ],
    } as Catalog;
    // 隐式默认(xd)停用 ⇒ reroute 到 anthropic:desiredEffort=max 落地拷贝不支持 ⇒ 取默认档。
    const rerouted = buildRegistry(
      catalog,
      { xd: true, anthropic: true },
      {},
      { disabledModels: { 'xd:claude-opus-5': true } },
    );
    expect(
      resolveLenientRoute(rerouted, 'claude-code', 'claude-opus-5', null, { desiredEffort: 'max' }),
    ).toEqual({ model: 'claude-opus-5', providerId: 'anthropic', degraded: false, effort: 'high' });
    // 落地拷贝仍支持 desiredEffort ⇒ 保留原档。
    expect(
      resolveLenientRoute(rerouted, 'claude-code', 'claude-opus-5', null, { desiredEffort: 'medium' }),
    ).toEqual({ model: 'claude-opus-5', providerId: 'anthropic', degraded: false, effort: 'medium' });
    // 丢弃停用显式来源落隐式默认(xd 拷贝支持 max)⇒ effort 保留。
    const dropped = buildRegistry(
      catalog,
      { xd: true, anthropic: true },
      {},
      { disabledModels: { 'anthropic:claude-opus-5': true } },
    );
    expect(
      resolveLenientRoute(dropped, 'claude-code', 'claude-opus-5', 'anthropic', { desiredEffort: 'max' }),
    ).toEqual({ model: 'claude-opus-5', providerId: null, degraded: true, effort: 'max' });
  });

  it('所有已连接拷贝被停用 ⇒ 连模型一起丢弃(交回 agent 默认路由)', () => {
    expect(
      resolveLenientRoute(
        views({ disabledModels: { 'xd:claude-opus-5': true, 'anthropic:claude-opus-5': true } }),
        'claude-code',
        'claude-opus-5',
        'xd',
      ),
    ).toEqual({ model: undefined, providerId: null, degraded: true });
  });

  it('无模型 ⇒ 原样透传(不涉裁决)', () => {
    expect(resolveLenientRoute(views(), 'claude-code', undefined, 'xd')).toEqual({
      model: undefined,
      providerId: 'xd',
      degraded: false,
    });
  });

  it('④ 换模型:入口默认兜底同走裁决;默认也死时退到目录第一份启用对话模型;全停 ⇒ undefined', () => {
    // xd 只有 opus;anthropic 有 opus + haiku。
    const catalog = {
      providers: [
        provider('xd', [model('claude-opus-5')]),
        provider('anthropic', [model('claude-opus-5'), model('claude-haiku-4-5')]),
      ],
    } as Catalog;
    const mk = (access?: Parameters<typeof buildRegistry>[3]) =>
      buildRegistry(catalog, { xd: true, anthropic: true }, {}, access);
    const opusDead = { disabledModels: { 'xd:claude-opus-5': true, 'anthropic:claude-opus-5': true } };

    // 入口默认(haiku)启用 ⇒ 兜底走它(经裁决,隐式路由可用则不强制显式来源)。
    expect(
      resolveLenientRoute(mk(opusDead), 'claude-code', 'claude-opus-5', null, {
        fallbackModel: 'claude-haiku-4-5',
      }),
    ).toEqual({ model: 'claude-haiku-4-5', providerId: null, degraded: true });

    // 不带入口默认 ⇒ 直接退到目录第一份启用对话模型(显式带上来源,防同 id 隐式
    // 默认又落回停用拷贝)。
    expect(
      resolveLenientRoute(mk(opusDead), 'claude-code', 'claude-opus-5', null),
    ).toEqual({ model: 'claude-haiku-4-5', providerId: 'anthropic', degraded: true });

    // 入口默认自己也被停用、目录再无启用对话模型 ⇒ model undefined(调用方失败收口),
    // 绝不把未经裁决的模型漏回去(PR #744 review 第六轮)。
    const allDead = {
      disabledModels: {
        'xd:claude-opus-5': true,
        'anthropic:claude-opus-5': true,
        'anthropic:claude-haiku-4-5': true,
      },
    };
    expect(
      resolveLenientRoute(mk(allDead), 'claude-code', 'claude-opus-5', 'xd', {
        fallbackModel: 'claude-haiku-4-5',
      }),
    ).toEqual({ model: undefined, providerId: null, degraded: true });
  });

  it('④ 换模型时按解析条目 reconcile effort:超出支持集取默认档,仍支持则保留', () => {
    // haiku 支持 low/high、默认 low;保存档 max 超出支持集。
    const catalog = {
      providers: [
        provider('xd', [model('claude-opus-5')]),
        provider('anthropic', [
          model('claude-opus-5'),
          model('claude-haiku-4-5', { efforts: ['low', 'high'], defaultEffort: 'low' }),
        ]),
      ],
    } as Catalog;
    const opusDead = {
      disabledModels: { 'xd:claude-opus-5': true, 'anthropic:claude-opus-5': true },
    };
    const v = buildRegistry(catalog, { xd: true, anthropic: true }, {}, opusDead);
    expect(
      resolveLenientRoute(v, 'claude-code', 'claude-opus-5', null, { desiredEffort: 'max' }),
    ).toEqual({
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
      degraded: true,
      effort: 'low',
    });
    expect(
      resolveLenientRoute(v, 'claude-code', 'claude-opus-5', null, { desiredEffort: 'high' }),
    ).toMatchObject({ model: 'claude-haiku-4-5', effort: 'high' });
    // 模型未换(pass)时不产出 effort:调用方保持自己的保存档。
    expect(
      resolveLenientRoute(views(), 'claude-code', 'claude-opus-5', null, { desiredEffort: 'max' }),
    ).toEqual({ model: 'claude-opus-5', providerId: null, degraded: false });
  });
});

describe('materializeExclusiveProviderRoute', () => {
  function xaiViews(connected: Record<string, boolean> = { xd: true, xai: true }) {
    const catalog = {
      providers: [
        provider('xd', [model('claude-opus-5')]),
        provider('anthropic', [model('claude-opus-5')]),
        provider('openai', [model('gpt-5.5')]),
        provider('gemini', [model('gemini-3-flash')]),
        {
          ...provider('xai', [model('xai/grok-4.5')]),
          agents: ['claude-code', 'pi'],
        },
      ],
    } as Catalog;
    return buildRegistry(catalog, {
      anthropic: true,
      openai: true,
      gemini: true,
      ...connected,
    });
  }

  it('checkModelRoute 对隐式裸 Grok 直接改绑 xAI,IM 默认不必再补一口', () => {
    expect(checkModelRoute(xaiViews(), 'pi', 'grok-4.6', null))
      .toEqual({ kind: 'reroute', providerId: 'xai' });
    expect(checkModelRoute(xaiViews({ xd: true, xai: false }), 'pi', 'grok-4.6', null))
      .toEqual({ kind: 'reject', reason: 'exclusive-source-unavailable' });
    expect(checkModelRoute(views(), 'claude-code', 'claude-opus-5', null))
      .toEqual({ kind: 'pass' });
  });

  it('Claude/GPT 双来源保持 keep,不打断默认队列', () => {
    expect(materializeExclusiveProviderRoute(views(), 'claude-code', 'claude-opus-5', null))
      .toEqual({ kind: 'keep' });
  });

  it('裸 grok / xai/ 前缀在 xAI 已连接时钉死 xai', () => {
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'grok-4.6', null))
      .toEqual({ kind: 'pin', providerId: 'xai' });
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'xai/grok-4.6', null))
      .toEqual({ kind: 'pin', providerId: 'xai' });
  });

  it('显式 xd 在 xAI 已连接时改绑 xAI,未连接才 reject', () => {
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'grok-4.6', 'xd'))
      .toEqual({ kind: 'pin', providerId: 'xai' });
    expect(materializeExclusiveProviderRoute(xaiViews({ xd: true, xai: false }), 'claude-code', 'grok-4.6', 'xd'))
      .toEqual({ kind: 'reject' });
    expect(materializeExclusiveProviderRoute(xaiViews({ xd: true, xai: false }), 'claude-code', 'grok-4.6', null))
      .toEqual({ kind: 'reject' });
  });

  it('内置 anthropic/openai 上的裸 Grok 改绑 xAI,不能 keep', () => {
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'grok-4.6', 'anthropic'))
      .toEqual({ kind: 'pin', providerId: 'xai' });
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'grok-4.6', 'openai'))
      .toEqual({ kind: 'pin', providerId: 'xai' });
    expect(materializeExclusiveProviderRoute(xaiViews({ xd: true, xai: false }), 'claude-code', 'grok-4.6', 'anthropic'))
      .toEqual({ kind: 'reject' });
  });

  it('目录里对应 xai/ 副本被停用时,裸 id 也不能 pin', () => {
    const catalog = {
      providers: [
        provider('xd', [model('claude-opus-5')]),
        {
          ...provider('xai', [model('xai/grok-4.5', { disabled: true })]),
          agents: ['claude-code', 'pi'],
        },
      ],
    } as Catalog;
    const views = buildRegistry(catalog, { xd: true, xai: true });
    expect(materializeExclusiveProviderRoute(views, 'claude-code', 'grok-4.5', null))
      .toEqual({ kind: 'reject' });
  });

  it('网关风格 x-ai/ 与自定义供应商不占用独占门', () => {
    expect(materializeExclusiveProviderRoute(xaiViews(), 'claude-code', 'x-ai/grok-4.6', null))
      .toEqual({ kind: 'keep' });
    const mixed = {
      providers: [
        provider('xd', [model('claude-opus-5')]),
        {
          ...provider('xai', [model('xai/grok-4.5')]),
          agents: ['claude-code', 'pi'],
        },
        provider('gemini', [model('gemini-3-flash')]),
        provider('my-litellm', [model('grok-4.6')], 'user'),
      ],
    } as Catalog;
    const mixedViews = buildRegistry(mixed, {
      xd: true,
      xai: true,
      gemini: true,
      'my-litellm': true,
    });
    expect(materializeExclusiveProviderRoute(mixedViews, 'claude-code', 'grok-4.6', 'my-litellm'))
      .toEqual({ kind: 'keep' });
    expect(materializeExclusiveProviderRoute(mixedViews, 'claude-code', 'grok-4.6', 'gemini'))
      .toEqual({ kind: 'pin', providerId: 'xai' });
    expect(materializeExclusiveProviderRoute(mixedViews, 'claude-code', 'grok-4.6', 'unknown-vendor'))
      .toEqual({ kind: 'keep' });
  });

  it('SET_MODEL undefined 保持当前 custom 来源,不会改绑 xAI', () => {
    expect(resolveSetModelGuardProviderId(undefined, 'my-litellm')).toBe('my-litellm');
    expect(resolveSetModelGuardProviderId(null, 'my-litellm')).toBeNull();
    expect(resolveExclusiveSetModelReroute(
      undefined,
      'my-litellm',
      'xai',
      true,
      [{ id: 'my-litellm', source: 'user' }],
    )).toBeUndefined();
    expect(resolveExclusiveSetModelReroute(undefined, null, 'xai')).toBe('xai');
    expect(resolveExclusiveSetModelReroute(undefined, 'anthropic', 'xai')).toBe('xai');
    expect(resolveExclusiveSetModelReroute('anthropic', 'anthropic', 'xai')).toBe('xai');
    expect(resolveExclusiveSetModelReroute('xd', null, 'xai')).toBe('xai');
    expect(shouldApplyExclusiveProviderReroute('anthropic')).toBe(true);
    expect(shouldApplyExclusiveProviderReroute('gemini')).toBe(true);
    expect(shouldApplyExclusiveProviderReroute('my-litellm', [{ id: 'my-litellm', source: 'user' }])).toBe(false);
    expect(shouldApplyExclusiveProviderReroute('gemini', [{ id: 'gemini', source: 'builtin' }])).toBe(true);
    expect(shouldApplyExclusiveProviderReroute('unknown-vendor', [{ id: 'gemini', source: 'builtin' }])).toBe(false);
    expect(resolveExclusiveSetModelReroute(null, 'my-litellm', 'xai')).toBe('xai');
  });

  it('未 hydrate 时用 DB 持久来源,不把 custom 会话当成默认队列', () => {
    expect(resolveCurrentSetModelProviderId(false, null, 'my-litellm')).toBe('my-litellm');
    expect(resolveCurrentSetModelProviderId(true, null, 'my-litellm')).toBeNull();
    expect(
      resolveExclusiveSetModelReroute(
        undefined,
        resolveCurrentSetModelProviderId(false, null, 'my-litellm'),
        'xai',
        true,
        [{ id: 'my-litellm', source: 'user' }],
      ),
    ).toBeUndefined();
    expect(resolveExclusiveSetModelReroute(undefined, null, 'xai', false)).toBeUndefined();
  });

  it('lenient 二次降级不会把独占 Grok 放成 providerId=null', () => {
    const v = xaiViews({ xd: true, xai: false });
    expect(resolveLenientRoute(v, 'claude-code', 'grok-4.6', 'xai')).toEqual({
      model: 'claude-opus-5',
      providerId: 'xd',
      degraded: true,
    });
  });
});
