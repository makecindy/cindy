import { entryModelIds, entryWireIds, readEntryPreference } from '@/components/new-chat/unifiedModelSelection';

import { describe, expect, it } from 'vitest';

import type {
  UnifiedAgentCapability,
  UnifiedModelEntry,
} from '@cindy/model-providers';

import {
  UNIFIED_FLYOUT_GAP,
  UNIFIED_RECENT_MODELS_LIMIT,
  buildUnifiedListSections,
  engineOfAgentKind,
  entryMatchesModelId,
  favoriteMatchesSelection,
  wireModelIdOf,
  unavailableFavoriteEntry,
  buildUnifiedRail,
  computeFlyoutPlacement,
  computeSelectedRowScrollTop,
  isRecommendedFavoriteConfig,
  resolveFavoriteRowConfig,
  resolveUnifiedRowConfig,
} from '@/components/new-chat/unifiedModelSelection';
import type { ModelConfigCopy } from '@/state/modelConfigCopy';
import type { ModelFavoriteItem } from '@/state/modelFavorites';
import type { RecentModelItem } from '@/state/recentModels';
import {
  EFFORT_TIER_COLORS,
  effortTierColor,
  effortTierColorAt,
  hexLerp,
} from '@/themes/effortTierColors';

function capability(
  agent: UnifiedAgentCapability['agent'],
  over: Partial<UnifiedAgentCapability> = {},
): UnifiedAgentCapability {
  return {
    agent,
    wireModelId: `wire-${agent}`,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    defaultEffortSource: 'catalog',
    supportsFastMode: false,
    contextWindow: 200_000,
    contextWindowVerified: false,
    ...over,
  };
}

function entryOf(over: Partial<UnifiedModelEntry> = {}): UnifiedModelEntry {
  return {
    providerId: 'anthropic',
    modelId: 'claude-opus-5',
    displayName: 'Claude Opus 5',
    candidates: ['claude-code'],
    recommended: 'claude-code',
    nativeAgent: 'claude-code',
    capabilities: { 'claude-code': capability('claude-code') },
    ...over,
  };
}

function favoriteOf(over: Partial<ModelFavoriteItem> = {}): ModelFavoriteItem {
  return {
    uid: 'fav-1',
    providerId: 'anthropic',
    modelId: 'claude-opus-5',
    agent: 'cc',
    ...over,
  };
}

function recentOf(over: Partial<RecentModelItem> = {}): RecentModelItem {
  return {
    providerId: 'anthropic',
    modelId: 'claude-opus-5',
    agent: 'cc',
    usedAt: 1,
    ...over,
  };
}

