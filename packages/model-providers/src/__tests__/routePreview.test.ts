/**
 * 候选摊平与榜单对齐：这两层都在回答“本机到底能用什么”，错一条就会把
 * 用户关掉的模型、承诺不了的档位、未知的成本带进派单决策。
 */
import { describe, expect, it } from 'vitest';

import {
  arenaCostCentsFor,
  arenaScoreFor,
  buildLeaderboard,
  candidatesFromProviders,
  capabilitiesForRoute,
  normalizeEffort,
  planTask,
  routableRoutes,
  type ProviderDirectoryEntry,
} from '../index.js';

const providers = (overrides: ProviderDirectoryEntry[] = []): ProviderDirectoryEntry[] => [
  {
    id: 'opencode-go',
    connected: true,
    models: {
      pi: [
        { id: 'deepseek-v4.1-flash', efforts: ['low', 'high', 'max'] },
        { id: 'mimo-v2.6-flash', efforts: ['high'] },
      ],
    },
  },
  ...overrides,
];

describe('候选摊平', () => {
  it('停用的供应商、停用的模型不进候选', () => {
    const { candidates } = candidatesFromProviders([
      { ...providers()[0], suspended: true },
      {
        id: 'codex-local',
        connected: true,
        models: { codex: [{ id: 'gpt-6.2-sol', efforts: ['high'], disabled: true }] },
      },
    ], 'code');
    expect(candidates).toEqual([]);
  });

  it('合并别名、已移除的供应商、没有该运行时的供应商都不进候选', () => {
    const models = { pi: [{ id: 'deepseek-v4.1-flash', efforts: ['max'] }] };
    const { candidates } = candidatesFromProviders([
      { id: 'alias', connected: true, subscriptionPoolAlias: true, models },
      { id: 'gone', connected: true, removed: true, models },
      { id: 'no-runtime', connected: true, routing: { codex: {} }, models },
    ], 'code');
    expect(candidates).toEqual([]);
  });

  it('非 agent 运行时的条目（图像/视频/语音）不进候选', () => {
    const { candidates } = candidatesFromProviders([
      { id: 'p', connected: true, models: {
        pi: [{ id: 'chat-model', efforts: ['high'] }],
        image: [{ id: 'img-model', efforts: ['high'] }],
      } },
    ], 'code');
    expect(candidates.map((c) => `${c.engine}/${c.model}`)).toEqual(['pi/chat-model']);
  });

  it('非聊天模型（embedding 等）即使挂了推理档也不进候选', () => {
    const { candidates } = candidatesFromProviders([
      { id: 'p', connected: true, models: { pi: [
        { id: 'chat', efforts: ['high'], mode: 'chat' },
        { id: 'embed', efforts: ['high'], mode: 'embedding' },
      ] } },
    ], 'code');
    expect(candidates.map((c) => c.model)).toEqual(['chat']);
    // responses 也是对话模式，不能被误伤
    const responses = candidatesFromProviders([
      { id: 'p', connected: true, models: { codex: [{ id: 'r', efforts: ['high'], mode: 'responses' }] } },
    ], 'code');
    expect(responses.candidates.map((c) => c.model)).toEqual(['r']);
  });

  it('已退役的模型不进候选', () => {
    const { candidates } = candidatesFromProviders([
      { id: 'p', connected: true, models: { pi: [{ id: 'old', efforts: ['high'], status: 'retired' }] } },
    ], 'code');
    expect(candidates).toEqual([]);
  });

  it('需要付费开通的条目不当可执行路线', () => {
    const { candidates } = candidatesFromProviders([
      { id: 'p', connected: true, models: { pi: [{ id: 'locked', efforts: ['high'], availability: 'requires_payment' }] } },
    ], 'code');
    expect(candidates).toEqual([]);
  });

  it('没声明推理档的模型不补默认档', () => {
    const { candidates, catalog } = candidatesFromProviders([
      { id: 'p', connected: true, models: { pi: [{ id: 'x', efforts: [] }, { id: 'y', effortsUnknown: true, efforts: ['high'] }] } },
    ], 'code');
    expect(candidates).toEqual([]);
    expect(catalog.get(JSON.stringify(['pi', 'p', 'x']))).toBeUndefined();
  });

  it('每条路线带自己的能力，而不是抄任务要求', () => {
    const { candidates } = candidatesFromProviders([
      { id: 'p', connected: true, models: { acp: [{ id: 'remote', efforts: ['high'] }] } },
    ], 'code');
    expect(candidates[0]?.capabilities).toEqual(['text']);
    expect(capabilitiesForRoute('pi')).toContain('terminal');
  });

  it('成本按每条路线自己的 Arena 中位价，未知就留空', () => {
    const { candidates } = candidatesFromProviders(providers(), 'code');
    const flash = candidates.find((item) => item.model === 'deepseek-v4.1-flash' && item.effort === 'high');
    const unknown = candidatesFromProviders([
      { id: 'p', connected: true, models: { pi: [{ id: 'no-arena-row', efforts: ['high'] }] } },
    ], 'code').candidates[0];
    expect(flash?.costSource).toBe('arena-median');
    expect(unknown?.costCeilingCents).toBeUndefined();
    expect(unknown?.costSource).toBe('arena-median');
  });

  it('调用方给实测成本时覆盖参考价', () => {
    const { candidates } = candidatesFromProviders(providers(), 'code', { costPerTaskCents: 3 });
    expect(candidates.every((item) => item.costCeilingCents === 3 && item.costSource === 'measured')).toBe(true);
  });
});

