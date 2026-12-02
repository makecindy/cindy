// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

// 路由窗口只由这里给出：默认 200K；null = 解不出上界（ACP / 远程 / 还没定模型）。
const routeState = vi.hoisted(() => ({ defaultWindow: 200_000 as number | null }));

vi.mock('../../../../shared/sessionContextWindow', () => ({
  resolveRouteContextWindowBounds: () => (routeState.defaultWindow === null
    ? null
    : { providerId: 'xd', agent: 'pi', model: 'test-model', defaultWindow: routeState.defaultWindow, maxWindow: 400_000 }),
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: () => ({ limit: null, isCustomized: false, loading: false, error: false }),
}));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({ t: (key: string) => key }),
}));

import { splitBuddyContextWindowBudgets } from '../buddyContextWindowBudgetGroups';

const route = { harness: 'pi' as const, providerId: 'xd', model: 'test-model', effort: 'medium', fastMode: false };
const catalog = { providers: [] };

describe('splitBuddyContextWindowBudgets', () => {
  // 曾经的形态是每个伙伴一行「跟随模型默认」：十几个伙伴把设置页刷满同一句话（用户 2026-12-01 反馈）。
  it('does not list buddies that follow the default', () => {
    const groups = splitBuddyContextWindowBudgets(catalog, [
      { id: 'a', name: 'A', value: null, route },
      { id: 'b', name: 'B', value: undefined, route },
    ]);
    expect(groups.own).toEqual([]);
    expect(groups.following.map((row) => row.id)).toEqual(['a', 'b']);
  });

  it('lists only the buddies with their own window', () => {
    const groups = splitBuddyContextWindowBudgets(catalog, [
      { id: 'a', name: 'A', value: 262_144, route },
      { id: 'b', name: 'B', value: null, route },
    ]);
    expect(groups.own.map((row) => row.id)).toEqual(['a']);
    expect(groups.following.map((row) => row.id)).toEqual(['b']);
  });

  // 换了远程 / ACP 模型后解不出窗口，这一行仍是唯一的清除入口，不能藏起来（Greptile P2）。
  it('keeps a stored value even when the route window is unknown', () => {
    routeState.defaultWindow = null;
    try {
      const groups = splitBuddyContextWindowBudgets(catalog, [
        { id: 'a', name: 'A', value: 262_144, route: null },
        { id: 'b', name: 'B', value: null, route: null },
      ]);
      expect(groups.own.map((row) => row.id)).toEqual(['a']);
      // 解不出窗口就没有可选的档位，不该出现在「为一位伙伴单独设置」里。
      expect(groups.following).toEqual([]);
    } finally {
      routeState.defaultWindow = 200_000;
    }
  });
});