describe('resolveUnifiedRowConfig', () => {
  it('无 override 时落推荐引擎与目录默认档', () => {
    const config = resolveUnifiedRowConfig({ entry: entryOf() });
    expect(config.engine).toBe('cc');
    expect(config.agent).toBe('claude-code');
    expect(config.effort).toBe('medium');
    expect(config.fast).toBe(false);
    expect(config.customized).toBe(false);
  });

  it('override 命中候选时采用它,并标记为已自定义', () => {
    const entry = entryOf({
      candidates: ['claude-code', 'codex'],
      capabilities: {
        'claude-code': capability('claude-code'),
        codex: capability('codex', { efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }),
      },
    });
    const config = resolveUnifiedRowConfig({ entry, engineOverride: 'codex' });
    expect(config.engine).toBe('codex');
    expect(config.efforts).toEqual(['low', 'high', 'xhigh']);
    expect(config.effort).toBe('high');
    expect(config.customized).toBe(true);
  });

  it('override 不在候选里 → 静默回落推荐(不造假按钮)', () => {
    const config = resolveUnifiedRowConfig({ entry: entryOf(), engineOverride: 'codex' });
    expect(config.engine).toBe('cc');
    expect(config.customized).toBe(false);
  });

  it('记忆档位不被该 (模型, 引擎) 支持时回落目录默认', () => {
    const config = resolveUnifiedRowConfig({
      entry: entryOf(),
      memoryEffort: () => 'xhigh',
    });
    expect(config.effort).toBe('medium');
    expect(config.customized).toBe(false);
  });

  it('记忆档位被支持时采用它并计为自定义', () => {
    const config = resolveUnifiedRowConfig({ entry: entryOf(), memoryEffort: () => 'high' });
    expect(config.effort).toBe('high');
    expect(config.customized).toBe(true);
  });

  it('Fast 需要目录能力 × agent 运行时能力都为真', () => {
    const fastEntry = entryOf({
      capabilities: { 'claude-code': capability('claude-code', { supportsFastMode: true }) },
    });
    const both = resolveUnifiedRowConfig({
      entry: fastEntry,
      memoryFast: () => true,
      agentFastModeCapable: () => true,
    });
    expect(both.fastCapable).toBe(true);
    expect(both.fast).toBe(true);
    expect(both.customized).toBe(true);

    const runtimeOff = resolveUnifiedRowConfig({
      entry: fastEntry,
      memoryFast: () => true,
      agentFastModeCapable: () => false,
    });
    expect(runtimeOff.fastCapable).toBe(false);
    expect(runtimeOff.fast).toBe(false);

    const catalogOff = resolveUnifiedRowConfig({
      entry: entryOf(),
      memoryFast: () => true,
      agentFastModeCapable: () => true,
    });
    expect(catalogOff.fastCapable).toBe(false);
    expect(catalogOff.fast).toBe(false);
  });

  it('无档位的模型 → effort 为 null(不可调,滑杆不画)', () => {
    const config = resolveUnifiedRowConfig({
      entry: entryOf({
        capabilities: {
          'claude-code': capability('claude-code', { efforts: [], defaultEffort: null }),
        },
      }),
    });
    expect(config.efforts).toEqual([]);
    expect(config.effort).toBeNull();
  });

  it('深度 / Fast 记忆按**生效引擎**取,不串到另一个引擎的槽', () => {
    const entry = entryOf({
      candidates: ['claude-code', 'codex'],
      capabilities: {
        'claude-code': capability('claude-code'),
        codex: capability('codex', { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' }),
      },
    });
    const asked: string[] = [];
    const config = resolveUnifiedRowConfig({
      entry,
      engineOverride: 'codex',
      memoryEffort: (agent) => {
        asked.push(agent);
        return agent === 'codex' ? 'high' : 'low';
      },
    });
    expect(asked).toEqual(['codex']);
    expect(config.effort).toBe('high');
  });
});

describe('收藏 = 配置副本', () => {
  it('收藏条目只读自己存的配置,不读模型 override / 记忆', () => {
    const entry = entryOf({
      candidates: ['claude-code', 'codex'],
      capabilities: {
        'claude-code': capability('claude-code'),
        codex: capability('codex'),
      },
    });
    const config = resolveFavoriteRowConfig({
      entry,
      item: favoriteOf({ agent: 'codex', effort: 'high' }),
    });
    expect(config.engine).toBe('codex');
    expect(config.effort).toBe('high');
    expect(config.customized).toBe(false);
  });

  it('条目里的引擎 / 档位已不被目录支持时按同一套规则收敛', () => {
    const config = resolveFavoriteRowConfig({
      entry: entryOf(),
      item: favoriteOf({ agent: 'codex', effort: 'ultra' }),
    });
    expect(config.engine).toBe('cc');
    expect(config.effort).toBe('medium');
  });

  it('isRecommendedFavoriteConfig 区分「就是推荐配置」与「非默认副本」', () => {
    const entry = entryOf({
      candidates: ['claude-code', 'codex'],
      capabilities: {
        'claude-code': capability('claude-code', { supportsFastMode: true }),
        codex: capability('codex'),
      },
    });
    const plain = resolveFavoriteRowConfig({ entry, item: favoriteOf({ effort: 'medium' }) });
    expect(isRecommendedFavoriteConfig(entry, plain)).toBe(true);

    const otherEffort = resolveFavoriteRowConfig({ entry, item: favoriteOf({ effort: 'high' }) });
    expect(isRecommendedFavoriteConfig(entry, otherEffort)).toBe(false);

    const otherEngine = resolveFavoriteRowConfig({ entry, item: favoriteOf({ agent: 'codex' }) });
    expect(isRecommendedFavoriteConfig(entry, otherEngine)).toBe(false);

    const withFast = resolveFavoriteRowConfig({
      entry,
      item: favoriteOf({ effort: 'medium', fast: true }),
      agentFastModeCapable: () => true,
    });
    expect(isRecommendedFavoriteConfig(entry, withFast)).toBe(false);
  });
});

describe('buildUnifiedListSections', () => {
  const opus = entryOf({ group: 'anthropic', sortOrder: 1 });
  const gpt = entryOf({
    providerId: 'openai',
    modelId: 'gpt-5.5',
    displayName: 'GPT-5.5',
    group: 'gpt',
    sortOrder: 2,
    candidates: ['codex'],
    recommended: 'codex',
    capabilities: { codex: capability('codex') },
  });

  it('推荐单独列出当前模型和同引擎模型，搜索仍按供应商列出完整结果', () => {
    const current = { ...gpt, modelId: 'gpt-current', sortOrder: 5 };
    const locked = { ...gpt, modelId: 'gpt-paid', availability: 'requires_payment' as const };
    const args = {
      entries: [opus, gpt, locked, current, { ...gpt, providerId: 'hidden' }],
      favorites: [favoriteOf()],
      listHiddenProviderIds: new Set(['hidden']),
      rail: { kind: 'recommended', agent: 'codex', providerId: 'openai', modelId: current.modelId } as const,
    };
    const recommended = buildUnifiedListSections({ ...args, query: '' });
    expect(recommended.map((section) => section.kind)).toEqual(['recommended']);
    expect(recommended[0].rows.map((row) => row.entry)).toEqual([current, gpt]);
    const search = buildUnifiedListSections({ ...args, query: 'gpt' });
    expect(search.map((section) => section.group?.providerId)).toEqual(['openai']);
    expect(search[0].rows.map((row) => row.entry)).toEqual([gpt, locked, current]);
  });

  it('收藏区置顶,且不把模型本体从供应商组里移走', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt],
      favorites: [favoriteOf()],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections[0].kind).toBe('favorites');
    expect(sections[0].rows[0].anchor).toEqual({
      kind: 'fav',
      uid: 'fav-1',
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
    });
    const modelRows = sections.slice(1).flatMap((section) => section.rows);
    expect(modelRows.map((row) => row.entry.modelId)).toEqual(['claude-opus-5', 'gpt-5.5']);
  });

  it('收藏与最近按 resolveEntries 解析:被隐藏的模型不进常规分组,但存过的仍然在', () => {
    const args = {
      entries: [gpt],
      resolveEntries: [gpt, opus],
      favorites: [favoriteOf()],
      recentModels: [recentOf()],
      query: '',
    };
    const all = buildUnifiedListSections({ ...args, rail: { kind: 'all' } });
    expect(all.map((section) => [section.kind, section.rows.map((row) => row.entry.modelId)])).toEqual([
      ['favorites', ['claude-opus-5']],
      ['group', ['gpt-5.5']],
    ]);
    expect(buildUnifiedListSections({ ...args, rail: { kind: 'recent' } })
      .flatMap((section) => section.rows.map((row) => row.entry.modelId))).toEqual(['claude-opus-5']);
    expect(buildUnifiedListSections({ ...args, resolveEntries: undefined, rail: { kind: 'favorites' } })).toEqual([]);
  });

  it('分组按供应商:每家各自成组,组名 = providerLabel(2026-08-16 裁决,废除「授权登录」合并组)', () => {
    const xdModel = entryOf({
      providerId: 'xd',
      modelId: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      sortOrder: 1,
    });
    const customModel = entryOf({ providerId: 'custom-a', modelId: 'my-model' });
    const sections = buildUnifiedListSections({
      entries: [opus, gpt, xdModel, customModel],
      favorites: [],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections.map((section) => section.group)).toEqual([
      { type: 'provider', providerId: 'anthropic' },
      { type: 'provider', providerId: 'openai' },
      { type: 'provider', providerId: 'xd' },
      { type: 'provider', providerId: 'custom-a' },
    ]);
  });

  it('供应商簇内按 sortOrder 排,簇间保持首见序(不做全局 sortOrder 混排)', () => {
    const opusLate = entryOf({ modelId: 'claude-sonnet-5', sortOrder: 9 });
    const opusEarly = entryOf({ sortOrder: 1 });
    const sections = buildUnifiedListSections({
      entries: [gpt, opusLate, opusEarly],
      favorites: [],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections[0].rows.map((row) => row.entry.modelId)).toEqual(['gpt-5.5']);
    expect(sections[1].rows.map((row) => row.entry.modelId)).toEqual([
      'claude-opus-5',
      'claude-sonnet-5',
    ]);
  });

  it('供应商内缺少排序值时按设置页同一规则排名称和版本,不把新型号压到末尾', () => {
    const entries = [
      entryOf({ providerId: 'qwen-token', modelId: 'qwen3.8-max', displayName: 'Qwen3.8-Max', sortOrder: 1 }),
      entryOf({ providerId: 'qwen-token', modelId: 'qwen3.8-flash', displayName: 'Qwen3.8-Flash', sortOrder: 2 }),
      entryOf({ providerId: 'qwen-token', modelId: 'qwen4-max', displayName: 'Qwen4-Max' }),
      entryOf({ providerId: 'qwen-token', modelId: 'deepseek-v4.1-flash-1214', displayName: 'DeepSeek-V4.1-Flash-1214' }),
    ];
    const sections = buildUnifiedListSections({ entries, favorites: [], query: '', rail: { kind: 'all' } });
    expect(sections[0].rows.map((row) => row.entry.modelId)).toEqual([
      'deepseek-v4.1-flash-1214',
      'qwen4-max',
      'qwen3.8-max',
      'qwen3.8-flash',
    ]);
    const unweighted = buildUnifiedListSections({
      entries: entries.map(({ sortOrder: _sortOrder, ...entry }) => entry),
      favorites: [],
      query: '',
      rail: { kind: 'all' },
    });
    expect(unweighted[0].rows.map((row) => row.entry.modelId)).toEqual([
      'deepseek-v4.1-flash-1214',
      'qwen4-max',
      'qwen3.8-max',
      'qwen3.8-flash',
    ]);
  });

  it('传 providerOrder 时组间按设置页拖动序排,未收录供应商按首见序追加', () => {
    const xdModel = entryOf({
      providerId: 'xd',
      modelId: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
    });
    const sections = buildUnifiedListSections({
      entries: [opus, gpt, xdModel],
      favorites: [],
      query: '',
      rail: { kind: 'all' },
      providerOrder: ['unknown-provider', 'openai', 'anthropic'],
    });
    expect(sections.map((section) => section.group?.providerId)).toEqual([
      'openai',
      'anthropic',
      'xd',
    ]);
  });

  it('搜索命中名称 / id / 描述', () => {
    const described = entryOf({ description: '擅长长上下文推理' });
    for (const query of ['opus', 'CLAUDE-OPUS', '长上下文']) {
      const sections = buildUnifiedListSections({
        entries: [described, gpt],
          favorites: [],
        query,
        rail: { kind: 'all' },
      });
      const ids = sections.flatMap((section) => section.rows.map((row) => row.entry.modelId));
      expect(ids).toEqual(['claude-opus-5']);
    }
  });

  it('rail 按供应商筛选时,收藏区也只留该来源', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt],
      favorites: [favoriteOf()],
      query: '',
      rail: { kind: 'provider', providerId: 'openai' },
    });
    expect(sections.every((section) => section.kind !== 'favorites')).toBe(true);
    expect(sections.flatMap((s) => s.rows.map((r) => r.entry.providerId))).toEqual(['openai']);
  });

  it('rail = 收藏时只出收藏区', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt],
      favorites: [favoriteOf()],
      query: '',
      rail: { kind: 'favorites' },
    });
    expect(sections).toHaveLength(1);
    expect(sections[0].kind).toBe('favorites');
  });

  it('收藏指向的模型当前不可路由时该条不显示(但不删条目)', () => {
    const sections = buildUnifiedListSections({
      entries: [gpt],
      favorites: [favoriteOf()],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections.every((section) => section.kind !== 'favorites')).toBe(true);
  });

  it('同模型多条收藏各占一行、锚点互不相同', () => {
    const sections = buildUnifiedListSections({
      entries: [opus],
      favorites: [
        favoriteOf({ uid: 'fav-1', effort: 'high' }),
        favoriteOf({ uid: 'fav-2', effort: 'low' }),
      ],
      query: '',
      rail: { kind: 'favorites' },
    });
    expect(sections[0].rows.map((row) => row.favorite?.uid)).toEqual(['fav-1', 'fav-2']);
  });

  describe('最近视图(仅侧栏「最近」格)', () => {
    it('常规视图(全部 / 供应商 / 同引擎)不陈列最近区 —— 即使 store 里有记录', () => {
      for (const rail of [
        { kind: 'all' } as const,
        { kind: 'provider', providerId: 'anthropic' } as const,
        { kind: 'engine', agent: 'claude-code' } as const,
      ]) {
        const sections = buildUnifiedListSections({
          entries: [opus, gpt],
          favorites: [favoriteOf()],
          recentModels: [recentOf()],
          query: '',
          rail,
        });
        expect(sections.some((section) => section.kind === 'recent')).toBe(false);
        expect(sections[0].kind).toBe('favorites');
      }
    });

    it('rail = 最近时只出最近区,行锚点是副本身份(带 recent 条目)', () => {
      const sections = buildUnifiedListSections({
        entries: [opus, gpt],
        favorites: [favoriteOf()],
        recentModels: [recentOf({ providerId: 'openai', modelId: 'gpt-5.5' })],
        query: '',
        rail: { kind: 'recent' },
      });
      expect(sections.map((section) => section.kind)).toEqual(['recent']);
      expect(sections[0].rows[0].anchor).toEqual({
        kind: 'recent',
        key: expect.any(String),
        providerId: 'openai',
        modelId: 'gpt-5.5',
      });
      expect(sections[0].rows[0].favorite).toBeUndefined();
      expect(sections[0].rows[0].recent).toMatchObject({
        providerId: 'openai',
        modelId: 'gpt-5.5',
        agent: 'cc',
      });
    });

    it(`最多陈列 ${UNIFIED_RECENT_MODELS_LIMIT} 条,按传入的最近顺序取`, () => {
      const entries = [
        opus,
        gpt,
        entryOf({ modelId: 'm-3' }),
        entryOf({ modelId: 'm-4' }),
        entryOf({ modelId: 'm-5' }),
        entryOf({ modelId: 'm-6' }),
        entryOf({ modelId: 'm-7' }),
      ];
      const sections = buildUnifiedListSections({
        entries,
        favorites: [],
        recentModels: entries.map((entry, index) =>
          recentOf({ providerId: entry.providerId, modelId: entry.modelId, usedAt: 100 - index }),
        ),
        query: '',
        rail: { kind: 'recent' },
      });
      expect(sections[0].kind).toBe('recent');
      expect(sections[0].rows.map((row) => row.entry.modelId)).toEqual([
        'claude-opus-5',
        'gpt-5.5',
        'm-3',
        'm-4',
        'm-5',
      ]);
    });

    it('不可路由的条目跳过,并从更早的历史里补足', () => {
      const sections = buildUnifiedListSections({
        entries: [opus, gpt],
        favorites: [],
        recentModels: [
          recentOf({ modelId: 'gone-1', usedAt: 300 }),
          recentOf({ modelId: 'gone-2', usedAt: 200 }),
          recentOf({ providerId: 'openai', modelId: 'gpt-5.5', usedAt: 100 }),
          recentOf({ usedAt: 50 }),
        ],
        query: '',
        rail: { kind: 'recent' },
      });
      expect(sections[0].kind).toBe('recent');
      expect(sections[0].rows.map((row) => row.entry.modelId)).toEqual([
        'gpt-5.5',
        'claude-opus-5',
      ]);
    });

    it('老数据存的 wire id 也能解析回行身份', () => {
      const bridged = entryOf({
        providerId: 'openai',
        modelId: 'gpt-5.6',
        displayName: 'GPT-5.6',
        candidates: ['claude-code'],
        capabilities: {
          'claude-code': capability('claude-code', { wireModelId: 'chatgpt/gpt-5.6' }),
        },
      });
      const sections = buildUnifiedListSections({
        entries: [bridged],
        favorites: [],
        recentModels: [recentOf({ providerId: 'openai', modelId: 'chatgpt/gpt-5.6' })],
        query: '',
        rail: { kind: 'recent' },
      });
      expect(sections[0].rows[0].entry.modelId).toBe('gpt-5.6');
      expect(sections[0].rows[0].anchor).toEqual({
        kind: 'recent',
        key: expect.any(String),
        providerId: 'openai',
        modelId: 'gpt-5.6',
      });
    });

    it('搜索词生效时回落「全部」视图(rail 被搜索接管,最近不再是当前视图)', () => {
      const sections = buildUnifiedListSections({
        entries: [opus, gpt],
        favorites: [],
        recentModels: [recentOf({ usedAt: 200 }), recentOf({ providerId: 'openai', modelId: 'gpt-5.5', usedAt: 100 })],
        query: 'gpt',
        rail: { kind: 'recent' },
      });
      expect(sections.some((section) => section.kind === 'recent')).toBe(false);
      expect(sections.flatMap((section) => section.rows.map((row) => row.entry.modelId))).toEqual([
        'gpt-5.5',
      ]);
    });

    it('rail = 收藏时不出最近区(收藏轨只陈列收藏)', () => {
      const sections = buildUnifiedListSections({
        entries: [opus],
        favorites: [favoriteOf()],
        recentModels: [recentOf()],
        query: '',
        rail: { kind: 'favorites' },
      });
      expect(sections.map((section) => section.kind)).toEqual(['favorites']);
    });

    it('空列表 / 全部不可路由时最近视图为空', () => {
      expect(
        buildUnifiedListSections({
          entries: [opus],
          favorites: [],
          recentModels: [],
          query: '',
          rail: { kind: 'recent' },
        }),
      ).toEqual([]);
      expect(
        buildUnifiedListSections({
          entries: [opus],
          favorites: [],
          recentModels: [recentOf({ modelId: 'gone' })],
          query: '',
          rail: { kind: 'recent' },
        }),
      ).toEqual([]);
    });
  });
});

