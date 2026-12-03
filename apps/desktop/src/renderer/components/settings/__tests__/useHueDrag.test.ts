// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useHueDrag } from '../useHueDrag';

// Unit: 取色浮层的色相滑条。取消手势时共享 Slider 先发 onValueCancel,再把按下前的色相回放给
// onValueChange;回放只有色相,若当成选色会把灰色 #808080 写成固定饱和度的鲜艳色并落盘。
it('restores the full choice on cancel and ignores the hue replay', () => {
  const pick = vi.fn();
  const { result } = renderHook(() => useHueDrag('#808080', pick, (hue) => `hue-${hue}`));

  result.current.onPointerDown();
  result.current.onValueChange([40]);
  expect(pick).toHaveBeenLastCalledWith('hue-40');

  // Slider 的取消顺序:onValueCancel → onValueChange(按下前的色相)。
  result.current.onValueCancel();
  result.current.onValueChange([0]);
  expect(pick.mock.calls.map(([next]) => next)).toEqual(['hue-40', '#808080']);

  // 取消不影响下一次正常拖动。
  result.current.onPointerDown();
  result.current.onValueChange([90]);
  expect(pick).toHaveBeenLastCalledWith('hue-90');
});
