// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getCachedReduceMotionEnabled, useReduceMotionEnabled } from '@/hooks/useReduceMotion';

vi.mock('react-native', () => ({}));

afterEach(cleanup);

it('stays null and never queries when the platform exposes no reduce-motion API', () => {
  const { result, rerender } = renderHook(() => useReduceMotionEnabled());
  rerender();
  expect(result.current).toBeNull();
  expect(getCachedReduceMotionEnabled()).toBeNull();
  const again = renderHook(() => useReduceMotionEnabled());
  expect(again.result.current).toBeNull();
  again.unmount();
  expect(renderHook(() => useReduceMotionEnabled()).result.current).toBeNull();
});
