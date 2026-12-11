import { describe, it, expect } from 'vitest';

import {
  resolveEffort,
  resolveRequestedEffort,
  resolveRemoteSwitchEffort,
  composeAtomicModelSelection,
  resolveIntentReselectEffort,
  resolveProviderSwitchEffort,
  clampEffortToSupported,
  defaultEffortForCapabilities,
  nearestSupportedEffort,
  orderEffortsForDisplay,
} from '../effortResolution.js';
import type { Effort } from '../types.js';

describe('orderEffortsForDisplay', () => {
  it('keeps provider-defined order when the list includes a level with no known rank', () => {
    const efforts = ['high', 'adaptive', 'low'] as const;
    expect(orderEffortsForDisplay(efforts)).toEqual(efforts);
  });

  it('orders known tiers without adding missing levels or rewriting ids', () => {
    expect(orderEffortsForDisplay(['ultra', 'max', 'minimal', 'xhigh']))
      .toEqual(['minimal', 'xhigh', 'max', 'ultra']);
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

  it('defaultEffort 为 null → 落 efforts 首档', () => {
    expect(
      resolveEffort({
        efforts: ['low', 'high'],
        defaultEffort: null,
        activeEffort: 'medium',
      }),
    ).toBe('low');
  });
});

describe('resolveEffort —— defaultEffort 兜底校验(catalog 病态数据防御)', () => {
  it('defaultEffort 不在 efforts 内 → 落 efforts 首档,不返回非法档', () => {
    expect(
      resolveEffort({ efforts: ['minimal', 'low', 'medium'], defaultEffort: 'high', activeEffort: 'xhigh' }),
    ).toBe('minimal');
  });
  it('defaultEffort 缺失 → 落 efforts 首档,不落幽灵 high', () => {
    expect(
      resolveEffort({ efforts: ['minimal', 'low'], defaultEffort: null, activeEffort: 'xhigh' }),
    ).toBe('minimal');
  });
});

describe('resolveRequestedEffort —— 面板/收藏显式档 vs 本端再查目录', () => {
  const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];

  it('目录查空时保留显式档,不落 resolveEffort 的占位 low', () => {
    expect(
      resolveRequestedEffort({
        requested: 'high',
        efforts: [],
        defaultEffort: null,
        activeEffort: 'low',
        providerEffort: 'low',
      }),
    ).toBe('high');
  });

  it('目录支持该档 → 用显式档,压过记忆/当前档', () => {
    expect(
      resolveRequestedEffort({
        requested: 'high',
        efforts: EFFORTS,
        defaultEffort: 'low',
        activeEffort: 'low',
        providerEffort: 'low',
      }),
    ).toBe('high');
  });

  it('目录非空但不含显式档 → 回落 resolveEffort,不硬塞', () => {
    expect(
      resolveRequestedEffort({
        requested: 'xhigh',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        activeEffort: 'low',
      }),
    ).toBe('low');
  });

  it('没有显式档 → 与 resolveEffort 同结果', () => {
    expect(
      resolveRequestedEffort({
        efforts: EFFORTS,
        defaultEffort: 'medium',
        activeEffort: 'low',
      }),
    ).toBe('low');
  });
});

describe('composeAtomicModelSelection —— 点选快照不能把 UI 占位写进运行时', () => {
  it.each([
    {
      name: '有档 + 支持 Fast:原样带上 high 和 Fast',
      args: {
        efforts: ['low', 'medium', 'high'] as const,
        effort: 'high',
        fastSupported: true,
        requestedFast: true,
      },
      want: { effort: 'high', fastMode: true },
    },
    {
      name: '有档但不支持 Fast:Fast 必须关,不能带着上一个模型的插队状态',
      args: {
        efforts: ['low', 'medium', 'high'] as const,
        effort: 'high',
        fastSupported: false,
        requestedFast: true,
      },
      want: { effort: 'high', fastMode: false },
    },
    {
      name: '无档本地/BYOM:effort 写 null 而不是 UI 占位 low',
      args: {
        efforts: [] as const,
        effort: 'low',
        fastSupported: false,
        requestedFast: false,
      },
      want: { effort: null, fastMode: false },
    },
    {
      name: '无档但 resolveEffort 给了 high 占位:仍然 null,避免胶囊显示 thinking high',
      args: {
        efforts: [] as const,
        effort: 'high',
        fastSupported: false,
        requestedFast: true,
      },
      want: { effort: null, fastMode: false },
    },
    {
      name: '收藏 Fast 关:显式 false 压过记忆里的开',
      args: {
        efforts: ['high'] as const,
        effort: 'high',
        fastSupported: true,
        requestedFast: false,
      },
      want: { effort: 'high', fastMode: false },
    },
  ])('$name', ({ args, want }) => {
    expect(composeAtomicModelSelection(args)).toEqual(want);
  });

  it('目录暂缺时 resolveRequestedEffort 保住 high；传空 efforts 进原子快照则按无档写 null',
    () => {
      const requested = resolveRequestedEffort({
        requested: 'high',
        efforts: [],
        defaultEffort: null,
        activeEffort: 'low',
      });
      expect(requested).toBe('high');
      expect(
        composeAtomicModelSelection({
          efforts: [],
          effort: requested,
          fastSupported: false,
          requestedFast: false,
        }),
      ).toEqual({ effort: null, fastMode: false });
    },
  );
});

describe('resolveIntentReselectEffort —— 意图期改选不把空串回落成旧 high', () => {
  it('空串 = 目标明确无档,不继承旧意图 high', () => {
    expect(resolveIntentReselectEffort('', 'high')).toBeUndefined();
  });

  it('非空新档压过旧意图', () => {
    expect(resolveIntentReselectEffort('medium', 'high')).toBe('medium');
  });

  it('调用方没给新档 → 才继承旧意图', () => {
    expect(resolveIntentReselectEffort(undefined, 'high')).toBe('high');
  });

  it('两边都空 → 不传 override', () => {
    expect(resolveIntentReselectEffort(undefined, undefined)).toBeUndefined();
    expect(resolveIntentReselectEffort('', '')).toBeUndefined();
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

describe('clampEffortToSupported —— 未门控入口按模型能力 clamp(issue #456)', () => {
  const XHIGH_MODEL: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];
  const ULTRA_MODEL: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

  it('模型支持该档 → 原样保留,不降级(保 #352)', () => {
    expect(clampEffortToSupported('ultra', ULTRA_MODEL)).toBe('ultra');
    expect(clampEffortToSupported('max', ULTRA_MODEL)).toBe('max');
    expect(clampEffortToSupported('high', XHIGH_MODEL)).toBe('high');
  });

  it('超额档(gpt-5.5 + max/ultra)→ clamp 到最高兼容档 xhigh', () => {
    expect(clampEffortToSupported('max', XHIGH_MODEL)).toBe('xhigh');
    expect(clampEffortToSupported('ultra', XHIGH_MODEL)).toBe('xhigh');
  });

  it('clamp 到「rank ≤ 请求档」的最高受支持档(跳过缺失中间档)', () => {
    const SPARSE: readonly Effort[] = ['low', 'high'];
    expect(clampEffortToSupported('xhigh', SPARSE)).toBe('high');
    expect(clampEffortToSupported('medium', SPARSE)).toBe('low');
  });

  it('请求档低于全部受支持档 → 最低受支持档(floor,绝不上调到模型默认,#456 review)', () => {
    expect(clampEffortToSupported('minimal', XHIGH_MODEL)).toBe('low');
    expect(clampEffortToSupported('minimal', ['medium', 'high', 'xhigh'])).toBe('medium');
    expect(clampEffortToSupported('low', ['high', 'xhigh'])).toBe('high');
  });

  it('efforts 空/缺失 → 原样透传(模型未声明门控,no-break)', () => {
    expect(clampEffortToSupported('ultra', [])).toBe('ultra');
    expect(clampEffortToSupported('max', undefined)).toBe('max');
  });

  it('effort 为空(null/undefined/空串)→ 原样返回(留空 = 不改,不被 clamp 上调)', () => {
    expect(clampEffortToSupported(undefined, XHIGH_MODEL)).toBeUndefined();
    expect(clampEffortToSupported(null, XHIGH_MODEL)).toBeNull();
    expect(clampEffortToSupported('', XHIGH_MODEL)).toBe('');
  });
});

describe('resolveRemoteSwitchEffort —— 远程切模时目录未知不据占位档', () => {
  it('目录未知(efforts 空)→ 保留会话当前档,不拿占位 low', () => {
    expect(resolveRemoteSwitchEffort({ efforts: [], requested: 'low', currentEffort: 'max' })).toBe(
      'max',
    );
  });

  it('目录已知 → 用解析出的目标档(真固定档模型仍会被下游 clamp 成 null 轴)', () => {
    expect(
      resolveRemoteSwitchEffort({ efforts: ['low', 'high'], requested: 'high', currentEffort: 'max' }),
    ).toBe('high');
  });
});

describe('persistent 推理档位', () => {
  it('排在 ultra 之后，且永不被 defaultEffortForCapabilities 自动选作默认档', () => {
    expect(orderEffortsForDisplay(['persistent', 'ultra', 'high', 'low'])).toEqual([
      'low',
      'high',
      'ultra',
      'persistent',
    ]);
    expect(
      defaultEffortForCapabilities(['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent']),
    ).toBe('medium');
    expect(defaultEffortForCapabilities(['ultra', 'persistent'])).toBe('ultra');
    expect(defaultEffortForCapabilities(['persistent'])).toBe('persistent');
  });

  it('不支持 persistent 的模型平滑降级到 ultra / max / xhigh', () => {
    expect(clampEffortToSupported('persistent', ['low', 'medium', 'high', 'xhigh', 'ultra'])).toBe(
      'ultra',
    );
    expect(clampEffortToSupported('persistent', ['low', 'medium', 'high', 'max'])).toBe('max');
    expect(clampEffortToSupported('persistent', ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
    expect(nearestSupportedEffort('persistent', ['low', 'high', 'ultra'])).toBe('ultra');
    expect(nearestSupportedEffort('persistent', ['low', 'high', 'max'])).toBe('max');
    expect(nearestSupportedEffort('persistent', ['low', 'high', 'xhigh'])).toBe('xhigh');
  });
});
