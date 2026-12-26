import { describe, expect, it } from 'vitest';

import {
  UNIFIED_AGENT_PRIORITY,
  candidateAgentsForModel,
  catalogModelIdCandidates,
  findCatalogModel,
  uniqueRenamedSessionModelId,
  nativeAgentForProviderModel,
  normalizeModelIdForClassification,
  partitionEntriesByNativeAgent,
  pickRecommendedAgent,
  recommendedAgentForModel,
  resolveAgentCapability,
  resolveStoredModelEntry,
  resolveWireModelId,
  sortEntriesForAgent,
  unifiedModelEntries,
  unifiedModelKeyId,
  type UnifiedModelEntry,
} from '../unifiedSelection.js';
import type { ProviderView } from '../registry.js';
import type {
  AgentKind,
  AuthStrategy,
  CatalogModel,
  ProviderSource,
  RoutingDescriptor,
} from '../types.js';

function m(id: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id,
    name: id,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    ...over,
  };
}

interface ViewSpec {
  id: string;
  source?: ProviderSource;
  connected?: boolean;
  suspended?: boolean;
  authStrategy?: AuthStrategy;
  models: Partial<Record<AgentKind, CatalogModel[]>>;
  routingOverride?: Partial<Record<AgentKind, Partial<RoutingDescriptor>>>;
}

function view(spec: ViewSpec): ProviderView {
  const agents = Object.keys(spec.models) as AgentKind[];
  const routing: Partial<Record<AgentKind, RoutingDescriptor>> = {};
  for (const agent of agents) {
    routing[agent] = {
      upstream: 'https://example.test',
      authStrategy: spec.authStrategy ?? 'oauth-passthrough',
      ...(spec.routingOverride?.[agent] ?? {}),
    };
  }
  return {
    id: spec.id,
    name: spec.id,
    source: spec.source ?? 'builtin',
    agents,
    auth: { method: 'oauth' },
    routing,
    models: spec.models,
    connected: spec.connected ?? true,
    ...(spec.suspended ? { suspended: true } : {}),
  };
}

const anthropic = view({
  id: 'anthropic',
  models: {
    'claude-code': [m('claude-opus-5', { contextWindow: 200_000, supportsFastMode: true })],
    codex: [m('claude-opus-5', { supportsFastMode: false })],
    pi: [m('claude-opus-5')],
  },
});

const openai = view({
  id: 'openai',
  models: {
    codex: [
      m('gpt-5.6-luna', { name: 'GPT-5.6-Luna', contextWindow: 272_000, supportsFastMode: true }),
    ],
    'claude-code': [
      m('chatgpt/gpt-5.6-luna', {
        name: 'GPT-5.6-Luna (bridge)',
        contextWindow: 272_000,
        supportsFastMode: false,
      }),
    ],
    pi: [m('chatgpt/gpt-5.6-luna', { supportsFastMode: false })],
  },
  routingOverride: {
    'claude-code': { modelPrefixes: ['chatgpt/'] },
    pi: { modelPrefixes: ['chatgpt/'] },
  },
});

const xai = view({
  id: 'xai',
  models: {
    'claude-code': [m('xai/grok-4.5', { group: 'grok' })],
    codex: [m('xai/grok-4.5', { group: 'grok' })],
    pi: [m('xai/grok-4.5', { group: 'grok' })],
  },
  routingOverride: { codex: { modelIdRewrite: { stripPrefix: 'xai/' } } },
});

const xd = view({
  id: 'xd',
  authStrategy: 'gateway-key',
  models: {
    'claude-code': [
      m('claude-opus-5', { contextWindow: 1_000_000, contextWindowVerified: true }),
      m('gpt-5.5'),
      m('xd-only-model'),
    ],
    codex: [
      m('gpt-5.5', { contextWindow: 272_000 }),
      m('codex/gpt-5.5', { supportsFastMode: true }),
      m('codex-only-model'),
    ],
    pi: [m('claude-opus-5'), m('xd-only-model')],
  },
  routingOverride: { codex: { modelIdRewrite: { stripPrefix: 'codex/' } } },
});

const zhipu = view({
  id: 'zhipu',
  models: {
    'claude-code': [
      m('glm-5.2[1m]', { contextWindow: 1_000_000 }),
      m('glm-5.2', { contextWindow: 200_000 }),
    ],
    codex: [m('glm-5.2', { contextWindow: 200_000 })],
  },
});

const alwaysVisible = () => true;

function find(entries: readonly UnifiedModelEntry[], pid: string, mid: string) {
  return entries.find((e) => e.providerId === pid && e.modelId === mid);
}

describe('id 归一', () => {
  it('行身份 id 只剥 bridge 命名空间前缀', () => {
    expect(unifiedModelKeyId('chatgpt/gpt-5.6-luna')).toBe('gpt-5.6-luna');
    expect(unifiedModelKeyId('xai/grok-4.5')).toBe('grok-4.5');
    expect(unifiedModelKeyId('claude-opus-5[1m]')).toBe('claude-opus-5[1m]');
    expect(unifiedModelKeyId('codex/gpt-5.5')).toBe('codex/gpt-5.5');
  });

  it('分类归一在行身份之上再剥 [1m]', () => {
    expect(normalizeModelIdForClassification('claude-opus-5[1m]')).toBe('claude-opus-5');
    expect(normalizeModelIdForClassification('chatgpt/codex/gpt-5.5[1m]')).toBe('codex/gpt-5.5');
    expect(normalizeModelIdForClassification('codex/gpt-5.5')).toBe('codex/gpt-5.5');
  });

  it('目录查找候选 id:精确优先,含 bridge 壳与 host 的 [1m]/stripPrefix 口径', () => {
    expect(catalogModelIdCandidates('gpt-5.5')).toEqual([
      'gpt-5.5',
      'chatgpt/gpt-5.5',
      'xai/gpt-5.5',
    ]);
    expect(catalogModelIdCandidates('chatgpt/gpt-5.5')[0]).toBe('chatgpt/gpt-5.5');
    expect(catalogModelIdCandidates('chatgpt/gpt-5.5')).toContain('gpt-5.5');
    expect(catalogModelIdCandidates('gpt-5.5[1m]')).toContain('gpt-5.5');
    expect(catalogModelIdCandidates('codex/gpt-5.5[1m]', 'codex/')).toEqual([
      'codex/gpt-5.5[1m]',
      'chatgpt/codex/gpt-5.5[1m]',
      'xai/codex/gpt-5.5[1m]',
      'codex/gpt-5.5',
      'gpt-5.5[1m]',
      'gpt-5.5',
    ]);
  });

  it('exact 候选表不剥 [1m](候选推导不许落到另一件商品上),bridge / stripPrefix 仍归一', () => {
    expect(catalogModelIdCandidates('gpt-5.5[1m]', undefined, { exact: true })).toEqual([
      'gpt-5.5[1m]',
      'chatgpt/gpt-5.5[1m]',
      'xai/gpt-5.5[1m]',
    ]);
    expect(catalogModelIdCandidates('codex/gpt-5.5[1m]', 'codex/', { exact: true })).toEqual([
      'codex/gpt-5.5[1m]',
      'chatgpt/codex/gpt-5.5[1m]',
      'xai/codex/gpt-5.5[1m]',
      'gpt-5.5[1m]',
    ]);
  });

  it('findCatalogModel:精确 id 优先,[1m] 变体是独立条目不互相顶替', () => {
    const provider = view({
      id: 'p',
      models: {
        'claude-code': [
          m('claude-opus-5', { contextWindow: 200_000 }),
          m('claude-opus-5[1m]', { contextWindow: 1_000_000 }),
        ],
      },
    });
    expect(findCatalogModel(provider, 'claude-opus-5', 'claude-code')?.contextWindow).toBe(200_000);
    expect(findCatalogModel(provider, 'claude-opus-5[1m]', 'claude-code')?.contextWindow).toBe(
      1_000_000,
    );
  });

  it('findCatalogModel:目录没有 [1m] 变体时回落基础 id(会话侧 wire id 归一)', () => {
    const provider = view({ id: 'p', models: { 'claude-code': [m('claude-opus-5')] } });
    expect(findCatalogModel(provider, 'claude-opus-5[1m]', 'claude-code')?.id).toBe('claude-opus-5');
  });

  it('findCatalogModel:按该路由的 stripPrefix 归一(codex/ 折扣路由)', () => {
    const provider = view({
      id: 'p',
      models: { codex: [m('gpt-5.5')] },
      routingOverride: { codex: { modelIdRewrite: { stripPrefix: 'codex/' } } },
    });
    expect(findCatalogModel(provider, 'codex/gpt-5.5', 'codex')?.id).toBe('gpt-5.5');
  });

  it('resolveWireModelId:归一化 id → 各引擎真实 wire id', () => {
    expect(resolveWireModelId(openai, 'gpt-5.6-luna', 'codex')).toBe('gpt-5.6-luna');
    expect(resolveWireModelId(openai, 'gpt-5.6-luna', 'claude-code')).toBe('chatgpt/gpt-5.6-luna');
    expect(resolveWireModelId(openai, 'gpt-5.6-luna', 'pi')).toBe('chatgpt/gpt-5.6-luna');
    expect(resolveWireModelId(openai, 'chatgpt/gpt-5.6-luna', 'codex')).toBe('gpt-5.6-luna');
    expect(resolveWireModelId(anthropic, 'gpt-5.6-luna', 'codex')).toBeNull();
  });
});

