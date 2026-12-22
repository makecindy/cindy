import { describe, it, expect } from 'vitest';

import type { AgentKind, ProviderView } from '@cindy/model-providers';
import {
  buildProviderSections,
  categorize,
  followedAccountSourceProvider,
  groupOf,
  groupModelsForDisplay,
  isSelectedSourceDisconnected,
  withFollowedAccountSource,
  resolveEffort,
  resolveProviderSwitchEffort,
  resolveSourceSwitch,
  type SwitchModel,
} from '@/components/new-chat/sourceSwitch';
import type { Effort } from '@/lib/userPreferences.types';

const AGENT: AgentKind = 'claude-code';

function provider(id: string, modelIds: string[]): ProviderView {
  return {
    id,
    name: id,
    models: { [AGENT]: modelIds.map((mid) => ({ id: mid })) },
  } as unknown as ProviderView;
}

const models = (...defs: Array<[string, string[]]>): SwitchModel[] =>
  defs.map(([id, efforts]) => ({ id, efforts }));

describe('categorize', () => {
  it('按 id 前缀归类', () => {
    expect(categorize('claude-opus-4-8')).toBe('anthropic');
    expect(categorize('gpt-5.4')).toBe('gpt');
    expect(categorize('codex/gpt-5.4')).toBe('gpt-budget');
    expect(categorize('gemini-3-pro')).toBe('google');
    expect(categorize('moonshotai/kimi-k2')).toBe('ungrouped');
  });
});

describe('groupOf — 数据优先,前缀兜底', () => {
  it('合法 group 字段优先于 id 前缀', () => {
    expect(groupOf({ id: 'gpt-weird', group: 'china' })).toBe('china');
    expect(groupOf({ id: 'codex/gpt-5.5', group: 'gpt-budget' })).toBe('gpt-budget');
  });
  it('无 group / 未知 group → 回退 categorize', () => {
    expect(groupOf({ id: 'claude-opus-4-8' })).toBe('anthropic');
    expect(groupOf({ id: 'gemini-3-flash' })).toBe('google');
    expect(groupOf({ id: 'gpt-5.5', group: 'mistral' })).toBe('gpt');
  });
});

describe('groupModelsForDisplay — sortOrder 升序 + group 分桶 + 桶序按最小 sortOrder', () => {
  it('按 sortOrder 排序并分桶,桶序 = 桶内首个出现序', () => {
    const out = groupModelsForDisplay([
      { id: 'qwen/q', group: 'china', sortOrder: 40 },
      { id: 'gpt-5.5', group: 'gpt', sortOrder: 20 },
      { id: 'codex/gpt-5.5', group: 'gpt-budget', sortOrder: 10 },
      { id: 'claude-opus-4-8', group: 'anthropic', sortOrder: 0 },
      { id: 'gpt-5.4', group: 'gpt', sortOrder: 21 },
    ]);
    expect(out.map((g) => g.category)).toEqual(['anthropic', 'gpt-budget', 'gpt', 'china']);
    expect(out.find((g) => g.category === 'gpt')!.models.map((m) => m.id)).toEqual(['gpt-5.5', 'gpt-5.4']);
  });

  it('缺 sortOrder 的排末尾;group 缺省回退前缀', () => {
    const out = groupModelsForDisplay([
      { id: 'gpt-5.5', sortOrder: 20 },
      { id: 'claude-opus-4-8' },
    ]);
    expect(out.map((g) => g.category)).toEqual(['gpt', 'anthropic']);
  });
});

