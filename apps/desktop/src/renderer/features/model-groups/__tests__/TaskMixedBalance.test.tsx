// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { RouteBalance } from '../relationGraph';

const calls = vi.hoisted(() => ({
  list: [] as Array<{ routeId: string | null; providerId: string | null; modelId?: string | null; modelName?: string | null; refreshKey: unknown }>,
  next: null as unknown,
}));
vi.mock('../relationGraph', () => ({
  useSelectionBalance: (
    _config: unknown,
    selection: { routeId: string | null; providerId: string | null; modelId?: string | null; modelName?: string | null },
    options: { refreshKey?: unknown },
  ) => {
    calls.list.push({ ...selection, refreshKey: options.refreshKey });
    return calls.next ? structuredClone(calls.next) : null;
  },
  routeBalanceSignature: (balance: unknown) => JSON.stringify(balance ?? null),
}));

import { TaskMixedBalanceScope, type TaskMixedBalanceSource } from '../TaskMixedBalance';

const balance: RouteBalance = { name: 'Main', left: 42, usageCard: { title: 'Main', windows: [] }, resetSoon: [] };
const source: TaskMixedBalanceSource = {
  config: null,
  routeId: 'main',
  providerId: 'anthropic',
  modelId: 'claude-fable-5-2',
  modelName: 'Fable 5.2',
  running: false,
};

it('reads only when the task runs here, hands over what was read, and reads again after a turn ends', () => {
  const seen: Array<number | null> = [];
  const show = (value: RouteBalance | null) => { seen.push(value?.left ?? null); return null; };

  calls.next = balance;
  const view = render(<TaskMixedBalanceScope source={null}>{show}</TaskMixedBalanceScope>);
  expect(calls.list).toEqual([]);
  expect(seen.at(-1)).toBeNull();

  view.rerender(<TaskMixedBalanceScope source={source}>{show}</TaskMixedBalanceScope>);
  expect(calls.list.at(-1)).toMatchObject({
    routeId: 'main',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
    refreshKey: 0,
  });
  expect(seen.at(-1)).toBe(42);
  const settled = seen.length;
  view.rerender(<TaskMixedBalanceScope source={source}>{show}</TaskMixedBalanceScope>);
  expect(seen.length).toBeLessThanOrEqual(settled + 1);

  view.rerender(<TaskMixedBalanceScope source={{ ...source, running: true }}>{show}</TaskMixedBalanceScope>);
  expect(calls.list.at(-1)?.refreshKey).toBe(0);
  calls.next = { ...balance, left: 30 };
  view.rerender(<TaskMixedBalanceScope source={source}>{show}</TaskMixedBalanceScope>);
  expect(calls.list.at(-1)?.refreshKey).toBe(1);
  expect(seen.at(-1)).toBe(30);

  calls.next = { ...balance, left: null };
  view.rerender(<TaskMixedBalanceScope source={{ ...source, providerId: 'openai' }}>{show}</TaskMixedBalanceScope>);
  expect(seen.at(-1)).toBeNull();
  calls.next = balance;
  view.rerender(<TaskMixedBalanceScope source={null}>{show}</TaskMixedBalanceScope>);
  expect(seen.at(-1)).toBeNull();
});
