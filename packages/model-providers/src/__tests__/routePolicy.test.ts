/**
 * 派单策略的验收：选路、阈值、显式指定、升级、阻断。
 *
 * 这些用例与离线原型 `cindy_model_router.py --check`、插件 `cindy-task-router` 的
 * 行为一一对应；三处逻辑必须给出一致的结论，否则“策略”就没有唯一真源。
 */
import { describe, expect, it } from 'vitest';

import {
  arenaScoreFor,
  catalogEffortsFrom,
  deliveredForDispatch,
  RoutePolicyError,
  selectRoute,
  type RouteCandidate,
  type RouteEngine,
  type RouteRequest,
} from '../routePolicy.js';

const frontDesk = ['pi', 'opencode-go', 'deepseek-v4.1-flash', 'medium'] as const;

const catalog = catalogEffortsFrom([
  { engine: 'pi', provider: 'opencode-go', model: 'deepseek-v4.1-flash', efforts: ['medium'] },
  { engine: 'pi', provider: 'opencode-go', model: 'hy4-preview', efforts: ['medium'] },
  { engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', efforts: ['medium'] },
  { engine: 'pi', provider: 'example', model: 'specialist', efforts: ['high'] },
]);

const route = (overrides: Partial<RouteCandidate> & Pick<RouteCandidate, 'model'>): RouteCandidate => ({
  engine: 'pi',
  provider: 'opencode-go',
  effort: 'medium',
  available: true,
  capabilities: ['text', 'terminal'],
  costCeilingCents: 5,
  ...overrides,
});

const request = (overrides: Partial<RouteRequest> = {}): RouteRequest => ({
  frontDesk,
  taskType: 'code',
  originalRequest: '写一个函数',
  acceptance: '断言通过',
  requiredCapabilities: ['text'],
  budgetCents: 100,
  ...overrides,
});

describe('Arena 冷启动评分', () => {
  it('按任务类型取对应榜，并写明来源与档位', () => {
    const code = arenaScoreFor('deepseek-v4.1-flash', 'code');
    const work = arenaScoreFor('deepseek-v4.1-flash', 'document');
    const chat = arenaScoreFor('deepseek-v4.1-flash', 'qa');
    expect(code?.index).toBe(1127);
    expect(code?.source).toBe('arena:code:2026-11-22:Max');
    expect(work?.index).toBe(1109);
    expect(chat?.index).toBe(1084);
  });

  it('目录里没有映射的模型保持未知，不跨榜借用', () => {
    expect(arenaScoreFor('some-unknown-model', 'code')).toBeNull();
  });
});

describe('预算', () => {
  it('按完整交付开销判预算：模型自身不超，但交接与验收使其超了 → 排除', () => {
    // 预算 10 分；候选模型 10 分，交接 1 分、人工验收 1 分 → 交付 12 分。
    const decision = selectRoute(
      request({ qualityGap: 20, budgetCents: 10, taskType: 'document', acceptanceMachineCheckable: false }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 1, capabilities: ['text'] }),
       route({ model: 'gpt-6.2-sol', engine: 'codex', provider: 'openai', costCeilingCents: 10, capabilities: ['text'] })],
      catalogEffortsFrom([
        { engine: 'pi', provider: 'opencode-go', model: 'deepseek-v4.1-flash', efforts: ['medium'] },
        { engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', efforts: ['medium'] },
      ]),
    );
    expect(decision.action).toBe('self');
    expect(decision.excluded).toContainEqual({
      route: ['codex', 'openai', 'gpt-6.2-sol', 'medium'],
      reason: 'outside_budget_or_unknown_cost',
    });
  });

  it('派单时预留的是完整交付开销，交接与验收都在里面', () => {
    const decision = selectRoute(
      request({ qualityGap: 20, budgetCents: 100, taskType: 'document', acceptanceMachineCheckable: false }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 10, capabilities: ['text'] }),
       route({ model: 'gpt-6.2-sol', engine: 'codex', provider: 'openai', costCeilingCents: 4, capabilities: ['text'] })],
      catalogEffortsFrom([
        { engine: 'pi', provider: 'opencode-go', model: 'deepseek-v4.1-flash', efforts: ['medium'] },
        { engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', efforts: ['medium'] },
      ]),
    );
    expect(decision.action).toBe('delegate');
    expect(decision.handoff?.reservedCents).toBe(decision.deliveredCents);
    expect(decision.deliveredCents as number).toBeGreaterThan(4);
  });
});