describe('resolveSourceSwitch', () => {
  const visible = models(
    ['claude-opus-4-8', ['low', 'medium', 'high', 'max']],
    ['claude-sonnet-4-6', ['low', 'medium', 'high']],
    ['claude-haiku-4-5', []],
  );

  it('记忆命中(与当前模型不同):恢复 model + effort', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-opus-4-8', 'claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'claude-sonnet-4-6',
      visibleModels: visible,
      remembered: { model: 'claude-opus-4-8', effort: 'max' },
    });
    expect(r).toEqual({ reconciledModelId: 'claude-opus-4-8', reconciledEffort: 'max' });
  });

  it('记忆命中(与当前模型相同):不动模型,只带回 effort', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-opus-4-8']),
      agent: AGENT,
      currentModelId: 'claude-opus-4-8',
      visibleModels: visible,
      remembered: { model: 'claude-opus-4-8', effort: 'high' },
    });
    expect(r.reconciledModelId).toBeUndefined();
    expect(r.reconciledEffort).toBe('high');
  });

  it('记忆的 effort 已不被目标模型支持:只恢复 model,effort 留空', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'claude-opus-4-8',
      visibleModels: visible,
      remembered: { model: 'claude-sonnet-4-6', effort: 'max' },
    });
    expect(r.reconciledModelId).toBe('claude-sonnet-4-6');
    expect(r.reconciledEffort).toBeUndefined();
  });

  it('无记忆 + 当前模型不被新来源 offer:reconcile 到 CATEGORY_ORDER 首个可用', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-sonnet-4-6', 'claude-opus-4-8']),
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: visible,
      remembered: undefined,
    });
    expect(r.reconciledModelId).toBe('claude-opus-4-8');
    expect(r.reconciledEffort).toBeUndefined();
  });

  it('reconcile 候选按 mode 准入过滤(issue #882 review):mode 非 chat 且 id 落 categorize 兜底组时不被选中', () => {
    const r = resolveSourceSwitch({
      provider: provider('xd', ['some-vendor-neutral-id']),
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: [{ id: 'some-vendor-neutral-id', efforts: [], mode: 'embedding' }],
      remembered: undefined,
    });
    expect(r.reconciledModelId).toBeUndefined();
  });

  it('候选校验目标 provider 自己的那份数据,不是 visibleModels 并集里的同 id 条目(issue #882,2026-07 review:fresh evidence——并集条目可能来自另一个 provider 的聊天分类,和目标 provider 自己的 mode 不一致)', () => {
    const targetProviderWithNonChatCopy = {
      id: 'xd',
      name: 'xd',
      models: { [AGENT]: [{ id: 'shared-id', mode: 'image_generation' }] },
    } as unknown as ProviderView;

    const r = resolveSourceSwitch({
      provider: targetProviderWithNonChatCopy,
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: [{ id: 'shared-id', efforts: ['low', 'high'], mode: 'chat' }],
      remembered: undefined,
    });
    expect(r.reconciledModelId).toBeUndefined();
  });

  it('记忆命中校验目标 provider 自己的那份数据(同上,remembered 分支)', () => {
    const targetProviderWithNonChatCopy = {
      id: 'xd',
      name: 'xd',
      models: { [AGENT]: [{ id: 'shared-id', mode: 'image_generation' }] },
    } as unknown as ProviderView;

    const r = resolveSourceSwitch({
      provider: targetProviderWithNonChatCopy,
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: [{ id: 'shared-id', efforts: ['low', 'high'], mode: 'chat' }],
      remembered: { model: 'shared-id', effort: 'high' },
    });
    expect(r.reconciledModelId).toBeUndefined();
    expect(r.reconciledEffort).toBeUndefined();
  });

  it('无记忆 + 当前模型仍被 offer:全不动', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-opus-4-8', 'claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'claude-opus-4-8',
      visibleModels: visible,
      remembered: undefined,
    });
    expect(r).toEqual({ reconciledModelId: undefined, reconciledEffort: undefined });
  });

  it('记忆 stale(模型不再被该来源 offer):回退到 reconcile', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: visible,
      remembered: { model: 'claude-opus-4-8', effort: 'max' },
    });
    expect(r.reconciledModelId).toBe('claude-sonnet-4-6');
    expect(r.reconciledEffort).toBeUndefined();
  });

  it('记忆模型不在当前 agent 可见列表(visibleModels)中:视为失效', () => {
    const r = resolveSourceSwitch({
      provider: provider('xd', ['gpt-5.4', 'claude-opus-4-8']),
      agent: AGENT,
      currentModelId: 'claude-opus-4-8',
      visibleModels: visible,
      remembered: { model: 'gpt-5.4', effort: 'high' },
    });
    expect(r.reconciledModelId).toBeUndefined();
    expect(r.reconciledEffort).toBeUndefined();
  });

  it('isVisible:reconcile 跳过被用户隐藏的模型,落到下一个可见的', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-opus-4-8', 'claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: visible,
      remembered: undefined,
      isVisible: (id) => id !== 'claude-opus-4-8',
    });
    expect(r.reconciledModelId).toBe('claude-sonnet-4-6');
  });

  it('isVisible:记忆的模型已被隐藏 → 视为失效,回退 reconcile', () => {
    const r = resolveSourceSwitch({
      provider: provider('anthropic', ['claude-opus-4-8', 'claude-sonnet-4-6']),
      agent: AGENT,
      currentModelId: 'gpt-5.4',
      visibleModels: visible,
      remembered: { model: 'claude-opus-4-8', effort: 'max' },
      isVisible: (id) => id !== 'claude-opus-4-8',
    });
    expect(r.reconciledModelId).toBe('claude-sonnet-4-6');
    expect(r.reconciledEffort).toBeUndefined();
  });
});