describe('会话内形态(同引擎过滤 / pinnedEngine)', () => {
  const dual = entryOf({
    providerId: 'xd',
    modelId: 'deepseek/deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    candidates: ['claude-code', 'codex'],
    recommended: 'claude-code',
    nativeAgent: null,
    capabilities: {
      'claude-code': capability('claude-code'),
      codex: capability('codex', { efforts: ['low', 'high'], defaultEffort: 'high' }),
    },
  });
  const codexOnly = entryOf({
    providerId: 'xd',
    modelId: 'codex/gpt-5.5',
    displayName: 'GPT-5.5 折扣',
    candidates: ['codex'],
    recommended: 'codex',
    nativeAgent: 'codex',
    capabilities: { codex: capability('codex') },
  });

  it('pinnedEngine 顶替推荐作为缺省,但让位于用户显式 override', () => {
    const pinned = resolveUnifiedRowConfig({ entry: dual, pinnedEngine: 'codex' });
    expect(pinned.engine).toBe('codex');
    expect(pinned.customized).toBe(false);
    expect(pinned.effort).toBe('high');

    const overridden = resolveUnifiedRowConfig({
      entry: dual,
      pinnedEngine: 'codex',
      engineOverride: 'cc',
    });
    expect(overridden.engine).toBe('cc');
    expect(overridden.customized).toBe(true);
  });

  it('pinnedEngine 不在候选时忽略,回落推荐', () => {
    const config = resolveUnifiedRowConfig({ entry: codexOnly, pinnedEngine: 'cc' });
    expect(config.engine).toBe('codex');
    expect(config.customized).toBe(false);
  });

  it('主场在别处的行**不跟随** pinned:codex 会话里 Claude 行仍显示 claude-code 主场', () => {
    const claude = entryOf({
      providerId: 'xd',
      candidates: ['claude-code', 'codex'],
      recommended: 'claude-code',
      nativeAgent: 'claude-code',
      capabilities: { 'claude-code': capability('claude-code'), codex: capability('codex') },
    });
    const config = resolveUnifiedRowConfig({ entry: claude, pinnedEngine: 'codex' });
    expect(config.engine).toBe('cc');
    const gpt = entryOf({
      providerId: 'xd',
      modelId: 'gpt-5.5',
      candidates: ['claude-code', 'codex'],
      recommended: 'codex',
      nativeAgent: 'codex',
      capabilities: { 'claude-code': capability('claude-code'), codex: capability('codex') },
    });
    expect(resolveUnifiedRowConfig({ entry: gpt, pinnedEngine: 'codex' }).engine).toBe('codex');
    expect(
      resolveUnifiedRowConfig({ entry: claude, pinnedEngine: 'codex', engineOverride: 'codex' })
        .engine,
    ).toBe('codex');
  });

  it('forceEngine(选中行)压过 override 与 pinned:显示与正在跑的事实一致', () => {
    const forced = resolveUnifiedRowConfig({
      entry: dual,
      engineOverride: 'codex',
      pinnedEngine: 'codex',
      forceEngine: 'cc',
    });
    expect(forced.engine).toBe('cc');
    const ignored = resolveUnifiedRowConfig({ entry: codexOnly, forceEngine: 'pi' });
    expect(ignored.engine).toBe('codex');
  });

  it('同引擎视图按**候选**过滤模型(不注入解析器时维持旧行为)', () => {
    const sections = buildUnifiedListSections({
      entries: [dual, codexOnly],
      favorites: [],
      query: '',
      rail: { kind: 'engine', agent: 'claude-code' },
    });
    const ids = sections.flatMap((s) => s.rows.map((r) => r.entry.modelId));
    expect(ids).toEqual(['deepseek/deepseek-v4-pro']);
  });

  describe('同引擎视图:生效引擎是排序优先级,不是隐藏条件', () => {
    const engineOfRow = (
      overrides: Record<string, 'cc' | 'codex' | 'pi'> = {},
      pinnedEngine: 'cc' | 'codex' | 'pi' = 'cc',
    ) => (entry: UnifiedModelEntry, favorite?: ModelConfigCopy) =>
      favorite
        ? resolveFavoriteRowConfig({ entry, item: favorite }).engine
        : resolveUnifiedRowConfig({
            entry,
            pinnedEngine,
            ...(overrides[entry.modelId] ? { engineOverride: overrides[entry.modelId] } : {}),
          }).engine;

    const idsOf = (
      entries: UnifiedModelEntry[],
      effectiveEngineOf: ReturnType<typeof engineOfRow>,
    ): string[] =>
      buildUnifiedListSections({
        entries,
        favorites: [],
        query: '',
        rail: { kind: 'engine', agent: 'claude-code' },
        effectiveEngineOf,
      })
        .flatMap((s) => s.rows)
        .map((row) => row.entry.modelId);

    it('override 指到别的引擎 → 仍显示,排在优先行后面', () => {
      expect(idsOf([dual], engineOfRow({ 'deepseek/deepseek-v4-pro': 'codex' }))).toEqual([
        'deepseek/deepseek-v4-pro',
      ]);
      expect(idsOf([dual], engineOfRow())).toEqual(['deepseek/deepseek-v4-pro']);
    });

    it('override 指到当前引擎 → 即使主场在别处也排进优先段', () => {
      const gptDual = entryOf({
        providerId: 'xd',
        modelId: 'gpt-5.5',
        candidates: ['claude-code', 'codex'],
        recommended: 'codex',
        nativeAgent: 'codex',
        capabilities: { 'claude-code': capability('claude-code'), codex: capability('codex') },
      });
      const guest = entryOf({
        providerId: 'xd',
        modelId: 'gpt-5.6',
        candidates: ['claude-code', 'codex'],
        recommended: 'codex',
        nativeAgent: 'codex',
        capabilities: { 'claude-code': capability('claude-code'), codex: capability('codex') },
      });
      expect(idsOf([guest, gptDual], engineOfRow({ 'gpt-5.5': 'cc' }))).toEqual([
        'gpt-5.5',
        'gpt-5.6',
      ]);
    });

    it('主场在别处的行排在生效引擎=当前引擎的行后面', () => {
      const gptDual = entryOf({
        providerId: 'xd',
        modelId: 'gpt-5.5',
        candidates: ['claude-code', 'codex'],
        recommended: 'codex',
        nativeAgent: 'codex',
        capabilities: { 'claude-code': capability('claude-code'), codex: capability('codex') },
      });
      expect(idsOf([gptDual, dual], engineOfRow())).toEqual([
        'deepseek/deepseek-v4-pro',
        'gpt-5.5',
      ]);
    });

    it('含优先行的供应商组排在纯兼容供应商组前面,即使 providerOrder 相反', () => {
      const opus = entryOf({
        providerId: 'anthropic',
        modelId: 'claude-opus-5',
        candidates: ['claude-code', 'pi'],
        recommended: 'claude-code',
        nativeAgent: 'claude-code',
        capabilities: {
          'claude-code': capability('claude-code'),
          pi: capability('pi'),
        },
      });
      const grok = entryOf({
        providerId: 'xai',
        modelId: 'grok-4.6',
        candidates: ['pi'],
        recommended: 'pi',
        nativeAgent: null,
        capabilities: { pi: capability('pi') },
      });
      const sections = buildUnifiedListSections({
        entries: [opus, grok],
        favorites: [],
        query: '',
        rail: { kind: 'engine', agent: 'pi' },
        effectiveEngineOf: (entry) => engineOfAgentKind(entry.recommended),
        providerOrder: ['anthropic', 'xai'],
      });
      expect(sections.flatMap((s) => s.rows.map((row) => row.entry.modelId))).toEqual([
        'grok-4.6',
        'claude-opus-5',
      ]);
    });

    it('无主场的行照常跟随 pinnedEngine 通过过滤(§2.1 例外不受影响)', () => {
      expect(dual.nativeAgent).toBeNull();
      expect(idsOf([dual], engineOfRow({}, 'cc'))).toEqual(['deepseek/deepseek-v4-pro']);
    });

    it('收藏解析回落到别家(条目存的引擎掉出候选)→ 该收藏行同样不显示', () => {
      const staleFav = favoriteOf({
        uid: 'fav-9',
        providerId: 'xd',
        modelId: 'codex/gpt-5.5',
        agent: 'cc',
      });
      const withResolver = buildUnifiedListSections({
        entries: [codexOnly],
        favorites: [staleFav],
        query: '',
        rail: { kind: 'engine', agent: 'claude-code' },
        effectiveEngineOf: engineOfRow(),
      });
      expect(withResolver.some((s) => s.kind === 'favorites')).toBe(false);
      const withoutResolver = buildUnifiedListSections({
        entries: [codexOnly],
        favorites: [staleFav],
        query: '',
        rail: { kind: 'engine', agent: 'claude-code' },
      });
      expect(withoutResolver[0]?.kind).toBe('favorites');
    });

    it('收藏解析回落到**当前引擎**(条目存的引擎掉出候选)→ 该收藏行必须显示', () => {
      const ccOnly = entryOf({
        providerId: 'xd',
        modelId: 'claude-opus-5',
        candidates: ['claude-code'],
        recommended: 'claude-code',
        nativeAgent: 'claude-code',
        capabilities: { 'claude-code': capability('claude-code') },
      });
      const staleCodexFav = favoriteOf({
        uid: 'fav-10',
        providerId: 'xd',
        modelId: 'claude-opus-5',
        agent: 'codex',
      });
      const sections = buildUnifiedListSections({
        entries: [ccOnly],
        favorites: [staleCodexFav],
        query: '',
        rail: { kind: 'engine', agent: 'claude-code' },
        effectiveEngineOf: engineOfRow(),
      });
      expect(sections[0]?.kind).toBe('favorites');
      expect(sections[0]?.rows.map((row) => row.favorite?.uid)).toEqual(['fav-10']);
    });

    it('「全部」视图不受生效引擎影响(跨引擎是显式入口)', () => {
      const sections = buildUnifiedListSections({
        entries: [dual, codexOnly],
        favorites: [],
        query: '',
        rail: { kind: 'all' },
        effectiveEngineOf: engineOfRow({ 'deepseek/deepseek-v4-pro': 'codex' }),
      });
      expect(sections.flatMap((s) => s.rows).map((r) => r.entry.modelId)).toEqual([
        'deepseek/deepseek-v4-pro',
        'codex/gpt-5.5',
      ]);
    });
  });

  it('同引擎视图里收藏按**条目自己存的引擎**过滤', () => {
    const favCc = favoriteOf({
      uid: 'fav-1',
      providerId: 'xd',
      modelId: 'deepseek/deepseek-v4-pro',
      agent: 'cc',
    });
    const favCodex = favoriteOf({
      uid: 'fav-2',
      providerId: 'xd',
      modelId: 'deepseek/deepseek-v4-pro',
      agent: 'codex',
    });
    const sections = buildUnifiedListSections({
      entries: [dual],
      favorites: [favCc, favCodex],
      query: '',
      rail: { kind: 'engine', agent: 'claude-code' },
    });
    expect(sections[0].kind).toBe('favorites');
    expect(sections[0].rows.map((row) => row.favorite?.uid)).toEqual(['fav-1']);
  });

  it('「全部」视图不做引擎过滤(跨引擎是显式入口)', () => {
    const sections = buildUnifiedListSections({
      entries: [dual, codexOnly],
      favorites: [],
      query: '',
      rail: { kind: 'all' },
    });
    const ids = sections.flatMap((s) => s.rows.map((r) => r.entry.modelId));
    expect(ids).toEqual(['deepseek/deepseek-v4-pro', 'codex/gpt-5.5']);
  });
});