describe('candidateAgentsForModel', () => {
  const providers = [anthropic, openai, xai, xd];

  it('按 UNIFIED_AGENT_PRIORITY 序返回该 (provider, model) 真正可路由的引擎', () => {
    expect(candidateAgentsForModel(providers, 'anthropic', 'claude-opus-5')).toEqual([
      'claude-code',
      'codex',
      'pi',
    ]);
    expect(UNIFIED_AGENT_PRIORITY).toEqual(['claude-code', 'codex', 'pi']);
  });

  it('bridge 壳与 root 条目寻址同一逻辑模型,候选是并集', () => {
    expect(candidateAgentsForModel(providers, 'openai', 'gpt-5.6-luna')).toEqual([
      'claude-code',
      'codex',
      'pi',
    ]);
    expect(candidateAgentsForModel(providers, 'openai', 'chatgpt/gpt-5.6-luna')).toEqual([
      'claude-code',
      'codex',
      'pi',
    ]);
  });

  it('同名模型多来源:候选按点名的来源解析,不读拍平去重列表', () => {
    expect(candidateAgentsForModel(providers, 'anthropic', 'claude-opus-5')).toEqual([
      'claude-code',
      'codex',
      'pi',
    ]);
    expect(candidateAgentsForModel(providers, 'xd', 'claude-opus-5')).toEqual([
      'claude-code',
      'pi',
    ]);
  });

  it('XD 独占:只有网关提供的模型仍能解析出候选', () => {
    expect(candidateAgentsForModel(providers, 'xd', 'xd-only-model')).toEqual([
      'claude-code',
      'pi',
    ]);
    expect(candidateAgentsForModel(providers, 'xd', 'codex-only-model')).toEqual(['codex']);
    expect(candidateAgentsForModel(providers, 'xd', 'not-in-gateway')).toEqual([]);
  });

  it('`codex/` 折扣条目不与同名全价条目合并', () => {
    expect(candidateAgentsForModel(providers, 'xd', 'gpt-5.5')).toEqual(['claude-code', 'codex']);
    expect(candidateAgentsForModel(providers, 'xd', 'codex/gpt-5.5')).toEqual(['codex']);
  });

  it('未连接 / 已停用的供应商没有候选(草稿口径)', () => {
    const offline = [view({ id: 'anthropic', connected: false, models: anthropic.models })];
    expect(candidateAgentsForModel(offline, 'anthropic', 'claude-opus-5')).toEqual([]);
    const suspended = [view({ id: 'anthropic', suspended: true, models: anthropic.models })];
    expect(candidateAgentsForModel(suspended, 'anthropic', 'claude-opus-5')).toEqual([]);
  });

  it('停用 / retired 条目:草稿口径剔除,会话口径(scope session)保留', () => {
    const providersWithDead = [
      view({
        id: 'anthropic',
        models: {
          'claude-code': [m('claude-opus-5', { disabled: true })],
          codex: [m('claude-opus-5', { status: 'retired' })],
          pi: [m('claude-opus-5')],
        },
      }),
    ];
    expect(candidateAgentsForModel(providersWithDead, 'anthropic', 'claude-opus-5')).toEqual(['pi']);
    expect(
      candidateAgentsForModel(providersWithDead, 'anthropic', 'claude-opus-5', {
        scope: 'session',
      }),
    ).toEqual(['claude-code', 'codex', 'pi']);
  });

  it('providerId 缺席 = 跟随默认路由:任一来源可服务即算候选', () => {
    expect(candidateAgentsForModel(providers, null, 'gpt-5.5')).toEqual(['claude-code', 'codex']);
    expect(candidateAgentsForModel(providers, null, 'gpt-5.6-luna')).toEqual([
      'claude-code',
      'codex',
      'pi',
    ]);
  });

  it('agents 选项收窄参与推导的引擎', () => {
    expect(
      candidateAgentsForModel(providers, 'anthropic', 'claude-opus-5', {
        agents: ['claude-code', 'pi'],
      }),
    ).toEqual(['claude-code', 'pi']);
  });

  it('非聊天条目(能力模型)不进候选', () => {
    const gatewayNoise = [
      view({
        id: 'xd',
        authStrategy: 'gateway-key',
        models: { 'claude-code': [m('gpt-image-2', { mode: 'image_generation' })] },
      }),
    ];
    expect(candidateAgentsForModel(gatewayNoise, 'xd', 'gpt-image-2')).toEqual([]);
  });
});

