// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getCachedReduceMotionEnabled, useReduceMotionEnabled } from '@/hooks/useReduceMotion';

type Answer = { resolve: (enabled: boolean) => void };
type ChangeHandler = (enabled: boolean) => void;

const native = vi.hoisted(() => {
  const answers: Answer[] = [];
  return {
    answers,
    addEventListener: vi.fn((_event: string, _handler: ChangeHandler) => ({ remove: vi.fn() })),
    isReduceMotionEnabled: vi.fn(() => new Promise<boolean>((resolve) => {
      answers.push({ resolve });
    })),
  };
});

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: native.isReduceMotionEnabled,
    addEventListener: native.addEventListener,
  },
}));

afterEach(cleanup);

it('answers the cached getter from the module-load query before anything subscribes', async () => {
  expect(getCachedReduceMotionEnabled()).toBeNull();
  expect(native.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
  expect(native.addEventListener.mock.calls.map((call) => call[0])).toEqual(['reduceMotionChanged']);
  await act(async () => {
    for (const item of native.answers) item.resolve(false);
  });
  expect(getCachedReduceMotionEnabled()).toBe(false);
  expect(native.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
  expect(native.addEventListener).toHaveBeenCalledTimes(1);
});

it('adds no native query and no native listener when instances subscribe', () => {
  const mounted = [renderHook(() => useReduceMotionEnabled()), renderHook(() => useReduceMotionEnabled()), renderHook(() => useReduceMotionEnabled())];
  expect(mounted.map((item) => item.result.current)).toEqual([false, false, false]);
  expect(native.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
  expect(native.addEventListener).toHaveBeenCalledTimes(1);
  for (const item of mounted) item.unmount();
  expect(native.addEventListener.mock.results[0].value.remove).not.toHaveBeenCalled();
  expect(renderHook(() => useReduceMotionEnabled()).result.current).toBe(false);
  expect(native.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
  expect(native.addEventListener).toHaveBeenCalledTimes(1);
});
