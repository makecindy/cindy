import { describe, expect, it } from 'vitest';

import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import {
  buildAgentRows,
  buildAuxiliaryRows,
  buildModelRows,
  buildSummary,
  cacheHitRate,
  chartUsageHistoryPayload,
  computeTokenStreak,
  filterUsageHistoryPayload,
  isUsageHistorySingleDay,
  isUsageHistoryEmpty,
  usageRangeDay,
  toUsageDays,
} from '../usageHistoryStats';

const zeroMoney = {
  amount: 0,
  currency: 'USD' as const,
  approximate: false,
  kind: 'actual-cost' as const,
};

function model(over: Partial<UsageHistoryPayload['models'][number]>) {
  return {
    agentKind: 'claude-code' as const,
    model: 'claude-opus-4-8',
    money: zeroMoney,
    estimatedMoney: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    ...over,
  };
}

function payload(over: Partial<UsageHistoryPayload> = {}): UsageHistoryPayload {
  return {
    generatedAt: 0,
    todayKey: '2026-08-22',
    days: [],
    modelDaily: [],
    models: [],
    streak: { current: 0, longest: 0 },
    totals: {
      today: zeroMoney,
      last30Days: zeroMoney,
      last30DaysWithEstimatedValue: zeroMoney,
      last30DaysEstimatedValue: zeroMoney,
      todayTokens: 0,
      last30DaysTokens: 0,
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
    ...over,
  };
}

describe('isUsageHistorySingleDay', () => {
  it('识别 today 与日期钻取范围', () => {
    expect(isUsageHistorySingleDay('today')).toBe(true);
    expect(isUsageHistorySingleDay('day:2026-08-20')).toBe(true);
    expect(isUsageHistorySingleDay('7d')).toBe(false);
  });
});

describe('usageRangeDay', () => {
  it('Today 使用 payload 的日期锚点，和图表点击当天保持同一 selectedDay', () => {
    expect(usageRangeDay('today', '2026-08-22')).toBe('2026-08-22');
    expect(usageRangeDay('today')).toBeNull();
    expect(usageRangeDay('day:2026-08-20', '2026-08-22')).toBe('2026-08-20');
  });
});

describe('cacheHitRate', () => {
  it('输出 token 不进分母 (与逐轮卡片同一公式)', () => {
    expect(
      cacheHitRate({ inputTokens: 100, cacheReadTokens: 300, cacheCreateTokens: 100 }),
    ).toBeCloseTo(0.6);
  });

  it('分母为 0 时返回 null 而不是 0 —— 没有上下文可复用与命中率为零是两回事', () => {
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 })).toBeNull();
  });
});

describe('computeTokenStreak', () => {
  const days = (...keys: string[]) => keys.map((day) => ({ day, tokens: 1000 }));

  it('今日有记录时从今日起算', () => {
    const streak = computeTokenStreak(days('2026-08-20', '2026-08-21', '2026-08-22'), '2026-08-22');
    expect(streak.current).toBe(3);
  });

  it('今日还没跑过时从昨天起算, 不把昨天的连续清零', () => {
    const streak = computeTokenStreak(days('2026-08-20', '2026-08-21'), '2026-08-22');
    expect(streak.current).toBe(2);
  });

  it('昨天与今天都没有记录时 current 归零, longest 仍保留历史最长', () => {
    const streak = computeTokenStreak(
      days('2026-08-01', '2026-08-02', '2026-08-03', '2026-08-10'),
      '2026-08-22',
    );
    expect(streak.current).toBe(0);
    expect(streak.longest).toBe(3);
  });

  it('跨月连续不断档', () => {
    const streak = computeTokenStreak(days('2026-07-30', '2026-07-31', '2026-08-01'), '2026-08-01');
    expect(streak).toEqual({ current: 3, longest: 3 });
  });

  it('无任何活跃日时返回 0/0', () => {
    expect(computeTokenStreak([], '2026-08-22')).toEqual({ current: 0, longest: 0 });
  });
});