describe('buildUnifiedRail', () => {
  it('leaves merged providers out of the rail and keeps their members', () => {
    const entries = [
      entryOf({ providerId: 'sroute:auto:openai', modelId: 'a' }),
      entryOf({ providerId: 'openai', modelId: 'a' }),
    ];
    expect(buildUnifiedRail(entries)).toEqual([
      { kind: 'all' },
      { kind: 'provider', providerId: 'openai' },
    ]);
  });

  it('左栏从「全部」起步，不含独立的最近/收藏格；供应商按行首次出现序排列', () => {
    const entries = [
      entryOf({ providerId: 'xd', modelId: 'a' }),
      entryOf({ providerId: 'anthropic', modelId: 'b' }),
      entryOf({ providerId: 'xd', modelId: 'c' }),
    ];
    expect(buildUnifiedRail(entries)).toEqual([
      { kind: 'all' },
      { kind: 'provider', providerId: 'xd' },
      { kind: 'provider', providerId: 'anthropic' },
    ]);
    expect(buildUnifiedRail(entries)[0]).toEqual({ kind: 'all' });
  });

  it('会话内多一格「同引擎」,位置在全部之上', () => {
    const entries = [entryOf({ providerId: 'xd', modelId: 'a' })];
    expect(buildUnifiedRail(entries, 'codex')).toEqual([
      { kind: 'engine', agent: 'codex' },
      { kind: 'all' },
      { kind: 'provider', providerId: 'xd' },
    ]);
    expect(buildUnifiedRail(entries).some((item) => item.kind === 'engine')).toBe(false);
  });

  it('传 providerOrder 时供应商图标按设置页拖动序排,未收录供应商按首见序追加', () => {
    const entries = [
      entryOf({ providerId: 'xd', modelId: 'a' }),
      entryOf({ providerId: 'anthropic', modelId: 'b' }),
      entryOf({ providerId: 'openai', modelId: 'c' }),
    ];
    expect(buildUnifiedRail(entries, undefined, ['openai', 'xd'])).toEqual([
      { kind: 'all' },
      { kind: 'provider', providerId: 'openai' },
      { kind: 'provider', providerId: 'xd' },
      { kind: 'provider', providerId: 'anthropic' },
    ]);
  });
});