describe('选路', () => {
  it('前台在质量下限内且最便宜 → 自己做', () => {
    const decision = selectRoute(
      request({ qualityGap: 20 }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 1 }),
       route({ model: 'hy4-preview', costCeilingCents: 2 })],
      catalog,
    );
    expect(decision.action).toBe('self');
    expect(decision.selectionReason).toBe('front_desk_on_frontier');
    expect(decision.route?.model).toBe('deepseek-v4.1-flash');
  });

  it('前台达不到质量下限 → 派单，理由 quality_required', () => {
    const decision = selectRoute(
      request({ qualityGap: 20 }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 1 }),
       route({ engine: 'codex', provider: 'openai', model: 'gpt-6.2-sol', costCeilingCents: 1 })],
      catalog,
    );
    expect(decision.action).toBe('delegate');
    expect(decision.selectionReason).toBe('quality_required');
    expect(decision.route?.model).toBe('gpt-6.2-sol');
  });

  it('前台仍合格时，派单必须省够阈值', () => {
    const cheap = selectRoute(
      request({ qualityGap: 20, acceptanceMachineCheckable: true }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 10 }),
       route({ model: 'hy4-preview', costCeilingCents: 2, handoffCents: 0 })],
      catalog,
    );
    // hy4 的 Coding 分更低，仍在质量下限内且更便宜 → 省 80%
    expect(cheap.action).toBe('delegate');
    expect(cheap.selectionReason).toBe('cost_margin_met');

    const thin = selectRoute(
      request({ qualityGap: 20, acceptanceMachineCheckable: true }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 10 }),
       route({ model: 'hy4-preview', costCeilingCents: 9, handoffCents: 0 })],
      catalog,
    );
    expect(thin.action).toBe('self');
    expect(thin.selectionReason).toBe('dispatch_margin_not_met');
    // 退回前台后，分数与成本必须属于真正执行的前台，不能沿用没执行的候选。
    expect(thin.route?.model).toBe('deepseek-v4.1-flash');
    expect(thin.score).toBe(1127);
    expect(thin.consideredRoute?.model).toBe('hy4-preview');
    expect(thin.consideredScore).toBe(1113);
    expect(thin.costCeilingCents).toBe(10);
    expect(thin.consideredRoute?.model).toBe('hy4-preview');
  });

  it('用户显式指定路线优先于阈值', () => {
    const decision = selectRoute(
      request({ qualityGap: 20, preferredRoute: ['pi', 'opencode-go', 'hy4-preview', 'medium'] }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 1 }),
       route({ model: 'hy4-preview', costCeilingCents: 9 })],
      catalog,
    );
    expect(decision.action).toBe('delegate');
    expect(decision.selectionReason).toBe('user_selected_route');
    expect(decision.route?.model).toBe('hy4-preview');
  });

  it('带失败证据时换路线接手，并排除失败过的那条', () => {
    const decision = selectRoute(
      request({ failure: { route: frontDesk, evidence: '空输入抛 IndexError' } }),
      [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 1 }),
       route({ model: 'hy4-preview', costCeilingCents: 2 })],
      catalog,
    );
    expect(decision.action).toBe('escalate');
    expect(decision.selectionReason).toBe('previous_route_failed');
    expect(decision.excluded.some((item) => item.reason === 'previous_route_failed')).toBe(true);
  });

  it('失败证据不完整 → 阻断', () => {
    const decision = selectRoute(
      request({ failure: { route: frontDesk, evidence: '' } }),
      [route({ model: 'deepseek-v4.1-flash' })],
      catalog,
    );
    expect(decision.action).toBe('blocked');
    expect(decision.reason).toBe('missing_failure_evidence');
  });
});

