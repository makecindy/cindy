/**
 * 工单生成与模型榜的连接层。
 *
 * 这两块都不发请求：工单决定“交给谁”，榜决定“本机能不能用”。
 * 验收点：任务类型推断、默认能力与预算、显式指定优先、榜的本机可用标记。
 */
import { describe, expect, it } from 'vitest';
import { buildLeaderboard } from '../modelLeaderboard.js';
import { buildWorkOrder, planRoute } from '../routeWorkOrder.js';
import { catalogEffortsFrom, type RouteCandidate, type RouteTuple } from '@cindy/model-providers';
import { candidatesFromProviders, planTask } from '../routeCandidates.js';

const frontDesk: RouteTuple = ['pi', 'opencode-go', 'deepseek-v4.1-flash', 'max'];
const catalog = catalogEffortsFrom([
  { engine: 'pi', provider: 'opencode-go', model: 'deepseek-v4.1-flash', efforts: ['max'] },
  { engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', efforts: ['max'] },
  { engine: 'pi', provider: 'opencode-go', model: 'mimo-v2.6-flash', efforts: ['max'] },
]);
const candidate = (model: string, extra: Partial<RouteCandidate> = {}): RouteCandidate => ({
  engine: model.startsWith('gpt') ? 'codex' : 'pi',
  provider: model.startsWith('gpt') ? 'openai' : 'opencode-go',
  model,
  effort: 'max',
  available: true,
  capabilities: ['text', 'terminal'],
  costCeilingCents: 1,
  ...extra,
});

describe('任务类型由调用方决定', () => {
  it('没有明确类型时按问答处理：要求最少，不凭空要终端', () => {
    const order = buildWorkOrder({ request: '解释一下什么是函数', budgetCents: 100, frontDesk });
    expect(order.taskType).toBe('qa');
    expect(order.requiredCapabilities).toEqual(['text']);
    expect(order.acceptanceMachineCheckable).toBe(false);
  });

  it('显式指定的类型与验收口径都照用', () => {
    const order = buildWorkOrder({ request: '修个函数', budgetCents: 100, frontDesk, taskType: 'qa' });
    expect(order.taskType).toBe('qa');
    expect(order.requiredCapabilities).toEqual(['text']);
  });
});

describe('工单', () => {
  it('代码任务默认要求终端能力并可由机器验收', () => {
    const order = buildWorkOrder({ request: '写个去重函数', budgetCents: 50, frontDesk, taskType: 'code' });
    expect(order.taskType).toBe('code');
    expect(order.requiredCapabilities).toEqual(['text', 'terminal']);
    expect(order.acceptanceMachineCheckable).toBe(true);
    expect(order.qualityGap).toBe(20);
    expect(order.originalRequest).toBe('写个去重函数');
  });

  it('文档任务不带终端能力，也不假设可机器验收', () => {
    const order = buildWorkOrder({ request: '把订单按状态分组', budgetCents: 50, frontDesk, taskType: 'document' });
    expect(order.taskType).toBe('document');
    expect(order.requiredCapabilities).toEqual(['text']);
    expect(order.acceptanceMachineCheckable).toBe(false);
  });

  it('选路时前台达标就自己做', () => {
    const decision = planRoute(
      { request: '写个去重函数', budgetCents: 100, frontDesk, qualityGap: 20 },
      [candidate('deepseek-v4.1-flash'), candidate('mimo-v2.6-flash')],
      catalog,
    );
    expect(decision.action).toBe('self');
    expect(decision.selectionReason).toBe('front_desk_on_frontier');
  });

  it('前台明显更弱时派给更强的路线', () => {
    const decision = planRoute(
      { request: '写个去重函数', budgetCents: 100, frontDesk, qualityGap: 20 },
      [candidate('deepseek-v4.1-flash'), candidate('gpt-6.2-sol')],
      catalog,
    );
    expect(decision.action).toBe('delegate');
    expect(decision.route?.model).toBe('gpt-6.2-sol');
    expect(decision.handoff?.originalRequest).toBe('写个去重函数');
  });
});

describe('模型榜', () => {
  // Arena 上这个模型是按 Max 档跑出来的：本机也声明 Max，才算“这个配置能用”。
  const entries = [
    { engine: 'pi', provider: 'opencode-go', model: 'deepseek-v4.1-flash', efforts: ['max'] },
    { engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', efforts: ['max'] },
  ];

  it('全量榜：标出哪些本机能用', () => {
    const board = buildLeaderboard(entries, 'code');
    expect(board.total).toBeGreaterThan(10);
    const deepseek = board.rows.find((row) => row.label.startsWith('DeepSeek-V4.1-Flash'));
    expect(deepseek?.routes).toEqual([{ engine: 'pi', provider: 'opencode-go', effort: 'max' }]);
    const opus = board.rows.find((row) => row.label.startsWith('Claude Opus 5.5'));
    expect(opus?.routes).toEqual([]);
  });

  it('只看本机可用时，未连接的高分模型被过滤掉', () => {
    const board = buildLeaderboard(entries, 'code', { onlyAvailable: true });
    expect(board.rows.every((row) => row.routes.length > 0)).toBe(true);
    expect(board.availableCount).toBe(board.total);
    expect(board.rows.some((row) => row.label.startsWith('Claude'))).toBe(false);
  });

  it('榜的来源与日期随结果带出，便于核对', () => {
    const board = buildLeaderboard(entries, 'work');
    expect(board.source).toContain('arena.ai');
    expect(board.asOf).toBe('2026-11-22');
  });
});

describe('从活动目录摊候选', () => {
  const providers = [
    { id: 'opencode-go', connected: true, models: { pi: [{ id: 'deepseek-v4.1-flash', efforts: ['max'] }, { id: 'mimo-v2.6-flash', efforts: ['max'] }] } },
    { id: 'openai', connected: true, models: { codex: [{ id: 'gpt-6.2-sol', efforts: ['max', 'high'] }] } },
    // 未连接的供应商不该进候选
    { id: 'anthropic', connected: false, models: { 'claude-code': [{ id: 'claude-opus-5', efforts: ['high'] }] } },
  ];

  it('只为已连接的供应商造候选，并按推理档展开', () => {
    const { candidates } = candidatesFromProviders(providers, 'code');
    expect(candidates.map((c) => `${c.provider}/${c.model}/${c.effort}`).sort()).toEqual([
      'openai/gpt-6.2-sol/high',
      'openai/gpt-6.2-sol/max',
      'opencode-go/deepseek-v4.1-flash/max',
      'opencode-go/mimo-v2.6-flash/max',
    ]);
    expect(candidates.every((c) => c.available)).toBe(true);
  });

  it('候选带的是路线自己的能力，任务要求由策略单独比对', () => {
    // 本地编码引擎提供终端；`acp` 走外部代理，只认文本。
    const { candidates } = candidatesFromProviders(providers, 'code');
    expect(candidates.every((c) => c.capabilities.includes('terminal'))).toBe(true);
    const acp = candidatesFromProviders(
      [{ id: 'p', connected: true, models: { acp: [{ id: 'remote', efforts: ['high'] }] } }],
      'code',
    ).candidates[0];
    expect(acp.capabilities).toEqual(['text']);
  });

  it('未连接的模型即使分数更高也不会被派出去', () => {
    const decision = planTask({
      request: '写个去重函数', taskType: 'code', acceptance: '断言通过',
      budgetCents: 100, frontDesk, providers, qualityGap: 0,
    });
    // claude-opus-5 在 Coding 榜更高，但没连接：它连候选都不该进。
    expect(decision.route?.model).not.toBe('claude-opus-5');
    expect(decision.excluded.every((item) => item.route[2] !== 'claude-opus-5')).toBe(true);
    // 剩下的路线都按 Arena 参考价算成本，超出 100 分预算的不派。
    expect(decision.action).toBe('self');
  });

  it('没有连接的供应商时退回前台，而不是凭空派单', () => {
    const decision = planTask({
      request: '写个去重函数', taskType: 'code', acceptance: '断言通过',
      budgetCents: 100, frontDesk,
      providers: [{ id: 'opencode-go', connected: true, models: { pi: [{ id: 'deepseek-v4.1-flash', efforts: ['max'] }] } }],
      qualityGap: 20,
    });
    expect(decision.action).toBe('self');
    expect(decision.route?.model).toBe('deepseek-v4.1-flash');
  });
});