describe('computeSelectedRowScrollTop(选中行位于 35% 高度)', () => {
  const base = { scrollTop: 0, clientHeight: 400, scrollHeight: 2000, headerInset: 0 };

  it('把选中行的中心对齐到可视区 35%', () => {
    expect(
      computeSelectedRowScrollTop({ ...base, rowTop: 1000, rowBottom: 1044 }),
    ).toEqual({ scrollTop: 882, oversized: false });
  });

  it('列表头部的行夹到 0(不能负滚),尾部的行夹到 scrollHeight - clientHeight', () => {
    expect(computeSelectedRowScrollTop({ ...base, rowTop: 8, rowBottom: 52 }).scrollTop).toBe(0);
    expect(
      computeSelectedRowScrollTop({ ...base, rowTop: 1950, rowBottom: 1994 }).scrollTop,
    ).toBe(1600);
  });

  it('题头实底从可视高度里扣掉:居中位置随之下移半条题头', () => {
    expect(
      computeSelectedRowScrollTop({ ...base, headerInset: 38, rowTop: 1000, rowBottom: 1044 })
        .scrollTop,
    ).toBe(857);
  });

  it('行比可视区还高 → 顶对齐并标 oversized(调用方据此一次收工,防振荡)', () => {
    const result = computeSelectedRowScrollTop({
      ...base,
      clientHeight: 40,
      rowTop: 1000,
      rowBottom: 1080,
    });
    expect(result.oversized).toBe(true);
    expect(result.scrollTop).toBe(1000);
  });

  it('内容不足以滚动时恒返回 0(morph 首帧的极矮容器不会算出负值)', () => {
    expect(
      computeSelectedRowScrollTop({
        scrollTop: 0,
        clientHeight: 12,
        scrollHeight: 12,
        headerInset: 0,
        rowTop: 0,
        rowBottom: 44,
      }).scrollTop,
    ).toBe(0);
  });
});