describe('阻断', () => {
  const cases: Array<[string, RouteRequest, RouteCandidate[], string]> = [
    ['目录里没有', request(), [route({ model: 'deepseek-v4.1-flash', provider: 'nope' })], 'route_not_in_cindy_catalog'],
    ['推理档不支持', request(), [route({ model: 'deepseek-v4.1-flash', effort: 'max' })], 'effort_not_in_cindy_catalog'],
    ['不可用', request(), [route({ model: 'deepseek-v4.1-flash', available: false })], 'route_unavailable'],
    ['缺能力', request({ requiredCapabilities: ['browser'] }), [route({ model: 'deepseek-v4.1-flash' })], 'missing_capability'],
    ['超预算', request({ budgetCents: 0 }), [route({ model: 'deepseek-v4.1-flash', costCeilingCents: 5 })], 'outside_budget_or_unknown_cost'],
    ['成本未知', request(), [route({ model: 'deepseek-v4.1-flash', costCeilingCents: undefined })], 'outside_budget_or_unknown_cost'],
    ['超时', request({ remainingSeconds: 1 }), [route({ model: 'deepseek-v4.1-flash', durationCeilingSeconds: 60 })], 'outside_deadline_or_unknown_duration'],
  ];

  for (const [name, req, candidates, reason] of cases) {
    it(`${name} → 阻断并给出理由`, () => {
      const decision = selectRoute(req, candidates, catalog);
      expect(decision.action).toBe('blocked');
      expect(decision.excluded.map((item) => item.reason)).toContain(reason as never);
    });
  }

  it('没有同口径分数就不猜', () => {
    const decision = selectRoute(
      request({ taskType: 'unknown-type' }),
      [route({ model: 'deepseek-v4.1-flash' })],
      catalog,
    );
    expect(decision.action).toBe('blocked');
    expect(decision.excluded[0].reason).toBe('no_comparable_task_score');
  });

  it('显式指定的路线不可用 → 阻断，而不是悄悄换一条', () => {
    const decision = selectRoute(
      request({ preferredRoute: ['pi', 'opencode-go', 'hy4-preview', 'max'] }),
      [route({ model: 'deepseek-v4.1-flash' }), route({ model: 'hy4-preview' })],
      catalog,
    );
    expect(decision.action).toBe('blocked');
    expect(decision.reason).toBe('preferred_route_ineligible');
  });

  it('工单字段不合法 → 抛错', () => {
    expect(() => selectRoute(request({ budgetCents: 1.5 }), [], catalog)).toThrow(RoutePolicyError);
    expect(() => selectRoute(request({ qualityGap: 200 }), [], catalog)).toThrow(RoutePolicyError);
    expect(() => selectRoute(request({ originalRequest: ' ' }), [], catalog)).toThrow(RoutePolicyError);
  });
});

describe('交付开销', () => {
  it('交接、执行、验收、返工都要计入', () => {
    const cost = deliveredForDispatch(
      { engine: 'pi' as RouteEngine, provider: 'p', model: 'm', effort: 'medium', available: true,
        capabilities: [], costPerTurnCents: 10, expectedTurns: 2, handoffCents: 4, verifyCents: 6, failureRate: 0.5 },
      3,
      false,
    );
    expect(cost).toBe(4 + 20 + 6 + 10);
  });

  it('可机器验收时不再付验收轮', () => {
    const base = { engine: 'pi' as RouteEngine, provider: 'p', model: 'm', effort: 'medium', available: true,
      capabilities: [], costPerTurnCents: 10, handoffCents: 4 };
    expect(deliveredForDispatch(base, 3, true)).toBe(14);
    // 验收轮按前台的每轮成本补，这里是 3
    expect(deliveredForDispatch(base, 3, false)).toBe(17);
  });

  it('成本未知时不当作免费', () => {
    const cost = deliveredForDispatch(
      { engine: 'pi' as RouteEngine, provider: 'p', model: 'm', effort: 'medium', available: true, capabilities: [] },
      3,
      true,
    );
    expect(cost).toBe(Number.POSITIVE_INFINITY);
  });
});