describe('唯一准入投影', () => {
  it('候选与榜单取自同一份投影：候选里有的，榜单一定也能标出来', () => {
    const directory = providers();
    const routes = routableRoutes(directory);
    const { candidates } = candidatesFromProviders(directory, 'code');
    const routeKeys = new Set(routes.flatMap((route) => route.efforts.map((e) => `${route.engine}|${route.provider}|${route.model}|${e}`)));
    expect(candidates.length).toBe(routeKeys.size);
    for (const candidate of candidates) {
      expect(routeKeys.has(`${candidate.engine}|${candidate.provider}|${candidate.model}|${candidate.effort}`)).toBe(true);
    }
  });
});

describe('榜与档位对齐', () => {
  it('档位名两边写法不同也能对上', () => {
    expect(normalizeEffort('xHigh')).toBe('xhigh');
    expect(normalizeEffort('Max')).toBe('max');
    expect(normalizeEffort(null)).toBeNull();
  });

  it('榜上没写档位的行，本机任何可执行档位都算可用', () => {
    // Hy4 / MiMo 这类行评的是模型本身，没有档位主张。
    const board = buildLeaderboard(
      [{ engine: 'pi', provider: 'opencode-go', model: 'hy4-preview', efforts: ['max'] }],
      'code',
      { onlyAvailable: true },
    );
    expect(board.rows.length).toBe(1);
    expect(board.rows[0]?.routes).toEqual([{ engine: 'pi', provider: 'opencode-go', effort: 'max' }]);
  });

  it('目录里没声明档位的路线不替任何带档位的行背书', () => {
    const board = buildLeaderboard(
      [{ engine: 'claude-code', provider: 'anthropic', model: 'anthropic/claude-opus-5-5', efforts: [] }],
      'code',
      { onlyAvailable: true },
    );
    expect(board.rows.every((row) => row.routes.length === 0)).toBe(true);
  });

  it('本机只有 High 时，同名模型的 Max 那行不算可用', () => {
    const board = buildLeaderboard(
      [{ engine: 'claude-code', provider: 'anthropic', model: 'anthropic/claude-opus-5-5', efforts: ['high'] }],
      'code',
      { onlyAvailable: true },
    );
    const cells = board.rows.map((row) => `${row.effort}`);
    expect(cells).toEqual(['High']);
    expect(board.rows[0]?.routes.map((route) => route.effort)).toEqual(['high']);
  });

  it('成本上限只高估：档位对不上时取该模型最贵的一行', () => {
    const exact = arenaCostCentsFor('gpt-6.2-sol', 'high');
    const fallback = arenaCostCentsFor('gpt-6.2-sol', 'nonexistent-tier');
    expect(exact).toBeTypeOf('number');
    expect(fallback).toBeTypeOf('number');
    expect(fallback as number).toBeGreaterThanOrEqual(exact as number);
  });
});

describe('分数与成本按档位/分榜取', () => {
  it('档位对得上就用那一行', () => {
    const max = arenaScoreFor('anthropic/claude-opus-5-5', 'code', 'max');
    const high = arenaScoreFor('anthropic/claude-opus-5-5', 'code', 'high');
    expect(max?.source).toContain(':Max');
    expect(high?.source).toContain(':High');
    expect(high?.index).toBeLessThan(max?.index as number);
  });

  it('回退先挑可比行：本机 high 有 High 行就不用 Max 行判达标', () => {
    // claude-opus-5-5 在 Code 榜有 Max 与 High 两行。
    const high = arenaScoreFor('anthropic/claude-opus-5-5', 'code', 'high');
    expect(high?.source).toContain(':High');
    // 本机 medium 没有不可比的行 → 只能借用更弱的 Low 行；这里没有 Low 行，判无分。
    expect(arenaScoreFor('anthropic/claude-opus-5-5', 'code', 'low')).toBeNull();
  });

  it('只许保守借用：本机档位更弱时不给分', () => {
    // gpt-6.2-sol 只有 Max 一行：本机跑 max 可以（同档），跑 high 不能拿 Max 的成绩。
    expect(arenaScoreFor('gpt-6.2-sol', 'code', 'max')?.index).toBe(1258);
    expect(arenaScoreFor('gpt-6.2-sol', 'code', 'high')).toBeNull();
  });

  it('成本取任务自己的榜：文档任务的数不等于代码任务', () => {
    const code = arenaCostCentsFor('gpt-6.2-sol', 'max', 'code');
    const document = arenaCostCentsFor('gpt-6.2-sol', 'max', 'document');
    const chat = arenaCostCentsFor('gpt-6.2-sol', 'max', 'qa');
    expect(new Set([code, document, chat]).size).toBe(3);
  });
});

describe('试算的验收口径', () => {
  it('界面给的一句话验收不会被当机器验收：验收成本要算进去', () => {
    const providers = [{
      id: 'opencode-go',
      connected: true,
      models: { pi: [{ id: 'deepseek-v4.1-flash', efforts: ['max'] }] },
    }];
    const human = planTask({
      request: '写个去重函数', taskType: 'code', acceptance: '通过验收',
      budgetCents: 100, frontDesk: ['pi', 'opencode-go', 'deepseek-v4.1-flash', 'max'], providers,
    });
    const machine = planTask({
      request: '写个去重函数', taskType: 'code', acceptance: '断言通过',
      acceptanceMachineCheckable: true,
      budgetCents: 100, frontDesk: ['pi', 'opencode-go', 'deepseek-v4.1-flash', 'max'], providers,
    });
    expect(human.economics?.machineCheckableAcceptance).toBe(false);
    expect(machine.economics?.machineCheckableAcceptance).toBe(true);
  });
});