describe('computeFlyoutPlacement', () => {
  const panel = { top: 100, bottom: 500, left: 400, right: 800 };
  const size = { width: 264, height: 300 };
  const viewport = { width: 1440, height: 900 };

  it('默认贴面板左外侧,顶端跟随锚点行', () => {
    const placement = computeFlyoutPlacement({
      anchor: { top: 150, bottom: 190, left: 410, right: 780 },
      panel,
      size,
      viewport,
    });
    expect(placement.side).toBe('left');
    expect(placement.left).toBe(400 - UNIFIED_FLYOUT_GAP - 264);
    expect(placement.top).toBe(150 - 12);
  });

  it('左边放不下时翻到右侧', () => {
    const placement = computeFlyoutPlacement({
      anchor: { top: 240, bottom: 280, left: 20, right: 380 },
      panel: { ...panel, left: 20, right: 380 },
      size,
      viewport,
    });
    expect(placement.side).toBe('right');
    expect(placement.left).toBe(380 + UNIFIED_FLYOUT_GAP);
  });

  it('垂直钳制在面板内:底部行 → 与面板底对齐,顶部行不高过面板顶(设计稿 flyFinish)', () => {
    const low = computeFlyoutPlacement({
      anchor: { top: 470, bottom: 500, left: 410, right: 780 },
      panel,
      size,
      viewport,
    });
    expect(low.top).toBe(500 - 300);

    const high = computeFlyoutPlacement({
      anchor: { top: 100, bottom: 140, left: 410, right: 780 },
      panel,
      size,
      viewport,
    });
    expect(high.top).toBe(100);
  });

  it('面板贴近屏幕边缘时视口安全区仍兜底', () => {
    const placement = computeFlyoutPlacement({
      anchor: { top: 860, bottom: 880, left: 410, right: 780 },
      panel: { ...panel, top: 400, bottom: 1000 },
      size,
      viewport,
    });
    expect(placement.top).toBe(900 - 300 - 8);
  });

  it('两侧都放不下时仍留在视口内', () => {
    const placement = computeFlyoutPlacement({
      anchor: { top: 240, bottom: 280, left: 10, right: 590 },
      panel: { ...panel, left: 10, right: 590 },
      size,
      viewport: { width: 600, height: 900 },
    });
    expect(placement.left).toBeGreaterThanOrEqual(8);
    expect(placement.left + size.width).toBeLessThanOrEqual(600 - 8 + 1);
  });
});