describe('resolveEffort —— 选中模型后 effort 落档优先级', () => {
  const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

  it('无 effort 档(efforts 为空)→ 始终 low(占位,UI 不显示)', () => {
    expect(
      resolveEffort({ efforts: [], defaultEffort: null, activeEffort: 'high', preferred: 'max' }),
    ).toBe('low');
  });

  it('preferred 最高优先(仍受支持时)', () => {
    expect(
      resolveEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        activeEffort: 'low',
        preferred: 'max',
        providerEffort: 'medium',
        rememberedEffort: 'xhigh',
      }),
    ).toBe('max');
  });

  it('preferred 不受支持 → 跳过,落到 providerEffort((agent,provider,model) 精确记忆)', () => {
    expect(
      resolveEffort({
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        activeEffort: 'low',
        preferred: 'max',
        providerEffort: 'medium',
        rememberedEffort: 'high',
      }),
    ).toBe('medium');
  });

  it('providerEffort > rememberedEffort:同模型跨来源记忆精确恢复', () => {
    expect(
      resolveEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        activeEffort: 'low',
        providerEffort: 'xhigh',
        rememberedEffort: 'medium',
      }),
    ).toBe('xhigh');
  });

  it('无 provider 记忆 → 落到 per-model rememberedEffort', () => {
    expect(
      resolveEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        activeEffort: 'low',
        rememberedEffort: 'medium',
      }),
    ).toBe('medium');
  });

  it('记忆都不受支持 → 沿用当前 activeEffort(仍受支持时)', () => {
    expect(
      resolveEffort({
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        activeEffort: 'medium',
        providerEffort: 'max',
        rememberedEffort: 'xhigh',
      }),
    ).toBe('medium');
  });

  it('全无可用 → 模型默认 defaultEffort', () => {
    expect(
      resolveEffort({
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        activeEffort: 'max',
      }),
    ).toBe('high');
  });

  it('defaultEffort 为 null → 落 efforts 首档(catalog 病态数据防御,现实数据不可达)', () => {
    expect(
      resolveEffort({
        efforts: ['medium', 'high'],
        defaultEffort: null,
        activeEffort: 'max',
      }),
    ).toBe('medium');
  });

  it('自定义供应商首次选中(无任何记忆,activeEffort 来自上个模型且受支持)→ 沿用', () => {
    expect(
      resolveEffort({
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
        activeEffort: 'high',
      }),
    ).toBe('high');
  });
});

