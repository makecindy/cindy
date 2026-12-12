// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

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

  it('keeps a stored value even when the route window is unknown', () => {
    routeState.defaultWindow = null;
    try {
      const groups = splitBuddyContextWindowBudgets(catalog, [
        { id: 'a', name: 'A', value: 262_144, route: null },
        { id: 'b', name: 'B', value: null, route: null },
      ]);
      expect(groups.own.map((row) => row.id)).toEqual(['a']);
      expect(groups.following).toEqual([]);
    } finally {
      routeState.defaultWindow = 200_000;
    }
  });
});