describe('档位绝对色', () => {
  it('色映射按档位 key 绝对取值 —— 封顶 high 的模型拉满仍是蓝,不是紫', () => {
    expect(effortTierColor('high')).toBe('#3B82F6');
    expect(effortTierColor('max')).toBe('#8B5CF6');
    const cappedTop = ['low', 'medium', 'high'].at(-1) as string;
    expect(effortTierColor(cappedTop)).not.toBe(EFFORT_TIER_COLORS.max);
  });

  it('minimal 与 low 同绿、ultra/persistent 与 max 同紫(规格 §1.3)', () => {
    expect(effortTierColor('minimal')).toBe(effortTierColor('low'));
    expect(effortTierColor('ultra')).toBe(effortTierColor('max'));
    expect(effortTierColor('persistent')).toBe(EFFORT_TIER_COLORS.ultra);
  });

  it('未知档位回落中间档色,不谎报顶档', () => {
    expect(effortTierColor('brand-new-tier')).toBe(EFFORT_TIER_COLORS.medium);
    expect(effortTierColor(null)).toBe(EFFORT_TIER_COLORS.medium);
  });

  it('hexLerp 端点精确、中点插值(输出统一大写,与常量表同形)', () => {
    expect(hexLerp('#000000', '#ffffff', 0)).toBe('#000000');
    expect(hexLerp('#000000', '#ffffff', 1)).toBe('#FFFFFF');
    expect(hexLerp('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(hexLerp('#000000', '#ffffff', 5)).toBe('#FFFFFF');
  });

  it('拖动中的条色在相邻档色之间连续过渡', () => {
    const stops = ['low', 'medium', 'high'];
    expect(effortTierColorAt(stops, 0)).toBe(effortTierColor('low'));
    expect(effortTierColorAt(stops, 1)).toBe(effortTierColor('medium'));
    expect(effortTierColorAt(stops, 0.5)).toBe(
      hexLerp(effortTierColor('low'), effortTierColor('medium'), 0.5),
    );
    expect(effortTierColorAt(stops, 9)).toBe(effortTierColor('high'));
    expect(effortTierColorAt([], 0)).toBe(EFFORT_TIER_COLORS.medium);
  });
});

describe('合并行:行身份 vs wire id', () => {
  const merged = entryOf({
    providerId: 'openai',
    modelId: 'gpt-5.6',
    displayName: 'GPT-5.6',
    candidates: ['claude-code', 'codex'],
    recommended: 'codex',
    nativeAgent: 'codex',
    capabilities: {
      codex: capability('codex', { wireModelId: 'gpt-5.6' }),
      'claude-code': capability('claude-code', { wireModelId: 'chatgpt/gpt-5.6' }),
    },
  });

  it('wireModelIdOf 按引擎取真实要发的 id,缺失回落行身份', () => {
    expect(wireModelIdOf(merged, 'codex')).toBe('gpt-5.6');
    expect(wireModelIdOf(merged, 'claude-code')).toBe('chatgpt/gpt-5.6');
    expect(wireModelIdOf(merged, 'pi')).toBe('gpt-5.6');
  });

  it('entryMatchesModelId 同时认行身份与任一引擎的 wire id', () => {
    expect(entryMatchesModelId(merged, 'gpt-5.6')).toBe(true);
    expect(entryMatchesModelId(merged, 'chatgpt/gpt-5.6')).toBe(true);
    expect(entryMatchesModelId(merged, 'gpt-5.5')).toBe(false);
    expect(entryMatchesModelId(merged, null)).toBe(false);
  });

  it('生效配置带上该引擎的 wireModelId(切引擎即换 wire id)', () => {
    expect(resolveUnifiedRowConfig({ entry: merged }).wireModelId).toBe('gpt-5.6');
    expect(
      resolveUnifiedRowConfig({ entry: merged, engineOverride: 'cc' }).wireModelId,
    ).toBe('chatgpt/gpt-5.6');
    expect(
      resolveFavoriteRowConfig({ entry: merged, item: favoriteOf({ agent: 'cc' }) }).wireModelId,
    ).toBe('chatgpt/gpt-5.6');
  });

  it('老收藏存的是某引擎的 wire id 时仍能认出这一行(升级不丢收藏)', () => {
    const legacy = favoriteOf({
      uid: 'fav-legacy',
      providerId: 'openai',
      modelId: 'chatgpt/gpt-5.6',
      agent: 'cc',
    });
    const sections = buildUnifiedListSections({
      entries: [merged],
      favorites: [legacy],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections[0].kind).toBe('favorites');
    expect(sections[0].rows[0].entry.modelId).toBe('gpt-5.6');
  });
});

describe('默认种子置顶与原生底座排序', () => {
  const seed = entryOf({
    providerId: 'xd',
    modelId: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    group: 'china',
    sortOrder: 9,
  });
  const opus = entryOf({ group: 'anthropic', sortOrder: 1 });
  const gpt = entryOf({
    providerId: 'xd',
    modelId: 'gpt-5.5',
    displayName: 'GPT-5.5',
    group: 'gpt',
    sortOrder: 2,
    candidates: ['claude-code', 'codex'],
    recommended: 'claude-code',
    nativeAgent: 'codex',
    capabilities: {
      'claude-code': capability('claude-code'),
      codex: capability('codex'),
    },
  });

  it('没有「默认」小节:默认推荐改以种子收藏交付,列表只有收藏与供应商分组', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt, seed],
      favorites: [favoriteOf()],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections.every((section) => section.kind === 'favorites' || section.kind === 'group')).toBe(true);
    const grouped = sections.filter((s) => s.kind === 'group').flatMap((s) => s.rows.map((r) => r.entry.modelId));
    expect(grouped).toContain('deepseek-v4-pro');
  });

  it('同引擎视图把原生底座 == 该引擎的行排在仅兼容的行前面', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt],
      favorites: [],
      query: '',
      rail: { kind: 'engine', agent: 'codex' },
    });
    expect(sections.flatMap((s) => s.rows.map((r) => r.entry.modelId))).toEqual(['gpt-5.5']);

    const bothCandidates = entryOf({
      providerId: 'xd',
      modelId: 'claude-opus-5',
      displayName: 'Opus 5',
      group: 'anthropic',
      sortOrder: 1,
      candidates: ['claude-code', 'codex'],
      recommended: 'claude-code',
      nativeAgent: 'claude-code',
      capabilities: {
        'claude-code': capability('claude-code'),
        codex: capability('codex'),
      },
    });
    const mixed = buildUnifiedListSections({
      entries: [bothCandidates, gpt],
      favorites: [],
      query: '',
      rail: { kind: 'engine', agent: 'codex' },
    });
    expect(mixed.flatMap((s) => s.rows.map((r) => r.entry.modelId))).toEqual([
      'gpt-5.5',
      'claude-opus-5',
    ]);
  });

  it('新会话全量视图不按原生底座重排(服务端编排说了算)', () => {
    const sections = buildUnifiedListSections({
      entries: [opus, gpt],
      favorites: [],
      query: '',
      rail: { kind: 'all' },
    });
    expect(sections.flatMap((s) => s.rows.map((r) => r.entry.modelId))).toEqual([
      'claude-opus-5',
      'gpt-5.5',
    ]);
  });
});

describe('收藏锚点只代表当前完整配置', () => {
  const entry = entryOf({
    providerId: 'openai',
    modelId: 'gpt-6',
    candidates: ['codex'],
    recommended: 'codex',
    capabilities: { codex: capability('codex', { wireModelId: 'gpt-6', supportsFastMode: true }) },
  });
  const item = favoriteOf({
    providerId: 'openai',
    modelId: 'gpt-6',
    agent: 'codex',
    effort: 'high',
    fast: true,
  });
  const selected = { providerId: 'openai', modelId: 'gpt-6' };
  const base = { entry, item, selected, agent: 'codex' as const, effort: 'high', fast: true };

  it('同一组合保持选中，关 Fast / 换档 / 换来源 / 换模型 / 换引擎都不冒充收藏', () => {
    expect(favoriteMatchesSelection(base)).toBe(true);
    for (const changed of [
      { fast: false },
      { effort: 'low' },
      { effort: '' },
      { agent: 'claude-code' as const },
      { agent: null },
      { selected: { ...selected, providerId: 'xd' } },
      { selected: { ...selected, providerId: null } },
      { selected: { ...selected, modelId: 'other' } },
    ])
      expect(favoriteMatchesSelection({ ...base, ...changed })).toBe(false);
  });

  it('收藏不支持的引擎不能静默回落后冒充当前收藏', () => {
    expect(favoriteMatchesSelection({ ...base, item: { ...item, agent: 'cc' } })).toBe(false);
  });

  it('同一个归一化模型的 wire id 可以匹配，Fast 仍按该来源能力判断', () => {
    const aliased = { ...entry, modelId: 'normalized-gpt-6' };
    expect(favoriteMatchesSelection({ ...base, entry: aliased })).toBe(true);
    expect(favoriteMatchesSelection({ ...base, agentFastModeCapable: () => false })).toBe(false);
  });
});