describe('resolveProviderSwitchEffort —— 同模型只切来源(严格 per-供应商,不沿用 activeEffort)', () => {
  const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

  it('preferred 最高优先(仍受支持时)', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        providerEffort: 'medium',
        preferred: 'max',
        fallbackEffort: 'low',
      }),
    ).toBe('max');
  });

  it('新来源有该模型记忆 → 恢复 providerEffort', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        providerEffort: 'xhigh',
        fallbackEffort: 'low',
      }),
    ).toBe('xhigh');
  });

  it('【bug 回归】新来源无记忆 → 落模型默认,绝不沿用 fallback(=当前来源 activeEffort)', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: EFFORTS,
        defaultEffort: 'high',
        providerEffort: undefined,
        fallbackEffort: 'max',
      }),
    ).toBe('high');
  });

  it('providerEffort 不受目标模型支持 → 跳过,落模型默认', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        providerEffort: 'max',
        fallbackEffort: 'low',
      }),
    ).toBe('high');
  });

  it('无记忆、defaultEffort 为 null → efforts 首档(仍不取 fallback)', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: ['medium', 'high'],
        defaultEffort: null,
        fallbackEffort: 'max',
      }),
    ).toBe('medium');
  });

  it('模型无 effort 档(efforts 为空)→ fallbackEffort(占位,UI 不显示 effort)', () => {
    expect(
      resolveProviderSwitchEffort({
        efforts: [],
        defaultEffort: null,
        fallbackEffort: 'high',
      }),
    ).toBe('high');
  });
});