describe('nativeAgentForProviderModel(原生底座)', () => {
  it('内置 root 表只标确有主场的:anthropic → cc,openai → codex', () => {
    expect(nativeAgentForProviderModel(anthropic, 'claude-opus-5')).toBe('claude-code');
    expect(nativeAgentForProviderModel(openai, 'gpt-5.6-luna')).toBe('codex');
  });

  it('xai 多 root 全能 → null(无主场,任何视图不降级 —— Chris 2026-08-13 裁决)', () => {
    expect(nativeAgentForProviderModel(xai, 'grok-4.5')).toBeNull();
    expect(nativeAgentForProviderModel(xai, 'xai/grok-4.5')).toBeNull();
  });

  it('原生底座不与候选求交:Claude 模型只在 codex 下可选时 native 仍是 cc', () => {
    const codexOnlyClaude = view({ id: 'anthropic', models: { codex: [m('claude-opus-5')] } });
    expect(nativeAgentForProviderModel(codexOnlyClaude, 'claude-opus-5')).toBe('claude-code');
    expect(recommendedAgentForModel([codexOnlyClaude], 'anthropic', 'claude-opus-5')).toBe('codex');
  });

  it('网关按条目判家族主场:codex/ 折扣与 gpt-* → codex,claude-* → cc,判不出 → null', () => {
    expect(nativeAgentForProviderModel(xd, 'codex/gpt-5.5')).toBe('codex');
    expect(nativeAgentForProviderModel(xd, 'gpt-5.5')).toBe('codex');
    expect(nativeAgentForProviderModel(xd, 'claude-opus-5')).toBe('claude-code');
    expect(nativeAgentForProviderModel(xd, 'x-ai/grok-4.6')).toBeNull();
    expect(nativeAgentForProviderModel(xd, 'deepseek/deepseek-v4-pro')).toBeNull();
  });

  it('家族与前缀矛盾时(codex/ 前缀 + group:anthropic)按目录 group 判:落 claude-code', () => {
    const conflicted = view({
      id: 'xd',
      models: { 'claude-code': [m('codex/weird-claude', { group: 'anthropic' })] },
    });
    expect(nativeAgentForProviderModel(conflicted, 'codex/weird-claude')).toBe('claude-code');
    const noGroup = view({
      id: 'xd',
      models: { 'claude-code': [m('codex/weird-claude')] },
    });
    expect(nativeAgentForProviderModel(noGroup, 'codex/weird-claude')).toBe('codex');
    const unknownGroup = view({
      id: 'xd',
      models: { 'claude-code': [m('codex/weird-claude', { group: 'custom:whatever' })] },
    });
    expect(nativeAgentForProviderModel(unknownGroup, 'codex/weird-claude')).toBe('codex');
    const builtinRoot = view({
      id: 'anthropic',
      models: { 'claude-code': [m('codex/weird-claude', { group: 'gpt' })] },
    });
    expect(nativeAgentForProviderModel(builtinRoot, 'codex/weird-claude')).toBe('claude-code');
  });

  it('device-link 投影(routing 无 authStrategy)与本地同结果:判定链不依赖 authStrategy', () => {
    const projected = view({
      id: 'xd',
      models: {
        'claude-code': [m('codex/gpt-5.5')],
        codex: [m('codex/gpt-5.5', { supportsFastMode: true })],
      },
    });
    expect(projected.routing['claude-code']?.authStrategy).not.toBe('gateway-key');
    expect(nativeAgentForProviderModel(projected, 'codex/gpt-5.5')).toBe('codex');
    expect(recommendedAgentForModel([projected], 'xd', 'codex/gpt-5.5')).toBe('codex');
    const projectedPlain = view({
      id: 'xd',
      models: { 'claude-code': [m('gpt-5.5-nonbudget', { group: 'gpt' })] },
    });
    expect(nativeAgentForProviderModel(projectedPlain, 'gpt-5.5-nonbudget')).toBe('codex');
    expect(nativeAgentForProviderModel(xd, 'gpt-5.5')).toBe('codex');
  });

  it('用户自定义供应商没有 root 概念 → null(无主场,不降级)', () => {
    const byom = view({
      id: 'byom',
      source: 'user',
      authStrategy: 'api-key-header',
      models: { codex: [m('my-model', { group: 'custom:byom' })] },
    });
    expect(nativeAgentForProviderModel(byom, 'my-model')).toBeNull();
  });
});

describe('recommendedAgentForModel', () => {
  const providers = [anthropic, openai, xai, xd];

  it('单候选即推荐(含 pi 唯一候选)', () => {
    expect(recommendedAgentForModel(providers, 'xd', 'codex-only-model')).toBe('codex');
    const piOnly = [
      view({
        id: 'byom',
        source: 'user',
        authStrategy: 'api-key-header',
        models: { pi: [m('local-llama', { group: 'custom:byom' })] },
      }),
    ];
    expect(recommendedAgentForModel(piOnly, 'byom', 'local-llama')).toBe('pi');
  });

  it('anthropic 系 → claude-code(codex/pi 上的是 bridge 投影)', () => {
    expect(recommendedAgentForModel(providers, 'anthropic', 'claude-opus-5')).toBe('claude-code');
  });

  it('openai 系 → codex;合并行下 bridge id 与 root id 同答案', () => {
    expect(recommendedAgentForModel(providers, 'openai', 'gpt-5.6-luna')).toBe('codex');
    expect(recommendedAgentForModel(providers, 'openai', 'chatgpt/gpt-5.6-luna')).toBe('codex');
  });

  it('只有 bridge 壳、root 引擎缺席时回落 cc(不做假按钮,也不落 pi)', () => {
    const bridgeOnly = [
      view({
        id: 'openai',
        models: {
          'claude-code': [m('chatgpt/gpt-legacy')],
          pi: [m('chatgpt/gpt-legacy')],
        },
        routingOverride: {
          'claude-code': { modelPrefixes: ['chatgpt/'] },
          pi: { modelPrefixes: ['chatgpt/'] },
        },
      }),
    ];
    expect(recommendedAgentForModel(bridgeOnly, 'openai', 'gpt-legacy')).toBe('claude-code');
  });

  it('xai 未声明原生协议和专属底座时默认 Pi', () => {
    expect(recommendedAgentForModel(providers, 'xai', 'grok-4.5')).toBe('pi');
    expect(recommendedAgentForModel(providers, 'xai', 'xai/grok-4.5')).toBe('pi');
  });

  it.each(['xai', 'xd', 'custom-gateway'])('Grok Responses on %s recommends Pi without changing other candidates', (id) => {
    const grok = view({ id, models: {
      codex: [m('x-ai/grok-future', { group: 'grok', nativeApi: 'openai-responses', api: 'openai-responses' })],
      pi: [m('x-ai/grok-future', { group: 'grok', nativeApi: 'openai-responses', piApi: 'openai-responses' })],
    } });
    expect(pickRecommendedAgent(grok, 'x-ai/grok-future', ['codex', 'pi'])).toBe('pi');
    expect(pickRecommendedAgent(grok, 'x-ai/grok-future', ['codex'])).toBe('codex');
    expect(nativeAgentForProviderModel(grok, 'x-ai/grok-future')).toBeNull();
    expect(candidateAgentsForModel([grok], id, 'x-ai/grok-future')).toEqual(['codex', 'pi']);
  });

  it('xd 网关:按家族推荐 —— gpt 系(含 codex/ 折扣)→ codex,claude 系 → claude-code', () => {
    expect(recommendedAgentForModel(providers, 'xd', 'codex/gpt-5.5')).toBe('codex');
    expect(recommendedAgentForModel(providers, 'xd', 'gpt-5.5')).toBe('codex');
    expect(recommendedAgentForModel(providers, 'xd', 'claude-opus-5')).toBe('claude-code');
  });

  it('xd 网关:服务端显式 group=gpt-budget 也算折扣路由(数据优先,同 isBudgetModel)', () => {
    const gateway = [
      view({
        id: 'xd',
        authStrategy: 'gateway-key',
        models: {
          'claude-code': [m('xd-cheap-gpt', { group: 'gpt-budget' })],
          codex: [m('xd-cheap-gpt', { group: 'gpt-budget' })],
        },
      }),
    ];
    expect(recommendedAgentForModel(gateway, 'xd', 'xd-cheap-gpt')).toBe('codex');
  });

  it('网关判定按 authStrategy=gateway-key 的数据形态,不是 id 白名单', () => {
    const otherGateway = [
      view({
        id: 'some-other-gateway',
        authStrategy: 'gateway-key',
        models: {
          'claude-code': [m('codex/gpt-5.5')],
          codex: [m('codex/gpt-5.5')],
        },
      }),
    ];
    expect(recommendedAgentForModel(otherGateway, 'some-other-gateway', 'codex/gpt-5.5')).toBe(
      'codex',
    );
  });

  it('user provider:缺少推荐依据时默认 Pi，仍受可用 runtime 限制', () => {
    const byom = (agents: AgentKind[]): ProviderView[] => [
      view({
        id: 'byom',
        source: 'user',
        authStrategy: 'api-key-header',
        models: Object.fromEntries(
          agents.map((agent) => [agent, [m('my-model', { group: 'custom:byom' })]]),
        ) as Partial<Record<AgentKind, CatalogModel[]>>,
      }),
    ];
    expect(recommendedAgentForModel(byom(['claude-code', 'codex', 'pi']), 'byom', 'my-model')).toBe(
      'pi',
    );
    expect(recommendedAgentForModel(byom(['codex', 'pi']), 'byom', 'my-model')).toBe('pi');
    expect(recommendedAgentForModel(byom(['claude-code', 'codex']), 'byom', 'my-model')).toBe(
      'claude-code',
    );
    expect(recommendedAgentForModel(byom(['pi']), 'byom', 'my-model')).toBe('pi');
  });

  it.each([
    ['openai-responses', 'codex'],
    ['anthropic-messages', 'claude-code'],
  ] as const)('本地模型声明 %s 时保留 %s 推荐', (nativeApi, expected) => {
    const local = view({
      id: 'cindy-local-ollama',
      source: 'user',
      models: {
        'claude-code': [m('local-model', { nativeApi })],
        codex: [m('local-model', { nativeApi })],
        pi: [m('local-model', { nativeApi, piApi: nativeApi })],
      },
    });
    expect(recommendedAgentForModel([local], local.id, 'local-model')).toBe(expected);
  });

  it('未配置推荐依据的模型默认 Pi', () => {
    const codexAndPi = [
      view({
        id: 'unknown-vendor',
        models: { codex: [m('vendor-x')], pi: [m('vendor-x')] },
      }),
    ];
    expect(recommendedAgentForModel(codexAndPi, 'unknown-vendor', 'vendor-x')).toBe('pi');
  });

  it('无候选时返回 null,不编一个不可路由的推荐', () => {
    expect(recommendedAgentForModel(providers, 'xd', 'not-in-gateway')).toBeNull();
    expect(recommendedAgentForModel(providers, 'nonexistent-provider', 'gpt-5.5')).toBeNull();
  });

  it('pickRecommendedAgent 在空候选集上返回 null', () => {
    expect(pickRecommendedAgent(anthropic, 'claude-opus-5', [])).toBeNull();
  });
});