describe('Magpie stored model identity', () => {
  function gateway(id: string, legacyEnginePreferenceId?: string) {
    return entryOf({ providerId: 'magpie', modelId: id,
      enginePreferenceId: JSON.stringify(['magpie-route', id]), legacyEnginePreferenceId,
      candidates: ['codex'], recommended: 'codex', nativeAgent: 'codex',
      capabilities: { codex: capability('codex', { wireModelId: id }) } });
  }
  it.each(['favorites', 'recent'] as const)('withholds ambiguous legacy %s without changing stored records', kind => {
    const entries = [gateway('chatgpt/foo'), gateway('foo'), gateway('xai/foo')];
    const favorite = favoriteOf({ providerId: 'magpie', modelId: 'foo', agent: 'codex' });
    const recent = { ...favorite, usedAt: 1 };
    const before = JSON.stringify({ favorite, recent });
    expect(buildUnifiedListSections({ entries, favorites: [favorite], recentModels: [recent], query: '', rail: { kind } })).toEqual([]);
    expect(buildUnifiedListSections({ entries: [entries[1]], favorites: [favorite], recentModels: [recent], query: '', rail: { kind } })).toEqual([]);
    expect(JSON.stringify({ favorite, recent })).toBe(before);
  });
  it('resolves an unambiguous old alias and explicit full prefixed IDs', () => {
    const favorite = favoriteOf({ providerId: 'magpie', modelId: 'foo', agent: 'codex' });
    const prefixed = gateway('chatgpt/foo', 'foo');
    expect(buildUnifiedListSections({ entries: [prefixed], favorites: [favorite], query: '', rail: { kind: 'favorites' } })[0].rows[0].entry).toBe(prefixed);
    expect(buildUnifiedListSections({ entries: [gateway('chatgpt/foo'), gateway('foo')], favorites: [{ ...favorite, modelId: 'chatgpt/foo' }], query: '', rail: { kind: 'favorites' } })[0].rows[0].entry.modelId).toBe('chatgpt/foo');
  });
  it.each(['favorites', 'recent'] as const)('resolves newly saved exact %s identities to the correct wire route', kind => {
    const entries = [gateway('chatgpt/foo'), gateway('foo'), gateway('xai/foo')];
    const favorites = entries.map((entry, i) => favoriteOf({ uid: `fav-${i}`, providerId: 'magpie', modelId: entry.enginePreferenceId!, agent: 'codex' }));
    const recentModels = favorites.map(item => ({ ...item, usedAt: 1 }));
    const rows = buildUnifiedListSections({ entries, favorites, recentModels, query: '', rail: { kind } })[0].rows;
    expect(rows.map(row => row.boundPluginOnly ? null : resolveFavoriteRowConfig({ entry: row.entry, item: row.favorite ?? row.recent! }).wireModelId)).toEqual(entries.map(entry => entry.modelId));
    for (const entry of entries) {
      expect(resolveUnifiedRowConfig({ entry }).storedModelId).toBe(entry.enginePreferenceId);
    }
  });
});

it('shows the wire ID for an unavailable gateway shortcut without rewriting its stored identity', () => {
  const stored = favoriteOf({ modelId: JSON.stringify(['magpie-route', 'chatgpt/foo']) });
  const placeholder = unavailableFavoriteEntry(stored);
  expect(placeholder.displayName).toBe('chatgpt/foo');
  expect(placeholder.modelId).toBe(stored.modelId);
  expect(placeholder.capabilities).toEqual({});
  expect(unavailableFavoriteEntry(favoriteOf({ modelId: 'ordinary' })).displayName).toBe('ordinary');
});

describe('alias identity and saved preferences', () => {
  const original = (id: string) => entryOf({ modelId: id, candidates: ['codex'], recommended: 'codex',
    capabilities: { codex: capability('codex', { wireModelId: id }) } });
  const merged = () => ({ ...original('flash'), aliasEntries: [original('flash'), original('flash-old')] });
  it('reads one-sided legacy values and retains explicit false', () => {
    const row = merged();
    expect(entryModelIds(row)).toEqual(['flash', 'flash-old']);
    expect(entryWireIds(row, 'codex')).toEqual(['flash', 'flash-old']);
    expect(readEntryPreference(row, entryWireIds(row, 'codex'), (_, id) => id === 'flash-old' ? 'high' : undefined)).toBe('high');
    expect(readEntryPreference(row, entryWireIds(row, 'codex'), (_, id) => id === 'flash-old' ? false : undefined)).toBe(false);
    expect(readEntryPreference(row, entryWireIds(row, 'codex'), (_, id) => id === 'flash-old' ? false : true)).toBeUndefined();
  });
  it('matches old IDs and resolves old favorites with their original route', () => {
    const row = merged();
    expect(entryMatchesModelId(row, 'flash-old')).toBe(true);
    const config = resolveFavoriteRowConfig({ entry: row, item: favoriteOf({ modelId: 'flash-old', agent: 'codex', effort: 'high' }) });
    expect(config.wireModelId).toBe('flash-old');
    expect(config.effort).toBe('high');
  });
  it.each(['favorites', 'recent'] as const)('keeps old-ID %s visible through the real list resolver', (kind) => {
    const entry = merged();
    const favorite = favoriteOf({ providerId: entry.providerId, modelId: 'flash-old', agent: 'codex', effort: 'high' });
    const recent = { ...favorite, usedAt: 1 };
    const before = JSON.stringify({ favorite, recent });
    const rows = buildUnifiedListSections({ entries: [entry], favorites: [favorite], recentModels: [recent],
      query: '', rail: { kind } }).flatMap((section) => section.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0].entry).toBe(entry);
    const resolved = rows[0];
    if (resolved.boundPluginOnly) throw new Error('Expected a built-in model shortcut');
    const config = resolveFavoriteRowConfig({ entry: resolved.entry, item: resolved.favorite ?? resolved.recent! });
    expect(config.wireModelId).toBe('flash-old');
    expect(config.effort).toBe('high');
    expect(JSON.stringify({ favorite, recent })).toBe(before);
  });

  it.each(['favorites', 'recent'] as const)('keeps merged-member %s visible via resolveStoredProviderAlias', (kind) => {
    const mergedEntry = entryOf({
      providerId: 'sroute:auto:openai',
      modelId: 'gpt-6-luna',
      candidates: ['codex'],
      recommended: 'codex',
      capabilities: { codex: capability('codex', { wireModelId: 'gpt-6-luna' }) },
    });
    const favorite = favoriteOf({ providerId: 'openai', modelId: 'gpt-6-luna', agent: 'codex', effort: 'high' });
    const recent = { ...favorite, usedAt: 1 };
    const resolveStoredProviderAlias = (providerId: string, modelId: string) =>
      providerId === 'openai' ? { providerId: 'sroute:auto:openai', modelId } : null;
    const memberEntry = entryOf({
      providerId: 'openai',
      modelId: 'gpt-6-luna',
      candidates: ['codex'],
      recommended: 'codex',
      capabilities: { codex: capability('codex', { wireModelId: 'gpt-6-luna' }) },
    });
    const rows = buildUnifiedListSections({
      entries: [mergedEntry, memberEntry],
      favorites: [favorite],
      recentModels: [recent],
      resolveStoredProviderAlias,
      query: '',
      rail: { kind },
    }).flatMap((section) => section.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0].entry).toBe(mergedEntry);
    expect(rows[0].anchor.providerId).toBe('sroute:auto:openai');
    expect(favoriteMatchesSelection({
      entry: mergedEntry,
      item: favorite,
      selected: { providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' },
      agent: 'codex',
      effort: 'high',
      fast: false,
    })).toBe(true);
  });
});
