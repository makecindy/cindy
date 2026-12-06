// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：useModelGroupMapFolds(智能路由关系图记「哪些格子收起了」的那个 hook)——收起、展开、全部收起后
 *   各处读到的是什么，重新打开(模块重读存储)后还在不在。
 * - 规则依据：2026-11-30 用户要求关系图支持收起和展开；model-groups.md §3.5「收起与展开」：状态只记在这台电脑上，默认都展开。
 * - 现有覆盖缺口：这是新增的本地偏好，界面夹具只看得到一次会话里的效果，看不到「重新打开还记得」与存储坏了时的表现。
 * - 最小失败输入：收起两格、再展开一格、全部展开；存储里是坏的 JSON。失效后果：每次打开都要重新收一遍，或坏数据让关系图打不开。
 * - tier：unit(jsdom，真实 localStorage)。实测耗时：单独运行不到 1 秒。
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';

import { resetModelGroupMapFoldsForTest, useModelGroupMapFolds } from '../modelGroupMapFolds';

const KEY = 'cindy.modelGroups.map.collapsed';

beforeEach(() => {
  localStorage.clear();
  resetModelGroupMapFoldsForTest();
});

it('remembers which cells are collapsed across reopening, shares it between readers, and starts expanded on unreadable storage', () => {
  const first = renderHook(() => useModelGroupMapFolds());
  const second = renderHook(() => useModelGroupMapFolds());
  expect(first.result.current.collapsed.size).toBe(0);

  act(() => { first.result.current.toggle('route:a'); first.result.current.toggle('route:b'); });
  // 同一页上的另一处(右上角的「全部展开」)读到的是同一份。
  expect([...second.result.current.collapsed]).toEqual(['route:a', 'route:b']);
  act(() => second.result.current.toggle('route:a'));
  expect([...first.result.current.collapsed]).toEqual(['route:b']);

  // 重新打开：从存储里读回来。
  resetModelGroupMapFoldsForTest();
  expect([...renderHook(() => useModelGroupMapFolds()).result.current.collapsed]).toEqual(['route:b']);

  // 全部展开后不留记录；全部收起一次写入给定的那几格。
  act(() => first.result.current.setAll([]));
  expect(localStorage.getItem(KEY)).toBeNull();
  act(() => first.result.current.setAll(['route:a', 'route:c']));
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['route:a', 'route:c']);

  // 存储里的内容坏了：按都展开，之后照样能收起。
  localStorage.setItem(KEY, '{not json');
  resetModelGroupMapFoldsForTest();
  const fresh = renderHook(() => useModelGroupMapFolds());
  expect(fresh.result.current.collapsed.size).toBe(0);
  act(() => fresh.result.current.toggle('route:z'));
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['route:z']);
});