describe('buildProviderSections —— 单栏按供应商分段', () => {
  const m = (id: string, name?: string) => ({
    id,
    name: name ?? id,
    contextWindow: 200_000,
    efforts: ['low', 'high'] as Effort[],
    defaultEffort: 'high' as Effort,
  });
  const prov = (id: string, modelDefs: Array<ReturnType<typeof m>>): ProviderView =>
    ({ id, name: id, models: { [AGENT]: modelDefs } }) as unknown as ProviderView;

  const allVisible = () => true;

  it('按供应商顺序分段,组内保留 catalog 顺序(不二次排序)', () => {
    const sections = buildProviderSections({
      providers: [
        prov('xd', [m('claude-opus-4-8', 'Opus 4.8'), m('gpt-5.5', 'GPT-5.5')]),
        prov('anthropic', [m('claude-opus-4-8', 'Opus 4.8'), m('claude-sonnet-4-6', 'Sonnet 4.6')]),
      ],
      agent: AGENT,
      isVisible: allVisible,
    });
    expect(sections.map((s) => s.provider.id)).toEqual(['xd', 'anthropic']);
    expect(sections[0].models.map((x) => x.id)).toEqual(['claude-opus-4-8', 'gpt-5.5']);
    expect(sections[1].models.map((x) => x.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
  });

  it('同一模型被多个供应商 offer → 各供应商段各出现一次', () => {
    const sections = buildProviderSections({
      providers: [
        prov('xd', [m('claude-opus-4-8')]),
        prov('anthropic', [m('claude-opus-4-8')]),
      ],
      agent: AGENT,
      isVisible: allVisible,
    });
    expect(sections).toHaveLength(2);
    expect(sections[0].models[0].id).toBe('claude-opus-4-8');
    expect(sections[1].models[0].id).toBe('claude-opus-4-8');
  });

  it('isVisible 过滤隐藏模型;但当前选中(供应商,模型)即便隐藏也保留', () => {
    const sections = buildProviderSections({
      providers: [prov('xd', [m('claude-opus-4-8'), m('claude-sonnet-4-6')])],
      agent: AGENT,
      selectedModelId: 'claude-opus-4-8',
      selectedProviderId: 'xd',
      isVisible: () => false,
    });
    expect(sections[0].models.map((x) => x.id)).toEqual(['claude-opus-4-8']);
  });

  it('query 命中 displayName / id(大小写不敏感)', () => {
    const providers = [prov('xd', [m('claude-opus-4-8', 'Opus 4.8'), m('gpt-5.5', 'GPT-5.5')])];
    expect(
      buildProviderSections({ providers, agent: AGENT, isVisible: allVisible, query: 'opus' })[0].models.map(
        (x) => x.id,
      ),
    ).toEqual(['claude-opus-4-8']);
    expect(
      buildProviderSections({ providers, agent: AGENT, isVisible: allVisible, query: 'gpt-5' })[0].models.map(
        (x) => x.id,
      ),
    ).toEqual(['gpt-5.5']);
  });

  it('过滤后空的供应商段被丢弃;单供应商仍返回一个段', () => {
    const sections = buildProviderSections({
      providers: [prov('xd', [m('gpt-5.5')]), prov('anthropic', [m('claude-opus-4-8')])],
      agent: AGENT,
      isVisible: allVisible,
      query: 'gpt',
    });
    expect(sections.map((s) => s.provider.id)).toEqual(['xd']);
  });
});

describe('isSelectedSourceDisconnected — 会话显式来源断连判定', () => {
  const MODEL_ID = 'claude-opus-4-8';
  const view = (id: string, connected: boolean, agents: AgentKind[] = [AGENT]): ProviderView =>
    ({
      id,
      name: id,
      connected,
      agents,
      routing: Object.fromEntries(agents.map((agent) => [agent, {}])),
      models: { [AGENT]: [{ id: MODEL_ID }] },
    }) as unknown as ProviderView;

  it('选中来源仍在已连接栏内 → false', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true), view('anthropic', true)],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'anthropic',
        providersLoading: false,
      }),
    ).toBe(false);
  });

  it('选中来源存在但 connected=false → true(订阅 OAuth 被外部清除的事故场景)', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true), view('anthropic', false)],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'anthropic',
        providersLoading: false,
      }),
    ).toBe(true);
  });

  it('选中来源在 providers 里不存在(自定义供应商被删)→ true', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true)],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'my-custom',
        providersLoading: false,
      }),
    ).toBe(true);
  });

  it('选中来源已连接但不服务当前 agent → true(agents 维度也要匹配)', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('openai', true, ['codex'])],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'openai',
        providersLoading: false,
      }),
    ).toBe(true);
  });

  it('来源已连接且服务当前 agent，但不提供当前模型 → true', () => {
    const provider = {
      ...view('openai', true),
      models: { [AGENT]: [{ id: 'chatgpt/gpt-5.5' }] },
    } as unknown as ProviderView;
    expect(
      isSelectedSourceDisconnected({
        providers: [provider],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'openai',
        providersLoading: false,
      }),
    ).toBe(true);
  });

  it('providersLoading 期间恒 false(避免首帧闪断开态)', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'anthropic',
        providersLoading: true,
      }),
    ).toBe(false);
  });

  it('未显式选来源(null / undefined)或 agent 解析不出 → false', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true)],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: null,
        providersLoading: false,
      }),
    ).toBe(false);
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true)],
        agent: null,
        modelId: MODEL_ID,
        selectedProviderId: 'xd',
        providersLoading: false,
      }),
    ).toBe(false);
  });

  it('选中来源仍连着,但这个模型在它上面已经不是聊天模型 → true(issue #882 第 3 点,2026-07 review)', () => {
    const nonChatView = {
      id: 'xd',
      name: 'xd',
      connected: true,
      agents: [AGENT],
      routing: { [AGENT]: {} },
      models: { [AGENT]: [{ id: MODEL_ID, mode: 'image_generation' }] },
    } as unknown as ProviderView;
    expect(
      isSelectedSourceDisconnected({
        providers: [nonChatView],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'xd',
        providersLoading: false,
      }),
    ).toBe(true);
  });

  it('插件引擎 providerId 不在内置 ProviderView 列表中，但不得误判为已断开', () => {
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true)],
        agent: AGENT,
        modelId: 'gemini-4-neon',
        selectedProviderId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        providersLoading: false,
      }),
    ).toBe(false);
    expect(
      isSelectedSourceDisconnected({
        providers: [view('xd', true)],
        agent: AGENT,
        modelId: MODEL_ID,
        selectedProviderId: 'acp-plugin:example:harness@xd',
        providersLoading: false,
      }),
    ).toBe(false);
  });
});

