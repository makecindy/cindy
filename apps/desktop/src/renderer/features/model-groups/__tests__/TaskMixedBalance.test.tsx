// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：TaskMixedBalanceScope(任务视图用它给右下角用量指示器读混合余额)——什么时候去读、读的是什么、
 *   交给指示器的是什么。
 * - 规则依据：2026-11-30 用户裁决(model-groups.md §3.5「别处的余额也写混合的」)：只管在本机运行的任务，只读这个任务自己用到的
 *   那条路由或那个供应商；读取次数按 engineering-conventions.md §8：打开读一次，一轮结束后再读一次，不轮询。
 * - 现有覆盖缺口：这是新增的读取入口，每个打开的任务视图都会挂一个；没有测试约束它在不该读的时候一次都不读。
 * - 最小失败输入：没有来源(任务不在本机)；有来源但读不到数；任务一轮从运行到结束；同一份内容换了对象再交回来。
 *   失效后果：不在本机的任务被写成本机路由的余额、每个任务都开着读取、一轮结束后数字不更新，或结果每次都是新对象时
 *   指示器反复重画。
 * - tier：unit(jsdom，读取换成记录调用的假 hook)。实测耗时：单独运行约 1 秒。
 */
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
    // 与真实实现一样，每次都是新的对象。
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

  // 任务不在本机运行：一次都不读。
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
  // 同一份内容每次都是新对象：交出去一次就停，不会一直重画。
  const settled = seen.length;
  view.rerender(<TaskMixedBalanceScope source={source}>{show}</TaskMixedBalanceScope>);
  expect(seen.length).toBeLessThanOrEqual(settled + 1);

  // 一轮从运行到结束：重读一遍(刷新键加一)；运行中不读。
  view.rerender(<TaskMixedBalanceScope source={{ ...source, running: true }}>{show}</TaskMixedBalanceScope>);
  expect(calls.list.at(-1)?.refreshKey).toBe(0);
  calls.next = { ...balance, left: 30 };
  view.rerender(<TaskMixedBalanceScope source={source}>{show}</TaskMixedBalanceScope>);
  expect(calls.list.at(-1)?.refreshKey).toBe(1);
  expect(seen.at(-1)).toBe(30);

  // 读不到数的不交出去；来源撤掉后里面拿到的也是空。
  calls.next = { ...balance, left: null };
  view.rerender(<TaskMixedBalanceScope source={{ ...source, providerId: 'openai' }}>{show}</TaskMixedBalanceScope>);
  expect(seen.at(-1)).toBeNull();
  calls.next = balance;
  view.rerender(<TaskMixedBalanceScope source={null}>{show}</TaskMixedBalanceScope>);
  expect(seen.at(-1)).toBeNull();
});
