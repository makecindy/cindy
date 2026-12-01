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

import { BotContextWindowBudgetSetting } from '../BotContextWindowBudgetSetting';

function renderSetting(value: number | null): string {
  render(
    <BotContextWindowBudgetSetting
      title="伙伴的上下文上限"
      route={{ harness: 'pi', providerId: 'xd', model: 'test-model', effort: 'medium', fastMode: false }}
      value={value}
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
});