describe('followedAccountSourceProvider — 账号被拆出后旧任务跟着账号走', () => {
  const CODEX: AgentKind = 'codex';
  const MODEL_ID = 'gpt-6';
  const SPLIT = 'openai-sub-1a2b3c4d';
  const view = (id: string, connected: boolean, modelIds = [MODEL_ID], extra: Partial<ProviderView> = {}) =>
    ({
      id, name: id, connected, agents: [CODEX], routing: { [CODEX]: {} },
      models: { [CODEX]: modelIds.map((mid) => ({ id: mid })) }, ...extra,
    }) as unknown as ProviderView;
  const builtIn = view('openai', false, []);
  const split = view(SPLIT, true);
  const bound = (account: { paused?: boolean; status?: string; ownerProviderId?: string } = {}) =>
    ({ state: 'bound', account: { paused: false, status: 'ready', ownerProviderId: SPLIT, ...account } });
  const disconnected = (providers: ProviderView[]) => isSelectedSourceDisconnected({
    providers, agent: CODEX, modelId: MODEL_ID, selectedProviderId: 'openai', providersLoading: false,
  });

  it.each(['ready', 'limited'])('账号在别的已连接供应商且状态 %s → 这个任务的原来源恢复可用，其他来源不变', (status) => {
    const providers = [builtIn, split];
    expect(disconnected(providers)).toBe(true);
    const projected = followedAccountSourceProvider({ providers, providerId: 'openai', account: bound({ status }), agent: CODEX, modelId: MODEL_ID });
    expect(projected).toMatchObject({ id: 'openai', connected: true, models: split.models });
    const next = withFollowedAccountSource(providers, projected);
    expect(disconnected(next)).toBe(false);
    expect(next[1]).toBe(split);
  });

  it.each([false, true])('only restores the existing model and preserves its disabled=%s flag', (disabled) => {
    const source = disabled
      ? { ...builtIn, models: { codex: [{ id: MODEL_ID, disabled: true }] } } as unknown as ProviderView
      : builtIn;
    const owner = view(SPLIT, true, [MODEL_ID, 'other-model']);
    owner.models['claude-code'] = [{ id: 'claude-sonnet', name: 'Sonnet', contextWindow: 200_000, efforts: [], defaultEffort: null }];
    const providers = [source, owner];
    const projected = followedAccountSourceProvider({ providers, providerId: 'openai', account: bound(), agent: CODEX, modelId: MODEL_ID });
    expect(projected?.models.codex).toEqual([{ id: MODEL_ID, ...(disabled ? { disabled: true } : {}) }]);
    expect(projected?.models['claude-code']).toBeUndefined();
    const next = withFollowedAccountSource(providers, projected);
    expect(disconnected(next)).toBe(false);
    expect(isSelectedSourceDisconnected({ providers: next, agent: CODEX, modelId: 'other-model', selectedProviderId: 'openai', providersLoading: false })).toBe(true);
    expect(next[1]).toBe(owner);
  });

  it.each<[string, ProviderView[], Parameters<typeof followedAccountSourceProvider>[0]['account']]>([
    ['原来源本来就已连接(原本正常的任务)', [view('openai', true), split], bound()],
    ['原来源被用户停用', [view('openai', false, [], { suspended: true }), split], bound()],
    ['账号仍在原来源', [builtIn, split], bound({ ownerProviderId: undefined })],
    ['账号已暂停', [builtIn, split], bound({ paused: true })],
    ['账号已退出登录', [builtIn, split], bound({ status: 'signed-out' })],
    ['账号不可用', [builtIn, split], bound({ status: 'unavailable' })],
    ['账号还没读到', [builtIn, split], { state: 'loading' }],
    ['账号已移除或供应商已断开', [builtIn, split], { state: 'unavailable' }],
    ['没有任务账号(草稿、远程、SSH)', [builtIn, split], null],
    ['账号所在供应商未连接', [builtIn, view(SPLIT, false)], bound()],
    ['账号所在供应商被停用', [builtIn, view(SPLIT, true, [MODEL_ID], { suspended: true })], bound()],
    ['账号所在供应商不在列表里', [builtIn], bound()],
  ])('%s → 不改动', (_label, providers, account) => {
    const projected = followedAccountSourceProvider({ providers, providerId: 'openai', account, agent: CODEX, modelId: MODEL_ID });
    expect(projected).toBeNull();
    expect(withFollowedAccountSource(providers, projected)).toBe(providers);
  });
});