describe('resolveAgentCapability', () => {
  const providers = [anthropic, openai, xai, xd];

  it('按 (provider, agent, model) 三元组取能力,带该引擎的 wire id', () => {
    expect(resolveAgentCapability(providers, 'anthropic', 'claude-opus-5', 'claude-code')).toEqual({
      agent: 'claude-code',
      wireModelId: 'claude-opus-5',
      protocolMode: 'matching',
      nativeApi: 'anthropic-messages',
      outboundApi: 'anthropic-messages',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      defaultEffortSource: 'catalog',
      supportsFastMode: true,
      supportsUltrafastMode: false,
      contextWindow: 200_000,
      contextWindowVerified: false,
    });
    expect(
      resolveAgentCapability(providers, 'anthropic', 'claude-opus-5', 'codex')?.supportsFastMode,
    ).toBe(false);
  });

  it('归一化 id 查 bridge 引擎时回带 bridge wire id', () => {
    const cap = resolveAgentCapability(providers, 'openai', 'gpt-5.6-luna', 'claude-code');
    expect(cap?.wireModelId).toBe('chatgpt/gpt-5.6-luna');
    expect(cap?.supportsFastMode).toBe(false);
    expect(resolveAgentCapability(providers, 'openai', 'gpt-5.6-luna', 'codex')?.wireModelId).toBe(
      'gpt-5.6-luna',
    );
  });

  it('同名模型多来源:能力先解析来源再查,两家各是各的', () => {
    expect(
      resolveAgentCapability(providers, 'anthropic', 'claude-opus-5', 'claude-code')?.contextWindow,
    ).toBe(200_000);
    expect(
      resolveAgentCapability(providers, 'xd', 'claude-opus-5', 'claude-code')?.contextWindow,
    ).toBe(1_000_000);
    expect(
      resolveAgentCapability(providers, 'xd', 'claude-opus-5', 'claude-code')?.contextWindowVerified,
    ).toBe(true);
  });

  it('默认档缺省时优先高，不支持时回落到中', () => {
    const p = view({
      id: 'xd',
      authStrategy: 'gateway-key',
      models: {
        'claude-code': [
          m('no-default', { defaultEffort: null }),
          m('no-medium', { efforts: ['low', 'high'], defaultEffort: null }),
          m('not-adjustable', { efforts: [], defaultEffort: null }),
          m('bad-default', { efforts: ['low', 'medium'], defaultEffort: 'ultra' }),
        ],
      },
    });
    const cap = (id: string) => resolveAgentCapability([p], 'xd', id, 'claude-code');
    expect(cap('no-default')?.defaultEffort).toBe('high');
    expect(cap('no-default')?.defaultEffortSource).toBe('fallback-high');
    expect(cap('no-medium')?.defaultEffort).toBe('high');
    expect(cap('no-medium')?.defaultEffortSource).toBe('fallback-high');
    expect(cap('not-adjustable')?.defaultEffort).toBeNull();
    expect(cap('bad-default')?.defaultEffort).toBe('medium');
    expect(cap('bad-default')?.defaultEffortSource).toBe('fallback-medium');
  });

  it('目录声明了合法默认档时原样保留,不被 medium 顶掉', () => {
    expect(
      resolveAgentCapability(providers, 'anthropic', 'claude-opus-5', 'claude-code')?.defaultEffort,
    ).toBe('high');
  });

  it('取不到条目 / 供应商时返回 null', () => {
    expect(resolveAgentCapability(providers, 'anthropic', 'gpt-5.5', 'codex')).toBeNull();
    expect(resolveAgentCapability(providers, 'nope', 'gpt-5.5', 'codex')).toBeNull();
  });

  it('efforts 防御性规范升序:任何来源的降序/乱序数组经统一选择路径吐升序(Grok 4.5 反轴回归)', () => {
    const p = view({
      id: 'xd',
      authStrategy: 'gateway-key',
      models: {
        'claude-code': [
          m('desc-order', { efforts: ['high', 'medium', 'low'], defaultEffort: 'high' }),
          m('shuffled', { efforts: ['xhigh', 'low', 'high'], defaultEffort: null }),
        ],
      },
    });
    const cap = (id: string) => resolveAgentCapability([p], 'xd', id, 'claude-code');
    expect(cap('desc-order')?.efforts).toEqual(['low', 'medium', 'high']);
    expect(cap('desc-order')?.defaultEffort).toBe('high');
    expect(cap('desc-order')?.defaultEffortSource).toBe('catalog');
    expect(cap('shuffled')?.efforts).toEqual(['low', 'high', 'xhigh']);
    expect(cap('shuffled')?.defaultEffort).toBe('high');
    expect(cap('shuffled')?.defaultEffortSource).toBe('fallback-high');
  });
});

