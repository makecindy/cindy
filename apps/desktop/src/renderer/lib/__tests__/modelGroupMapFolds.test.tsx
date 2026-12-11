// @vitest-environment jsdom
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
  expect([...second.result.current.collapsed]).toEqual(['route:a', 'route:b']);
  act(() => second.result.current.toggle('route:a'));
  expect([...first.result.current.collapsed]).toEqual(['route:b']);

  resetModelGroupMapFoldsForTest();
  expect([...renderHook(() => useModelGroupMapFolds()).result.current.collapsed]).toEqual(['route:b']);

  act(() => first.result.current.setAll([]));
  expect(localStorage.getItem(KEY)).toBeNull();
  act(() => first.result.current.setAll(['route:a', 'route:c']));
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['route:a', 'route:c']);

  localStorage.setItem(KEY, '{not json');
  resetModelGroupMapFoldsForTest();
  const fresh = renderHook(() => useModelGroupMapFolds());
  expect(fresh.result.current.collapsed.size).toBe(0);
  act(() => fresh.result.current.toggle('route:z'));
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['route:z']);
});
