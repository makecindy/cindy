// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useHueDrag } from '../useHueDrag';

it('restores the full choice on cancel and ignores the hue replay', () => {
  const pick = vi.fn();
  const { result } = renderHook(() => useHueDrag('#808080', pick, (hue) => `hue-${hue}`));

  result.current.onPointerDown();
  result.current.onValueChange([40]);
  expect(pick).toHaveBeenLastCalledWith('hue-40');

  result.current.onValueCancel();
  result.current.onValueChange([0]);
  expect(pick.mock.calls.map(([next]) => next)).toEqual(['hue-40', '#808080']);

  result.current.onPointerDown();
  result.current.onValueChange([90]);
  expect(pick).toHaveBeenLastCalledWith('hue-90');
});