describe('toUsageDays', () => {
  it('丢掉没有 token 的日子 (只有金额没有 token 的历史日不算活跃)', () => {
    const rows = toUsageDays(
      payload({
        days: [
          { day: '2026-08-21', money: zeroMoney, tokens: 0 },
          { day: '2026-08-22', money: zeroMoney, tokens: 500 },
        ],
      }),
    );
    expect(rows).toEqual([{ day: '2026-08-22', tokens: 500 }]);
  });

  it('旧快照缺 tokens 字段时按 0 兜底, 不会 NaN', () => {
    const rows = toUsageDays(payload({ days: [{ day: '2026-08-22', money: zeroMoney }] }));
    expect(rows).toEqual([]);
  });
});

describe('buildModelRows', () => {
  it('按 token 降序并给出占比', () => {
    const rows = buildModelRows(
      payload({
        models: [
          model({ model: 'haiku', inputTokens: 100 }),
          model({ model: 'opus', inputTokens: 900 }),
        ],
      }),
    );
    expect(rows.map((r) => r.model)).toEqual(['opus', 'haiku']);
    expect(rows[0].share).toBeCloseTo(0.9);
  });

  it('同一模型的 api / subscription 两个计费维度合并成一行', () => {
    const rows = buildModelRows(
      payload({
        models: [
          model({ model: 'claude-opus-4-8', inputTokens: 100, cacheReadTokens: 300 }),
          model({ model: 'claude-opus-4-8', inputTokens: 50, outputTokens: 20 }),
        ],
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toBe(470);
    expect(rows[0].inputTokens).toBe(150);
    expect(rows[0].share).toBe(1);
    expect(rows[0].cacheHitRate).toBeCloseTo(300 / 450);
  });

  it('同名模型跨 agent 分成两行 (网关模型 id 可能撞名)', () => {
    const rows = buildModelRows(
      payload({
        models: [
          model({ agentKind: 'claude-code', model: 'gpt-5.5', inputTokens: 10 }),
          model({ agentKind: 'codex', model: 'gpt-5.5', inputTokens: 20 }),
        ],
      }),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
});

describe('actual gateway ACP costs', () => {
  const actualMoney = {
    amount: 0.25,
    currency: 'USD' as const,
    approximate: false,
    kind: 'actual-cost' as const,
  };
  const zero = { ...actualMoney, amount: 0 };

  it('keeps actual costs distinct from reference estimates through range filtering', () => {
    const actualRow = {
      day: '2026-08-22',
      agentKind: 'acp' as const,
      model: 'gateway-model',
      providerId: 'acp-plugin:dsh:cli',
      acpHasEstimate: false,
      acpMissingPrice: false,
      money: actualMoney,
      apiMoney: actualMoney,
      subscriptionEstimateMoney: { ...actualMoney, amount: 0, approximate: true, kind: 'value-estimate' as const },
      tokens: 1100,
      inputTokens: 1000,
      outputTokens: 100,
    };
    const estimate = { ...actualMoney, amount: 0.5, approximate: true, kind: 'value-estimate' as const };
    const history = payload({
      modelDaily: [
        actualRow,
        { ...actualRow, model: 'estimate-model', acpHasEstimate: true, money: estimate,
          apiMoney: zero, subscriptionEstimateMoney: estimate },
      ],
      models: [model({
        agentKind: 'acp', model: 'gateway-model', providerId: 'acp-plugin:dsh:cli',
        money: actualMoney, estimatedMoney: null, inputTokens: 1000, outputTokens: 100,
      })],
    });
    const filtered = filterUsageHistoryPayload(history, 'today')!;
    expect(filtered.models).toEqual([
      expect.objectContaining({ model: 'gateway-model', money: actualMoney, acpMissingPrice: false }),
      expect.objectContaining({ model: 'estimate-model', estimatedMoney: estimate, acpMissingPrice: false }),
    ]);
    const rows = buildModelRows({ ...filtered, models: [filtered.models[0]!] });
    expect(rows[0]).toMatchObject({ actualCost: actualMoney, acpMissingPrice: false });
    expect(rows[0].estimate).toBeNull();
  });

  it('keeps partial-pricing warnings alongside actual costs', () => {
    const partialRow = {
      day: '2026-08-22',
      agentKind: 'acp' as const,
      model: 'partial-model',
      providerId: 'acp-plugin:dsh:cli',
      acpHasEstimate: false,
      acpMissingPrice: true,
      money: actualMoney,
      apiMoney: actualMoney,
      subscriptionEstimateMoney: { ...actualMoney, amount: 0, approximate: true, kind: 'value-estimate' as const },
      tokens: 1100,
      inputTokens: 1000,
      outputTokens: 100,
    };
    const history = payload({
      modelDaily: [partialRow],
      models: [model({
        agentKind: 'acp', model: 'partial-model', providerId: 'acp-plugin:dsh:cli',
        money: actualMoney, estimatedMoney: null, acpMissingPrice: true, inputTokens: 1000, outputTokens: 100,
      })],
    });
    const filtered = filterUsageHistoryPayload(history, 'today')!;
    expect(filtered.models[0]).toMatchObject({ acpMissingPrice: true, money: actualMoney });
    expect(buildModelRows(filtered)[0]).toMatchObject({
      actualCost: actualMoney,
      acpMissingPrice: true,
    });
  });

  it('keeps fully discounted zero actual costs priced through range filtering', () => {
    const zeroActual = { ...actualMoney, amount: 0 };
    const zeroEstimate = { ...actualMoney, amount: 0, approximate: true, kind: 'value-estimate' as const };
    const row = {
      day: '2026-08-22',
      agentKind: 'acp' as const,
      model: 'discounted-model',
      providerId: 'acp-plugin:dsh:cli',
      acpHasEstimate: false,
      acpMissingPrice: false,
      money: zeroActual,
      apiMoney: zeroActual,
      subscriptionEstimateMoney: zeroEstimate,
      tokens: 1100,
      inputTokens: 1000,
      outputTokens: 100,
    };
    const filtered = filterUsageHistoryPayload(payload({ modelDaily: [row] }), 'today')!;
    expect(filtered.modelDaily[0]).toMatchObject({ acpMissingPrice: false });
    expect(filtered.models[0]).toMatchObject({ acpMissingPrice: false, money: zeroActual });
    expect(buildModelRows(filtered)[0]).toMatchObject({
      actualCost: zeroActual,
      acpMissingPrice: false,
    });
  });
});

describe('buildAgentRows', () => {
  const sample = payload({
    todayKey: '2026-08-22',
    models: [
      model({ agentKind: 'claude-code', model: 'opus', inputTokens: 100, cacheReadTokens: 900 }),
      model({ agentKind: 'claude-code', model: 'haiku', inputTokens: 100, cacheReadTokens: 100 }),
      model({ agentKind: 'codex', model: 'gpt-5.5', inputTokens: 800, cacheReadTokens: 200 }),
    ],
    modelDaily: [
      {
        day: '2026-08-22',
        agentKind: 'claude-code',
        model: 'opus',
        money: zeroMoney,
        apiMoney: zeroMoney,
        subscriptionEstimateMoney: zeroMoney,
        tokens: 320,
      },
      {
        day: '2026-08-21',
        agentKind: 'codex',
        model: 'gpt-5.5',
        money: zeroMoney,
        apiMoney: zeroMoney,
        subscriptionEstimateMoney: zeroMoney,
        tokens: 999,
      },
    ],
  });

  it('modelCount 不把同一模型的两个计费维度数成两个', () => {
    const rows = buildAgentRows(
      payload({
        models: [
          model({ agentKind: 'codex', model: 'gpt-5.5', inputTokens: 100 }),
          model({ agentKind: 'codex', model: 'gpt-5.5', inputTokens: 200 }),
        ],
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].modelCount).toBe(1);
    expect(rows[0].tokens).toBe(300);
  });

  it('按 agent 合并模型并数出模型个数', () => {
    const rows = buildAgentRows(sample);
    const claude = rows.find((r) => r.agentKind === 'claude-code');
    expect(claude?.modelCount).toBe(2);
    expect(claude?.tokens).toBe(1200);
  });

  it('命中率分子分母各自加总, 不是对各模型命中率取平均', () => {
    const claude = buildAgentRows(sample).find((r) => r.agentKind === 'claude-code');
    expect(claude?.cacheHitRate).toBeCloseTo(1000 / 1200);
  });

  it('today 只统计 todayKey 当天的行', () => {
    const rows = buildAgentRows(sample);
    expect(rows.find((r) => r.agentKind === 'claude-code')?.todayTokens).toBe(320);
    expect(rows.find((r) => r.agentKind === 'codex')?.todayTokens).toBe(0);
  });
});

describe('buildSummary / isUsageHistoryEmpty', () => {
  it('token 总量直接取 payload.totals', () => {
    const summary = buildSummary(
      payload({
        totals: {
          today: zeroMoney,
          last30Days: zeroMoney,
          last30DaysWithEstimatedValue: zeroMoney,
          last30DaysEstimatedValue: zeroMoney,
          todayTokens: 1234,
          last30DaysTokens: 56789,
        },
      }),
    );
    expect(summary.todayTokens).toBe(1234);
    expect(summary.last30DaysTokens).toBe(56789);
  });

  it('payload 为 null 时给出全零快照而不是抛错', () => {
    expect(buildSummary(null)).toEqual({
      todayTokens: 0,
      last30DaysTokens: 0,
      streak: { current: 0, longest: 0 },
      cacheHitRate: null,
      modelCount: 0,
    });
    expect(isUsageHistoryEmpty(null)).toBe(true);
  });

  it('有 token 记录时不算空', () => {
    expect(isUsageHistoryEmpty(payload({ models: [model({ inputTokens: 10 })] }))).toBe(false);
  });
});

describe('filterUsageHistoryPayload', () => {
  const daily = (over: Partial<UsageHistoryPayload['modelDaily'][number]>) => ({
    day: '2026-08-22',
    agentKind: 'codex' as const,
    model: 'gpt-5.5',
    money: zeroMoney,
    apiMoney: zeroMoney,
    subscriptionEstimateMoney: zeroMoney,
    tokens: 0,
    ...over,
  });

  const source = payload({
    days: [
      { day: '2026-08-10', money: zeroMoney, tokens: 300 },
      { day: '2026-08-20', money: zeroMoney, tokens: 60 },
      { day: '2026-08-22', money: zeroMoney, tokens: 120 },
    ],
    modelDaily: [
      daily({
        day: '2026-08-10',
        agentKind: 'claude-code',
        model: 'opus',
        tokens: 300,
        inputTokens: 300,
      }),
      daily({ day: '2026-08-20', tokens: 60, inputTokens: 50, outputTokens: 10 }),
      daily({ day: '2026-08-22', tokens: 120, inputTokens: 100, outputTokens: 20 }),
    ],
  });

  it('keeps explicitly reported zero ACP usage in the selected range', () => {
    const history = payload({
      modelDaily: [daily({ agentKind: 'acp', model: 'reported-zero' })],
    });
    const filtered = filterUsageHistoryPayload(history, 'today');
    expect(buildModelRows(filtered)).toEqual([
      expect.objectContaining({ agentKind: 'acp', model: 'reported-zero', tokens: 0 }),
    ]);
    expect(buildModelRows(filterUsageHistoryPayload(history, 'day:2026-08-20'))).toEqual([]);
  });

  it('按选择的窗口过滤并重新聚合模型与统计值', () => {
    const result = filterUsageHistoryPayload(source, '7d');
    expect(result?.days.map((row) => row.day)).toEqual(['2026-08-20', '2026-08-22']);
    expect(result?.models).toHaveLength(1);
    expect(result?.models[0]).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-5.5',
      inputTokens: 150,
      outputTokens: 30,
    });
    expect(result?.totals).toMatchObject({ todayTokens: 120, last30DaysTokens: 180 });
  });

  it('选中热力图中的历史日时只保留该日并把它作为统计锚点', () => {
    const result = filterUsageHistoryPayload(source, 'day:2026-08-20');
    expect(result?.todayKey).toBe('2026-08-20');
    expect(result?.days.map((row) => row.day)).toEqual(['2026-08-20']);
    expect(result?.modelDaily.map((row) => row.day)).toEqual(['2026-08-20']);
    expect(result?.totals.todayTokens).toBe(60);
    expect(result?.totals.last30DaysTokens).toBe(60);
    expect(result?.streak).toEqual({ current: 1, longest: 1 });
  });

  it('resolves the relative range once and retains nonpositive daily rows in order', () => {
    const selected = [
      daily({ day: '2026-08-16', tokens: 8 }),
      daily({ model: 'legacy-negative', tokens: -4 }),
      daily({ agentKind: 'acp', model: 'reported-zero' }),
      daily({ tokens: 6 }),
    ];
    const history = payload({
      modelDaily: [
        daily({ day: '2026-08-15', tokens: 99 }),
        ...selected,
        daily({ day: '2026-08-23', tokens: 100 }),
      ],
    });

    const getMonth = Date.prototype.getMonth;
    let dateShifts = 0;
    try {
      Date.prototype.getMonth = function (this: Date) {
        dateShifts += 1;
        return getMonth.call(this);
      };
      const result = filterUsageHistoryPayload(history, '7d')!;
      expect(dateShifts).toBe(1);
      expect(result.modelDaily).toEqual(selected);
      selected.forEach((row, index) => expect(result.modelDaily[index]).toBe(row));
      expect(result.totals.todayTokens).toBe(2);
      expect(result.totals.last30DaysTokens).toBe(14);
      expect(result.models.map((row) => row.model)).toEqual(['gpt-5.5', 'reported-zero']);
    } finally {
      Date.prototype.getMonth = getMonth;
    }
  });

  it('图表保留固定窗口，不随表格筛选范围变化', () => {
    const result = chartUsageHistoryPayload(source);
    expect(result?.modelDaily.map((row) => row.day)).toEqual([
      '2026-08-10',
      '2026-08-20',
      '2026-08-22',
    ]);
    expect(result?.days.map((row) => row.day)).toEqual(source.days.map((row) => row.day));
  });
});


it('shows auxiliary purposes in the selected range with their share of all tokens', () => {
  const day = (date: string, source: string, tokens: number, requests: number) => ({
    day: date, source, requestCount: requests, agentKind: 'auxiliary' as const, model: 'same-model',
    providerId: 'provider', tokens, money: zeroMoney, apiMoney: zeroMoney, subscriptionEstimateMoney: zeroMoney,
  });
  const history = payload({ modelDaily: [day('2026-08-22', 'title', 10, 1),
    day('2026-08-22', 'title', 20, 2), day('2026-08-21', 'voice-refinement', 70, 1),
    { ...day('2026-08-22', 'unused', 70, 1), agentKind: 'codex' }],
    models: [model({ agentKind: 'auxiliary', model: 'same-model', inputTokens: 100 }),
      model({ agentKind: 'codex', model: 'same-model', inputTokens: 70 })] });
  const today = filterUsageHistoryPayload(history, 'today');
  expect(buildAuxiliaryRows(today)).toEqual([{ source: 'title', tokens: 30, requests: 3, share: 0.3,
    models: ['same-model · provider'] }]);
  const agents = buildAgentRows(history);
  expect(agents.map(row => row.agentKind)).toEqual(['codex']);
  expect(agents[0].share).toBe(1);
  expect(buildModelRows(history).find(row => row.agentKind === 'auxiliary')?.tokens).toBe(100);
});
