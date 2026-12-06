// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 路由窗口只由这里给出：默认 200K、上限 400K；测试可改成 null 模拟「解不出上界」。
const routeState = vi.hoisted(() => ({
  bounds: {
    providerId: 'xd',
    agent: 'pi',
    model: 'test-model',
    defaultWindow: 200_000,
    maxWindow: 400_000,
  } as unknown,
}));
vi.mock('../../../../shared/sessionContextWindow', () => ({
  resolveRouteContextWindowBounds: () => routeState.bounds,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => [] }));
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: () => ({ limit: null, isCustomized: false, loading: false, error: false }),
}));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({
    // 只回显插值参数：断言落在「选中哪个档位」，不落在文案。
    t: (_key: string, params?: Record<string, unknown>) => (params?.value != null ? String(params.value) : _key),
  }),
}));

import { BotContextWindowBudgetSetting, botContextWindowBudgetRowVisible } from '../BotContextWindowBudgetSetting';

function renderSetting(value: number | null, followedWindow?: number | null): string {
  render(
    <BotContextWindowBudgetSetting
      title="伙伴的上下文上限"
      route={{ harness: 'pi', providerId: 'xd', model: 'test-model', effort: 'medium', fastMode: false }}
      value={value}
      {...(followedWindow === undefined ? {} : { followedWindow })}
      onChange={() => {}}
    />,
  );
  return screen.getByRole('combobox').textContent ?? '';
}

afterEach(cleanup);

describe('BotContextWindowBudgetSetting', () => {
  it('已存值等于当前模型默认窗口时显示该数值，不显示为未设置', () => {
    const text = renderSetting(200_000);
    expect(text).toContain('200');
    // 「跟随模型默认」那一档的文案里也有 200K，必须用档位标签本身区分。
    expect(text).not.toContain('followDefault');
  });

  it('未存值时显示跟随模型默认', () => {
    expect(renderSetting(null)).toContain('followDefault');
  });

  // 伙伴行跟的是这台电脑的「默认上下文上限」：设过时必须显示那一档实际会落的窗口，
  // 否则用户以为清除自己的值后会回到模型默认（Greptile P2 同源问题，2026-12-01）。
  it('伙伴行跟随默认时显示本机默认上限的窗口，而不是模型默认', () => {
    const text = renderSetting(null, 120_000);
    expect(text).toContain('followDefault');
    expect(text).toContain('120');
    expect(text).not.toContain('200');
  });

  it('解不出当前路由上界时仍显示已存的数字，保留清除入口', () => {
    routeState.bounds = null;
    try {
      expect(renderSetting(50_000)).toContain('50');
    } finally {
      routeState.bounds = {
        providerId: 'xd',
        agent: 'pi',
        model: 'test-model',
        defaultWindow: 200_000,
        maxWindow: 400_000,
      };
    }
  });

  it('解不出上界且没存值时整行隐藏', () => {
    routeState.bounds = null;
    try {
      render(
        <BotContextWindowBudgetSetting
          title="伙伴的上下文上限"
          route={{ harness: 'pi', providerId: 'xd', model: 'test-model', effort: 'medium', fastMode: false }}
          value={null}
          onChange={() => {}}
        />,
      );
      expect(screen.queryByRole('combobox')).toBeNull();
    } finally {
      routeState.bounds = {
        providerId: 'xd',
        agent: 'pi',
        model: 'test-model',
        defaultWindow: 200_000,
        maxWindow: 400_000,
      };
    }
  });

  // 智能路由页按 botContextWindowBudgetRowVisible 决定「上下文上限」标题的显隐，判定必须与上面
  // 整行显隐一致。2026-12-01 #14256 实测：伙伴走智能路由（解不出唯一窗口）时，页面只剩空标题与说明。
  // 最小失败输入：解不出上界 + 未存值 → 必须为 false。tier=unit。
  it.each([
    { name: '解得出上界', bounds: 'ok', route: 'pi', value: null, visible: true },
    { name: '解不出上界且没存值', bounds: null, route: 'pi', value: null, visible: false },
    { name: '解不出上界但存过值（清除入口）', bounds: null, route: 'pi', value: 50_000, visible: true },
    { name: '插件引擎路由没有本机窗口', bounds: 'ok', route: 'acp', value: null, visible: false },
  ])('标题显隐与整行一致：$name', ({ bounds, route, value, visible }) => {
    const saved = routeState.bounds;
    if (bounds === null) routeState.bounds = null;
    try {
      expect(botContextWindowBudgetRowVisible(
        { providers: [] },
        { harness: route as 'pi' | 'acp', providerId: 'xd', model: 'test-model', effort: 'medium', fastMode: false },
        value,
      )).toBe(visible);
    } finally {
      routeState.bounds = saved;
    }
  });
});