describe('unifiedModelEntries', () => {
  const providers = [anthropic, openai, xai, xd];

  it('单供应商目录扩大时，候选与能力解析的型号读取次数接近线性增长', () => {
    function readsFor(size: number) {
      let reads = 0;
      const models = Array.from({ length: size }, (_, i) => {
        const id = `vendor/model-${i}`;
        return {
          ...m(id, { mode: 'chat' }),
          get id() {
            reads++;
            return id;
          },
        };
      });
      const provider = view({ id: 'openrouter', source: 'user', models: { pi: models } });
      const entries = unifiedModelEntries({ providers: [provider], scope: 'session' });
      expect(entries).toHaveLength(size);
      expect(entries.at(-1)?.capabilities.pi?.wireModelId).toBe(`vendor/model-${size - 1}`);
      return reads;
    }

    expect(readsFor(450)).toBeLessThan(readsFor(100) * 6);
  });

  it('同一引擎的重复型号仍以首条为准，下一次打开重新读取目录', () => {
    const models = [m('shared', { mode: 'chat', name: 'First' }), m('shared', { mode: 'chat', name: 'Second' })];
    const provider = view({ id: 'openrouter', source: 'user', models: { pi: models } });
    const open = () => unifiedModelEntries({ providers: [provider] });
    expect(open().map(row => row.displayName)).toEqual(['First']);
    models[0] = m('shared', { mode: 'chat', disabled: true });
    expect(open()).toEqual([]);
    models.shift();
    expect(open().map(row => row.displayName)).toEqual(['Second']);
  });

  it('bridge 壳与 root 条目合并成一行(Chris 实测的双行 bug)', () => {
    const entries = unifiedModelEntries({ providers: [openai], isVisible: alwaysVisible });
    expect(entries).toHaveLength(1);
    const row = entries[0];
    expect(row.modelId).toBe('gpt-5.6-luna');
    expect(row.candidates).toEqual(['claude-code', 'codex', 'pi']);
    expect(row.recommended).toBe('codex');
    expect(row.nativeAgent).toBe('codex');
    expect(row.capabilities.codex?.wireModelId).toBe('gpt-5.6-luna');
    expect(row.capabilities['claude-code']?.wireModelId).toBe('chatgpt/gpt-5.6-luna');
    expect(row.capabilities.pi?.wireModelId).toBe('chatgpt/gpt-5.6-luna');
    expect(row.displayName).toBe('GPT-5.6-Luna');
  });

  it('行能力的 efforts 同样规范升序(user provider 降序数组 —— capabilityOf 的第二个入口)', () => {
    const byom = view({
      id: 'custom:mine',
      source: 'user',
      models: { codex: [m('my-model', { efforts: ['high', 'low'], defaultEffort: 'low' })] },
    });
    const entries = unifiedModelEntries({ providers: [byom], isVisible: alwaysVisible });
    const row = entries.find((entry) => entry.modelId === 'my-model');
    expect(row?.capabilities.codex?.efforts).toEqual(['low', 'high']);
    expect(row?.capabilities.codex?.defaultEffort).toBe('low');
  });

  it('forwards effortsUnknown onto UnifiedAgentCapability while omitting it when undefined', () => {
    const byom = view({
      id: 'custom:mine',
      source: 'user',
      models: {
        'claude-code': [
          m('alias-unknown', { efforts: [], defaultEffort: null, effortsUnknown: true }),
          m('alias-explicit-none', { efforts: [], defaultEffort: null, effortsUnknown: false }),
          m('alias-omitted', { efforts: [], defaultEffort: null }),
        ],
      },
    });
    const entries = unifiedModelEntries({ providers: [byom], isVisible: alwaysVisible });
    expect(entries.find((e) => e.modelId === 'alias-unknown')?.capabilities['claude-code']?.effortsUnknown).toBe(true);
    expect(entries.find((e) => e.modelId === 'alias-explicit-none')?.capabilities['claude-code']?.effortsUnknown).toBe(false);
    expect(entries.find((e) => e.modelId === 'alias-omitted')?.capabilities['claude-code']).not.toHaveProperty('effortsUnknown');
  });

  it('每个候选都有 wire id,且 wire id 必在该引擎目录里真实存在', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.candidates.length).toBeGreaterThan(0);
      expect(entry.candidates).toContain(entry.recommended);
      expect(Object.keys(entry.capabilities).sort()).toEqual([...entry.candidates].sort());
      const provider = providers.find((p) => p.id === entry.providerId);
      for (const agent of entry.candidates) {
        const wireId = entry.capabilities[agent]?.wireModelId;
        expect(provider?.models[agent]?.some((mm) => mm.id === wireId)).toBe(true);
      }
    }
  });

  it('xai 前缀在三个引擎下 id 相同,合并后仍是一行', () => {
    const entries = unifiedModelEntries({ providers: [xai], isVisible: alwaysVisible });
    expect(entries).toHaveLength(1);
    expect(entries[0].modelId).toBe('grok-4.5');
    expect(entries[0].candidates).toEqual(['claude-code', 'codex', 'pi']);
    for (const agent of entries[0].candidates) {
      expect(entries[0].capabilities[agent]?.wireModelId).toBe('xai/grok-4.5');
    }
  });

  it('`[1m]` 变体是独立行,不与基础 id 合并', () => {
    const withLongCtx = [
      view({
        id: 'anthropic',
        models: {
          'claude-code': [
            m('claude-opus-5', { contextWindow: 200_000 }),
            m('claude-opus-5[1m]', { contextWindow: 1_000_000 }),
          ],
        },
      }),
    ];
    const entries = unifiedModelEntries({ providers: withLongCtx, isVisible: alwaysVisible });
    expect(entries.map((e) => e.modelId)).toEqual(['claude-opus-5', 'claude-opus-5[1m]']);
    expect(entries[1].capabilities['claude-code']?.contextWindow).toBe(1_000_000);
    expect(entries[1].capabilities['claude-code']?.wireModelId).toBe('claude-opus-5[1m]');
  });

  it('`codex/` 折扣行与全价行不合并', () => {
    const entries = unifiedModelEntries({ providers: [xd], isVisible: alwaysVisible });
    expect(find(entries, 'xd', 'gpt-5.5')?.recommended).toBe('codex');
    expect(find(entries, 'xd', 'codex/gpt-5.5')?.recommended).toBe('codex');
    expect(find(entries, 'xd', 'gpt-5.5')).not.toBe(find(entries, 'xd', 'codex/gpt-5.5'));
  });

  it('同名模型多来源:各来源各出一行,不去重', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    const rows = entries.filter((e) => e.modelId === 'claude-opus-5');
    expect(rows.map((e) => e.providerId)).toEqual(['anthropic', 'xd']);
    expect(find(entries, 'xd', 'claude-opus-5')?.capabilities['claude-code']?.contextWindow).toBe(
      1_000_000,
    );
  });

  it('user provider:custom 分组模型不被能力启发式误杀,nativeAgent 无主场', () => {
    const byom = view({
      id: 'byom',
      source: 'user',
      authStrategy: 'api-key-header',
      models: {
        codex: [m('flux-image-x', { group: 'custom:byom' })],
        pi: [m('flux-image-x', { group: 'custom:byom' })],
      },
    });
    const entries = unifiedModelEntries({ providers: [byom], isVisible: alwaysVisible });
    expect(entries).toHaveLength(1);
    expect(entries[0].candidates).toEqual(['codex', 'pi']);
    expect(entries[0].recommended).toBe('pi');
    expect(entries[0].nativeAgent).toBeNull();
  });

  it('XD 独占存在性:网关没有的模型不会被补出来', () => {
    const entries = unifiedModelEntries({ providers: [xd], isVisible: alwaysVisible });
    expect(entries.some((e) => e.modelId === 'not-in-gateway')).toBe(false);
    expect(find(entries, 'xd', 'xd-only-model')?.candidates).toEqual(['claude-code', 'pi']);
    expect(find(entries, 'xd', 'codex-only-model')?.recommended).toBe('codex');
  });

  it('可见性谓词带 agent 维度:同 id 在 codex 下被隐藏只砍掉该候选', () => {
    const entries = unifiedModelEntries({
      providers: [anthropic],
      isVisible: (_providerId, _model, agent) => agent !== 'codex',
    });
    const row = find(entries, 'anthropic', 'claude-opus-5');
    expect(row?.candidates).toEqual(['claude-code', 'pi']);
    expect(row?.capabilities.codex).toBeUndefined();
  });

  it('隐藏 bridge 壳后合并行只剩 root 引擎,仍是一行', () => {
    const entries = unifiedModelEntries({
      providers: [openai],
      isVisible: (_providerId, model) => !model.id.startsWith('chatgpt/'),
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].candidates).toEqual(['codex']);
    expect(entries[0].capabilities.codex?.wireModelId).toBe('gpt-5.6-luna');
  });

  it('可见性把所有引擎都隐掉时整行消失', () => {
    expect(unifiedModelEntries({ providers: [anthropic], isVisible: () => false })).toEqual([]);
  });

  it('未连接的供应商不进联合列表(推荐必须可路由)', () => {
    const offline = view({ id: 'anthropic', connected: false, models: anthropic.models });
    expect(unifiedModelEntries({ providers: [offline], isVisible: alwaysVisible })).toEqual([]);
  });

  it('停用 / retired 条目不进新路由清单(keepSelected 豁免由调用层负责)', () => {
    const mixed = view({
      id: 'anthropic',
      models: {
        'claude-code': [
          m('claude-opus-5'),
          m('claude-sonnet-5', { disabled: true }),
          m('claude-haiku-5', { status: 'retired' }),
        ],
      },
    });
    const entries = unifiedModelEntries({ providers: [mixed], isVisible: alwaysVisible });
    expect(entries.map((e) => e.modelId)).toEqual(['claude-opus-5']);
  });

  it('excludeProvider / excludeModel 按引擎注入(SSH 远程口径)', () => {
    const byProvider = unifiedModelEntries({
      providers,
      isVisible: alwaysVisible,
      excludeProvider: (provider, agent) => provider.id === 'openai' && agent === 'codex',
    });
    expect(find(byProvider, 'openai', 'gpt-5.6-luna')?.candidates).toEqual(['claude-code', 'pi']);
    expect(find(byProvider, 'openai', 'gpt-5.6-luna')?.recommended).toBe('claude-code');

    const byModel = unifiedModelEntries({
      providers,
      isVisible: alwaysVisible,
      excludeModel: (model) => model.id.startsWith('chatgpt/'),
    });
    expect(find(byModel, 'openai', 'gpt-5.6-luna')?.candidates).toEqual(['codex']);
  });

  it('agents 选项收窄参与联合的引擎', () => {
    const entries = unifiedModelEntries({
      providers: [anthropic],
      agents: ['claude-code'],
      isVisible: alwaysVisible,
    });
    expect(entries[0].candidates).toEqual(['claude-code']);
    expect(entries[0].recommended).toBe('claude-code');
  });

  it('顺序契约:引擎按 cc → codex → pi 首见定位,引擎内按供应商 rail 序 + 目录序', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    expect(entries.map((e) => `${e.providerId}:${e.modelId}`)).toEqual([
      'anthropic:claude-opus-5',
      'openai:gpt-5.6-luna',
      'xai:grok-4.5',
      'xd:claude-opus-5',
      'xd:gpt-5.5',
      'xd:xd-only-model',
      'xd:codex/gpt-5.5',
      'xd:codex-only-model',
    ]);
  });

  it('[1m] 变体不借基础条目蹭候选引擎(智谱形状)', () => {
    expect(candidateAgentsForModel([zhipu], 'zhipu', 'glm-5.2[1m]')).toEqual(['claude-code']);
    expect(candidateAgentsForModel([zhipu], 'zhipu', 'glm-5.2')).toEqual(['claude-code', 'codex']);
    expect(resolveWireModelId(zhipu, 'glm-5.2[1m]', 'codex')).toBeNull();
    expect(resolveWireModelId(zhipu, 'glm-5.2[1m]', 'claude-code')).toBe('glm-5.2[1m]');

    const entries = unifiedModelEntries({ providers: [zhipu], isVisible: alwaysVisible });
    expect(find(entries, 'zhipu', 'glm-5.2[1m]')?.candidates).toEqual(['claude-code']);
    expect(find(entries, 'zhipu', 'glm-5.2[1m]')?.capabilities.codex).toBeUndefined();
    expect(find(entries, 'zhipu', 'glm-5.2')?.candidates).toEqual(['claude-code', 'codex']);
  });

  it('付费模型仅在显式展示模式下进入联合列表，并保留锁定状态', () => {
    const gated = view({
      id: 'xd',
      models: {
        'claude-code': [
          m('free-model', { availability: 'available' }),
          m('paid-model', { availability: 'requires_payment' }),
        ],
      },
    });

    expect(
      unifiedModelEntries({ providers: [gated], isVisible: alwaysVisible }).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['free-model']);

    const visible = unifiedModelEntries({
      providers: [gated],
      isVisible: alwaysVisible,
      includePaymentRequired: true,
    });
    expect(visible.map((entry) => entry.modelId)).toEqual(['free-model', 'paid-model']);
    expect(find(visible, 'xd', 'paid-model')?.availability).toBe('requires_payment');
  });

  it('选中行豁免(keepModel):停用 / retired 的选中条目仍成行,并带上候选与能力', () => {
    const mixed = view({
      id: 'anthropic',
      models: {
        'claude-code': [
          m('claude-opus-5'),
          m('claude-sonnet-5', { disabled: true }),
          m('claude-haiku-5', { status: 'retired' }),
        ],
        codex: [m('claude-haiku-5', { status: 'retired' })],
      },
    });
    expect(
      unifiedModelEntries({ providers: [mixed], isVisible: alwaysVisible }).map((e) => e.modelId),
    ).toEqual(['claude-opus-5']);

    const withDisabled = unifiedModelEntries({
      providers: [mixed],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-sonnet-5', agent: 'claude-code' },
    });
    const disabledRow = find(withDisabled, 'anthropic', 'claude-sonnet-5');
    expect(disabledRow?.candidates).toEqual(['claude-code']);
    expect(disabledRow?.capabilities['claude-code']?.wireModelId).toBe('claude-sonnet-5');

    const withRetired = unifiedModelEntries({
      providers: [mixed],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: null, modelId: 'claude-haiku-5', agent: 'claude-code' },
    });
    expect(find(withRetired, 'anthropic', 'claude-haiku-5')?.candidates).toEqual(['claude-code']);
    expect(find(withRetired, 'anthropic', 'claude-haiku-5')?.capabilities.codex).toBeUndefined();
    expect(withRetired.some((e) => e.modelId === 'claude-sonnet-5')).toBe(false);
  });

  it('选中行豁免:kept agent 之外的引擎照常受来源校验(reviewer 场景)', () => {
    const retiredEverywhere = view({
      id: 'anthropic',
      models: {
        'claude-code': [m('claude-opus-5'), m('claude-haiku-5', { status: 'retired' })],
        codex: [m('claude-haiku-5', { status: 'retired' })],
        pi: [m('claude-haiku-5', { status: 'retired' })],
      },
    });
    const entries = unifiedModelEntries({
      providers: [retiredEverywhere],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-haiku-5', agent: 'codex' },
    });
    const row = find(entries, 'anthropic', 'claude-haiku-5');
    expect(row?.candidates).toEqual(['codex']);
    expect(row?.recommended).toBe('codex');
    expect(Object.keys(row?.capabilities ?? {})).toEqual(['codex']);
  });

  it('kept 判定绑定枚举引擎:其它引擎撞名 wire id 不把行标成 kept(2026-08-17 review)', () => {
    const collision = view({
      id: 'xd',
      models: {
        'claude-code': [m('chatgpt/gpt-x')],
        codex: [m('gpt-x')],
      },
    });
    const entries = unifiedModelEntries({
      providers: [collision],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: null, modelId: 'gpt-x', agent: 'claude-code' },
    });
    const row = find(entries, 'xd', 'gpt-x');
    expect(row?.candidates).toEqual(['claude-code', 'codex']);
    expect(row?.capabilities['claude-code']?.wireModelId).toBe('chatgpt/gpt-x');
    expect(row?.capabilities.codex?.wireModelId).toBe('gpt-x');
  });

  it('选中行豁免:其它引擎的副本本身可正常路由时,仍是合法候选(反向用例)', () => {
    const healthyElsewhere = view({
      id: 'anthropic',
      models: {
        'claude-code': [m('claude-haiku-5')],
        codex: [m('claude-haiku-5', { status: 'retired' })],
        pi: [m('claude-haiku-5')],
      },
    });
    const entries = unifiedModelEntries({
      providers: [healthyElsewhere],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-haiku-5', agent: 'codex' },
    });
    const row = find(entries, 'anthropic', 'claude-haiku-5');
    expect(row?.candidates).toEqual(['claude-code', 'codex', 'pi']);
    expect(row?.capabilities.codex?.wireModelId).toBe('claude-haiku-5');
  });

  it('选中行豁免:整行只剩 kept agent 一格时,行仍在(条目停用 + 隐藏叠加)', () => {
    const hostile = view({
      id: 'anthropic',
      models: {
        'claude-code': [m('claude-opus-5', { disabled: true })],
        codex: [m('claude-opus-5', { status: 'retired' })],
      },
    });
    const entries = unifiedModelEntries({
      providers: [hostile],
      isVisible: () => false,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(entries.map((e) => e.modelId)).toEqual(['claude-opus-5']);
    expect(entries[0].candidates).toEqual(['claude-code']);
  });

  it('选中行豁免覆盖供应商层:kept 供应商停用 / 断开时并回 rail,行保住且只保 kept 那一格', () => {
    const suspended = view({
      id: 'anthropic',
      suspended: true,
      models: {
        'claude-code': [m('claude-opus-5'), m('claude-haiku-5')],
        codex: [m('claude-opus-5')],
      },
    });
    const entries = unifiedModelEntries({
      providers: [suspended],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(entries.map((e) => e.modelId)).toEqual(['claude-opus-5']);
    expect(entries[0].candidates).toEqual(['claude-code']);
    expect(Object.keys(entries[0].capabilities)).toEqual(['claude-code']);

    const offline = view({
      id: 'anthropic',
      connected: false,
      models: { 'claude-code': [m('claude-opus-5'), m('claude-haiku-5')] },
    });
    const offlineEntries = unifiedModelEntries({
      providers: [offline],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(offlineEntries.map((e) => e.modelId)).toEqual(['claude-opus-5']);
    expect(offlineEntries[0].candidates).toEqual(['claude-code']);
  });

  it('供应商层并回按显式来源点名:另一家健康来源同 id 各自成行,互不放大', () => {
    const suspendedA = view({
      id: 'anthropic',
      suspended: true,
      models: { 'claude-code': [m('claude-opus-5')] },
    });
    const healthyB = view({
      id: 'xd',
      models: { 'claude-code': [m('claude-opus-5')] },
    });
    const entries = unifiedModelEntries({
      providers: [suspendedA, healthyB],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(entries.map((e) => e.providerId)).toEqual(['anthropic', 'xd']);
  });

  it('供应商层并回在跟随默认路由(providerId null)时只当无任何健康来源提供该 id 才发生', () => {
    const suspendedA = view({
      id: 'anthropic',
      suspended: true,
      models: { 'claude-code': [m('claude-opus-5')] },
    });
    const healthyB = view({
      id: 'xd',
      models: { 'claude-code': [m('claude-opus-5')] },
    });
    const withHealthy = unifiedModelEntries({
      providers: [suspendedA, healthyB],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: null, modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(withHealthy.map((e) => e.providerId)).toEqual(['xd']);
    const noneHealthy = unifiedModelEntries({
      providers: [suspendedA],
      isVisible: alwaysVisible,
      scope: 'session',
      keepModel: { providerId: null, modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(noneHealthy.map((e) => e.providerId)).toEqual(['anthropic']);
    expect(noneHealthy[0].candidates).toEqual(['claude-code']);
  });

  it('选中行豁免也松开可见性 override(与 deriveModelList.keepSelected 同约定)', () => {
    const entries = unifiedModelEntries({
      providers: [anthropic],
      isVisible: () => false,
      keepModel: { providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'claude-code' },
    });
    expect(entries.map((e) => e.modelId)).toEqual(['claude-opus-5']);
    expect(entries[0].candidates).toEqual(['claude-code']);
  });

  it('展示元数据取推荐引擎那条目录条目', () => {
    const skewed = view({
      id: 'anthropic',
      models: {
        'claude-code': [m('claude-opus-5', { name: 'Opus 5', group: 'anthropic', sortOrder: 3 })],
        codex: [m('claude-opus-5', { name: 'Opus 5 (bridge)', sortOrder: 99 })],
      },
    });
    const entries = unifiedModelEntries({ providers: [skewed], isVisible: alwaysVisible });
    expect(entries[0].recommended).toBe('claude-code');
    expect(entries[0].displayName).toBe('Opus 5');
    expect(entries[0].group).toBe('anthropic');
    expect(entries[0].sortOrder).toBe(3);
  });

  it('模型组 Auto 按服务端给的名称显示，行身份不剥 auto/', () => {
    const named = { name: 'Auto (研发组)', mode: 'chat' as const };
    const gateway = view({ id: 'xd', authStrategy: 'gateway-key', models: { pi: [m('auto/grp_123', named)] } });
    const pool = view({ id: 'org-pool', source: 'organization', models: { pi: [m('auto/grp_456', { ...named, name: 'Auto (销售组)' })] } });
    const entries = unifiedModelEntries({ providers: [gateway, pool], isVisible: alwaysVisible });
    expect(find(entries, 'xd', 'auto/grp_123')?.displayName).toBe('Auto (研发组)');
    expect(find(entries, 'org-pool', 'auto/grp_456')?.displayName).toBe('Auto (销售组)');
    expect(unifiedModelKeyId('auto/grp_123')).toBe('auto/grp_123');
  });
});

describe('sortEntriesForAgent(原生底座优先,无主场不降级)', () => {
  const providers = [anthropic, openai, xai, xd];
  const isGuest = (e: UnifiedModelEntry, agent: AgentKind) =>
    e.nativeAgent !== null && e.nativeAgent !== agent;

  it('codex 视图:Claude 系(主场在 cc)降级垫底,GPT 系与无主场行按入参序在前', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    const sorted = sortEntriesForAgent(entries, 'codex');
    const guests = entries.filter((e) => isGuest(e, 'codex'));
    expect(guests.length).toBeGreaterThan(0);
    expect(sorted.slice(sorted.length - guests.length)).toEqual(guests);
    expect(sorted.slice(0, sorted.length - guests.length).every((e) => !isGuest(e, 'codex'))).toBe(
      true,
    );
    expect(sorted[0].providerId).toBe('openai');
    expect(entries[0].providerId).toBe('anthropic');
  });

  it('claude 视图:GPT 系(主场在 codex)垫底,Claude 系与无主场行在前', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    const sorted = sortEntriesForAgent(entries, 'claude-code');
    expect(sorted[0].modelId).toBe('claude-opus-5');
    const flags = sorted.map((e) => !isGuest(e, 'claude-code'));
    expect(flags.indexOf(false) === -1 || flags.lastIndexOf(true) < flags.indexOf(false)).toBe(true);
  });

  it('无主场行(xai 三栖)在三个引擎视图都不降级(Chris 2026-08-13 裁决)', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    const grok = entries.find((e) => e.providerId === 'xai');
    expect(grok).toBeDefined();
    expect(grok!.nativeAgent).toBeNull();
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const { native } = partitionEntriesByNativeAgent(entries, agent);
      expect(native).toContain(grok!);
    }
  });

  it('组内保持入参顺序(服务端 group/sortOrder 陈列序不被打乱)', () => {
    const entries = unifiedModelEntries({ providers, isVisible: alwaysVisible });
    const { native, compatible } = partitionEntriesByNativeAgent(entries, 'codex');
    const key = (e: UnifiedModelEntry) => `${e.providerId}:${e.modelId}`;
    const order = entries.map(key);
    const nativeOrder = native.map(key);
    const compatOrder = compatible.map(key);
    expect(nativeOrder).toEqual(order.filter((k) => nativeOrder.includes(k)));
    expect(compatOrder).toEqual(order.filter((k) => compatOrder.includes(k)));
  });

  it('排序不做准入过滤:不兼容目标引擎的行由调用方在派生阶段挡', () => {
    const entries = unifiedModelEntries({ providers: [xd], isVisible: alwaysVisible });
    expect(sortEntriesForAgent(entries, 'codex')).toHaveLength(entries.length);
    const codexOnly = unifiedModelEntries({
      providers: [xd],
      agents: ['codex'],
      isVisible: alwaysVisible,
    });
    expect(codexOnly.every((e) => e.candidates.includes('codex'))).toBe(true);
  });
});


it('keeps display pricing attached to the selected provider and engine', () => {
  const quote = { items: [{ label: 'Usage', price: 0.5, unit: 'second', quantity: 1 }] };
  const providers = [
    view({ id: 'xd', models: { codex: [m('same-model', { displayPricing: quote, currency: 'CNY', costDiscount: 0.2 })] } }),
    view({ id: 'openai', models: { codex: [m('same-model')] } }),
  ];
  expect(resolveAgentCapability(providers, 'xd', 'same-model', 'codex')).toMatchObject({
    displayPricing: quote, currency: 'CNY', costDiscount: 0.2,
  });
  expect(resolveAgentCapability(providers, 'openai', 'same-model', 'codex')).not.toHaveProperty('displayPricing');
});

describe('uniqueRenamedSessionModelId', () => {
  it('migrates a saved bare ID only with one replacement in the same provider and engine', () => {
    const provider = { models: { codex: [m('chatgpt/gpt-6-luna')] } } as ProviderView;
    expect(uniqueRenamedSessionModelId(provider, 'gpt-6-luna', 'codex')).toBe('chatgpt/gpt-6-luna');
    expect(uniqueRenamedSessionModelId(provider, 'gpt-6-luna', 'pi')).toBeNull();
    provider.models.codex!.push(m('xai/gpt-6-luna'));
    expect(uniqueRenamedSessionModelId(provider, 'gpt-6-luna', 'codex')).toBeNull();
    provider.models.codex!.push(m('gpt-6-luna'));
    expect(uniqueRenamedSessionModelId(provider, 'gpt-6-luna', 'codex')).toBeNull();
  });

  it('migrates a uniquely channel-prefixed custom provider model ID without guessing ambiguous or generic suffixes', () => {
    const prefixed = {
      id: 'my-relay',
      source: 'user',
      models: { pi: [m('百炼-deepseek-v4.1-flash-1214')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(prefixed, 'deepseek-v4.1-flash-1214', 'pi')).toBe('百炼-deepseek-v4.1-flash-1214');
    expect(uniqueRenamedSessionModelId(prefixed, 'deepseek-v4.1-flash-1214', 'codex')).toBeNull();

    const slashPrefixed = {
      id: 'my-relay',
      source: 'user',
      models: { pi: [m('bailian/deepseek-v4.1-flash-1214')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(slashPrefixed, 'deepseek-v4.1-flash-1214', 'pi')).toBe('bailian/deepseek-v4.1-flash-1214');

    const stripped = {
      id: 'my-relay',
      source: 'user',
      models: { pi: [m('deepseek-v4.1-flash-1214')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(stripped, '百炼-deepseek-v4.1-flash-1214', 'pi')).toBe('deepseek-v4.1-flash-1214');

    const ambiguous = {
      id: 'my-relay',
      source: 'user',
      models: { pi: [m('百炼-deepseek-v4.1-flash-1214'), m('火山-deepseek-v4.1-flash-1214')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(ambiguous, 'deepseek-v4.1-flash-1214', 'pi')).toBeNull();

    const genericSuffix = {
      id: 'my-relay',
      source: 'user',
      models: { pi: [m('gemini-2.5-flash')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(genericSuffix, 'flash', 'pi')).toBeNull();

    const builtin = {
      id: 'xd',
      source: 'builtin',
      models: { pi: [m('百炼-deepseek-v4.1-flash-1214')] },
    } as unknown as ProviderView;
    expect(uniqueRenamedSessionModelId(builtin, 'deepseek-v4.1-flash-1214', 'pi')).toBeNull();
  });
});

describe('admitted aliases in unified rows', () => {
  const aliases = () => view({ id: 'example', source: 'user', models: {
    'claude-code': [m('flash', { selectionAliasKey: 'flash' })],
    codex: [m('flash-old', { selectionAliasKey: 'flash' }), m('flash', { selectionAliasKey: 'flash' })],
  } });
  it('combines display identity but keeps the exact historical wire ID', () => {
    const providers = [aliases()];
    const [row] = unifiedModelEntries({ providers, aliasPreferences: () => ({}),
      keepModel: { providerId: 'example', agent: 'codex', modelId: 'flash-old' } });
    expect(row.modelId).toBe('flash');
    expect(row.capabilities.codex?.wireModelId).toBe('flash-old');
    expect(row.capabilities['claude-code']?.wireModelId).toBe('flash');
    expect(row.aliasEntries).toHaveLength(2);
    expect(unifiedModelEntries({ providers, aliasPreferences: () => ({}) })).toHaveLength(1);
    expect(unifiedModelEntries({ providers, aliasPreferences: () => ({}) })[0].capabilities.codex?.wireModelId).toBe('flash');
  });
  it('requires inspected preferences and preserves conflicts, scope, and missing members', () => {
    const providers = [aliases()];
    expect(unifiedModelEntries({ providers })).toHaveLength(2);
    expect(unifiedModelEntries({ providers, aliasPreferences: (_, __, id) => ({ effort: id === 'flash' ? 'high' : 'low' }) })).toHaveLength(2);
    const rows = unifiedModelEntries({ providers, agents: ['claude-code'], aliasPreferences: () => ({}) });
    expect(rows).toHaveLength(1);
    expect(rows[0].capabilities.codex).toBeUndefined();
  });
  it('resolves old stored IDs to the merged row without a current old-ID task', () => {
    const [row] = unifiedModelEntries({ providers: [aliases()], aliasPreferences: () => ({}) });
    expect(row.capabilities.codex?.wireModelId).toBe('flash');
    expect(resolveStoredModelEntry([row], 'example', 'flash-old')).toBe(row);
    expect(resolveStoredModelEntry([row], 'another-provider', 'flash-old')).toBeUndefined();
    expect(resolveStoredModelEntry([row], 'example', 'unknown')).toBeUndefined();
  });
});
